# PigDetector API

The HTTP API the web app uses to list, register, rename, control and remove nodes. This page covers `GET /nodes`, `GET /nodes/available`, `POST /nodes`, `GET /nodes/{deviceId}`, `PATCH /nodes/{deviceId}`, `DELETE /nodes/{deviceId}`, `GET /nodes/{deviceId}/history`, `POST /nodes/{deviceId}/commands` and `POST /assistant`.

The contracts live in [`fixtures/schemas/api/`](../fixtures/schemas/api/), and every example below is copied from [`fixtures/api/`](../fixtures/api/). If this page and the fixtures disagree, the fixtures win.

## Basics

| | |
|---|---|
| Base URL | The `ApiUrl` output of stack `pd-stack` (`https://{api-id}.execute-api.us-west-1.amazonaws.com`) |
| Auth | Every route needs `Authorization: Bearer <token>`, where the token is a Cognito ID or access token from user pool `us-west-1_UAbK8omG2`, app client `53ag8m9ir3lggeb4qo0p53arbp` |
| CORS origins | `https://main.dc3k8sg5zaosx.amplifyapp.com`, `http://localhost:5500` |
| Bodies | JSON, `Content-Type: application/json` |
| Times | Whole milliseconds since 1970 |

Find the base URL with:

```bash
aws cloudformation describe-stacks --stack-name pd-stack --region us-west-1 \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text
```

The API identifies the caller by the token's `sub` claim. A user only ever sees and registers nodes under their own account.

## Errors

API Gateway rejects a missing, expired, or invalid token before it reaches the Lambda, and the body is not the format below:

```
401 {"message":"Unauthorized"}
```

Every other error uses one shape ([schema](../fixtures/schemas/api/errors/error.schema.json)). `message` is for developers. The UI should choose its own words based on `code`.

```json
{ "error": { "code": "node_not_seen", "message": "no message from pd-8b21e4d0 yet" } }
```

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_body` | The body is missing, isn't JSON, isn't an object, or breaks a rule of its route (see each route) |
| 400 | `invalid_device_id` | `deviceId` isn't `pd-` plus 8 hex digits |
| 400 | `invalid_query` | A history query parameter is out of range (see below) |
| 400 | `invalid_command` | A command breaks its rules, or its limit doesn't fit the node's type |
| 404 | `node_not_found` | The node isn't registered to your account |
| 409 | `already_registered` | Some account already owns this node, whether yours or someone else's |
| 409 | `auto_mode` | `setLed` while the node is in auto mode |
| 422 | `node_not_seen` | The cloud has never received a message from this node |
| 500 | `internal` | Something failed on the server. Retry later |
| 502 | `publish_failed` | The command couldn't be handed to IoT Core. Retry |
| 502 | `assistant_unavailable` | The assistant's model call failed or ran out of time (the whole request has about 9 s). Retry |

## GET /nodes

Lists the signed-in user's nodes, oldest registration first. The dashboard polls this every 5 s. The tables are sized for about one dashboard polling at that rate, so more tabs or faster polling may be throttled and get `500`.

**Request:** no parameters or body.

```bash
curl -H "Authorization: Bearer $TOKEN" "$API_URL/nodes"
```

**Response `200`** ([schema](../fixtures/schemas/api/nodes.schema.json)), from [`nodes.two-nodes.json`](../fixtures/api/nodes.two-nodes.json):

```json
{
  "nodes": [
    {
      "deviceId": "pd-3f9a1c2b",
      "name": "Fridge door",
      "type": "door",
      "createdAt": 1762900000000,
      "pigHours": { "start": "23:00", "end": "05:00" },
      "online": true,
      "latest": {
        "ts": 1763164800123,
        "mode": "auto",
        "led": true,
        "door": "open",
        "openSec": 34,
        "limits": { "openMaxSec": 30 },
        "ack": "c-k3j9x2pq",
        "ackErr": null
      }
    },
    {
      "deviceId": "pd-8b21e4d0",
      "name": "Fridge temp",
      "type": "temp",
      "createdAt": 1762900100000,
      "pigHours": null,
      "online": true,
      "latest": {
        "ts": 1763164802456,
        "mode": "manual",
        "led": false,
        "tempC": 4.31,
        "limits": { "tempMaxC": 4.4 },
        "ack": null,
        "ackErr": null
      }
    }
  ]
}
```

A user with no nodes gets an empty list, never a 404 ([`nodes.none.json`](../fixtures/api/nodes.none.json)):

```json
{ "nodes": [] }
```

Node fields ([schema](../fixtures/schemas/api/node.schema.json)):

| Field | Meaning |
|---|---|
| `deviceId` | `pd-` plus 8 lowercase hex digits |
| `name` | Dashboard label, 1 to 40 characters |
| `type` | `door` or `temp`, taken from the node's latest message when it was registered |
| `createdAt` | When the node was registered |
| `pigHours` | Door nodes: `{start, end}` in Phoenix time, `HH:MM`, or `null` until set. Temp nodes: always `null` |
| `online` | `true` if `latest.ts` is less than 20 s old |
| `latest` | The node's last reported state. It's always present, because a node can't be registered before it reports. Door nodes have `door`, `openSec`, `limits.openMaxSec`. Temp nodes have `tempC` (`null` if the probe failed) and `limits.tempMaxC` |

A node whose stored data doesn't fit this shape is left out of the list, not returned half-broken. That happens if a node was re-flashed as the other type, or if its latest state was deleted. The Lambda logs `invalid_node` and the `pd-api-invalid-nodes` alarm emails `pd-alerts`.

`type` is fixed when the node is registered. To change a node's type, unclaim the node (`DELETE /nodes/{deviceId}`) and register it again.

## GET /nodes/available

Lists the nodes the cloud has heard from that no account has registered yet, so a new user can pick theirs instead of typing an ID. The dashboard calls it once when the user clicks **Show available devices**, then registers each box the user ticked with `POST /nodes`. It is not polled.

A node is listed when it has sent at least one message and no account owns it. A node whose last message `POST /nodes` would refuse (invalid, or both door and temp fields) is left out, so every listed ID can be registered. The list is every unclaimed node, not only the caller's, because ownership is first come, first served. Oldest device ID first.

**Request:** no parameters or body.

```bash
curl -H "Authorization: Bearer $TOKEN" "$API_URL/nodes/available"
```

**Response `200`** ([schema](../fixtures/schemas/api/available.schema.json)), from [`available.two-devices.json`](../fixtures/api/available.two-devices.json):

```json
{
  "devices": [
    { "deviceId": "pd-3f9a1c2b", "type": "door", "lastSeen": 1763164800123, "online": true },
    { "deviceId": "pd-8b21e4d0", "type": "temp", "lastSeen": 1763164802456, "online": true }
  ]
}
```

Nothing waiting gives an empty list, never a 404 ([`available.none.json`](../fixtures/api/available.none.json)):

```json
{ "devices": [] }
```

| Field | Meaning |
|---|---|
| `deviceId` | `pd-` plus 8 lowercase hex digits |
| `type` | `door` or `temp`, from the node's latest message |
| `lastSeen` | `ts` of the node's latest message |
| `online` | `true` if `lastSeen` is less than 20 s old |

Another user can claim a listed node before you do, so `POST /nodes` can still answer `409 already_registered`. The route scans `pd_latest`, which is fine for a handful of nodes; index unclaimed nodes if the fleet grows.

## POST /nodes

Registers a node to the signed-in user. The node must have sent at least one message through the gateway first, because its type comes from its latest message. Add the `201` body to the dashboard's list directly: a `GET /nodes` right after can miss the new node for a moment.

**Request body** ([schema](../fixtures/schemas/api/register-request.schema.json)):

| Field | Required | Rules |
|---|---|---|
| `deviceId` | yes | Trimmed and lowercased, then must match `^pd-[0-9a-f]{8}$` (so `" PD-8B21E4D0"` is accepted) |
| `name` | no | Trimmed, then 1 to 40 characters. Defaults to `deviceId` |

Unknown fields are ignored.

From [`register-request.temp.json`](../fixtures/api/register-request.temp.json):

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "deviceId": "pd-8b21e4d0", "name": "Fridge temp" }' "$API_URL/nodes"
```

Without a name, from [`register-request.no-name.json`](../fixtures/api/register-request.no-name.json), the node is named `pd-8b21e4d0`:

```json
{ "deviceId": "pd-8b21e4d0" }
```

**Response `201`**: the new node, in the same shape as a `GET /nodes` item ([schema](../fixtures/schemas/api/node.schema.json)), from [`node.temp.json`](../fixtures/api/node.temp.json):

```json
{
  "deviceId": "pd-8b21e4d0",
  "name": "Fridge temp",
  "type": "temp",
  "createdAt": 1762900100000,
  "pigHours": null,
  "online": true,
  "latest": {
    "ts": 1763164802456,
    "mode": "manual",
    "led": false,
    "tempC": 4.31,
    "limits": { "tempMaxC": 4.4 },
    "ack": null,
    "ackErr": null
  }
}
```

**Errors:**

`409`, the node already belongs to an account (yours or another), from [`error.already-registered.json`](../fixtures/api/errors/error.already-registered.json):

```json
{ "error": { "code": "already_registered", "message": "pd-8b21e4d0 is already registered" } }
```

`422`, no message from the node has reached the cloud yet. Power it on near the gateway, wait a few seconds, and try again. Messages with a missing or unknown `type`, or with both door and temp fields, are dropped by the IoT rule, so a node sending those also gets `422`. A latest message that reached the cloud but breaks the contract (for example, no `limits`) gets `422` with `"last message from pd-8b21e4d0 is invalid"`. From [`error.node-not-seen.json`](../fixtures/api/errors/error.node-not-seen.json):

```json
{ "error": { "code": "node_not_seen", "message": "no message from pd-8b21e4d0 yet" } }
```

`400` with `invalid_device_id` or `invalid_body`, the body broke a rule above (see [Errors](#errors)). These codes have no fixture file. The body has the same shape, for example:

```json
{ "error": { "code": "invalid_device_id", "message": "deviceId must be pd- plus 8 hex digits" } }
```

## GET /nodes/{deviceId}

Returns one of your nodes, in the same shape as a `GET /nodes` item ([schema](../fixtures/schemas/api/node.schema.json)). Example: [`node.door.json`](../fixtures/api/node.door.json).

```bash
curl -H "Authorization: Bearer $TOKEN" "$API_URL/nodes/pd-3f9a1c2b"
```

**Errors:** `400 invalid_device_id`, `404 node_not_found` when the node doesn't exist or belongs to another account, and `500 internal` when its stored state breaks the contract (logged as `invalid_node`, like `GET /nodes`).

## PATCH /nodes/{deviceId}

Changes a node's cloud settings and returns the updated node (`200`, same shape as `GET /nodes/{deviceId}`). Send only the fields you're changing. Limits are a command, not a setting (see below).

**Request body** ([schema](../fixtures/schemas/api/update-request.schema.json)):

| Field | Rules |
|---|---|
| `name` | Trimmed, then 1 to 40 characters |
| `pigHours` | Door nodes only. `{start, end}`, each trimmed, then `HH:MM` in Phoenix time. May cross midnight; `start` and `end` must differ. Can't be cleared back to `null` |

At least one field is required. Unknown fields are ignored. From [`update-request.door.json`](../fixtures/api/update-request.door.json):

```bash
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "Kitchen fridge door", "pigHours": { "start": "22:30", "end": "06:00" } }' "$API_URL/nodes/pd-3f9a1c2b"
```

**Errors:** `400 invalid_device_id`; `400 invalid_body` for a bad body, neither field, a bad name or time, `start` equal to `end`, or `pigHours` on a temp node; `404 node_not_found`.

## DELETE /nodes/{deviceId}

Unclaims one of the signed-in user's nodes. The node leaves the user's dashboard and shows up in [`GET /nodes/available`](#get-nodesavailable) again, so any account can register it, including this one.

**Request:** no body.

```bash
curl -X DELETE -H "Authorization: Bearer $TOKEN" "$API_URL/nodes/pd-8b21e4d0"
```

**Response `204`**, no body.

Only the node's row in `pd_nodes` is deleted. Its readings (`pd_latest`, `pd_history`) stay, keyed by `deviceId`, so the node is claimable again at once. `GET /nodes/{deviceId}/history` only returns readings from after the caller registered the node, so a later owner (or the same owner re-adding it) never sees earlier readings.

A `GET /nodes` right after a delete can still list the node for a moment, so the dashboard drops it from its own list directly (like it does after a register).

**Errors:** `400 invalid_device_id`, and `404 node_not_found` when the node isn't registered or belongs to another account (the two look the same).

## GET /nodes/{deviceId}/history

Returns a node's stored readings, newest first. Readings are kept forever. Live and recovered readings are mixed; `source` tells them apart. The dashboard charts the last 15 minutes.

**Query parameters** (all optional):

| Param | Default | Rules |
|---|---|---|
| `from` | `0` | Earliest `ts` to include, ms |
| `to` | no limit | Latest `ts` to include, ms. Must be at least `from` |
| `limit` | `300` | 1 to 1000 readings |
| `openings` | `false` | `true` or `false`. With `true`, only door opening rows come back (the pig log), and `limit` counts those rows. Door nodes only. `from` and `to` are then required and at most 12 hours apart |

```bash
curl -H "Authorization: Bearer $TOKEN" "$API_URL/nodes/pd-8b21e4d0/history?from=1763164000000&limit=100"
```

**Response `200`** ([schema](../fixtures/schemas/api/history.schema.json)), from [`history.temp.json`](../fixtures/api/history.temp.json):

```json
{
  "items": [
    { "ts": 1763164800123, "source": "live", "mode": "auto", "led": false, "tempC": 4.31, "limits": { "tempMaxC": 4.4 }, "ack": null, "ackErr": null },
    { "ts": 1763164512002, "source": "recovered", "mode": "auto", "led": false, "tempC": 4.28, "limits": { "tempMaxC": 4.4 }, "ack": null, "ackErr": null }
  ]
}
```

No readings in range gives `{ "items": [] }`. Door items also carry `pig`: on an opening row (`door` is `open`, `openSec` is `0`) it's `true` if the opening fell inside the node's `pigHours`, otherwise `false`; on every other row it's `null` ([`history.door.json`](../fixtures/api/history.door.json)).

With `openings=true` every row is an opening, so `pig` is `true` or `false`, never `null` ([`history.openings.json`](../fixtures/api/history.openings.json)). A pig window that crosses midnight is one `from`/`to` range, for example 18:00 to 06:00. The cloud reads every row in the range to find the openings. The 12-hour limit bounds the time span, not the number of rows read, so a dense window can exceed the table's 5 RCU read capacity and the request may be throttled and get `500`.

**Errors:** `400 invalid_device_id`; `400 invalid_query` for a bad parameter, `openings=true` without `from` and `to`, a span over 12 hours, or `openings=true` on a temp node; `404 node_not_found` when the node doesn't exist or belongs to another account.

## POST /nodes/{deviceId}/commands

Sends a command to a node through IoT Core (topic `pigdetector/{deviceId}/cmd`). `202` means sent, not done.

**Request body** ([schema](../fixtures/schemas/api/command-request.schema.json)), one of:

| `action` | Value | Example |
|---|---|---|
| `setMode` | `mode`: `auto` or `manual` | [`command-request.set-mode.json`](../fixtures/api/command-request.set-mode.json) |
| `setLed` | `led`: `true` or `false`. Manual mode only | [`command-request.set-led.json`](../fixtures/api/command-request.set-led.json) |
| `setLimits` | `limits.openMaxSec` (door, 5 to 600) or `limits.tempMaxC` (temp, -30 to 20) | [`command-request.limits.json`](../fixtures/api/command-request.limits.json) |

Unknown fields are ignored and not sent to the node.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{ "action": "setLimits", "limits": { "openMaxSec": 45 } }' "$API_URL/nodes/pd-3f9a1c2b/commands"
```

**Response `202`** ([schema](../fixtures/schemas/api/command.schema.json)), from [`command.sent.json`](../fixtures/api/command.sent.json):

```json
{ "cmdId": "c-k3j9x2pq" }
```

**Waiting for the result.** The node answers with one state message whose `ack` is the `cmdId`; the next regular message (about 2 s later) has `ack: null` again. So poll history, not the node: every 1 s, `GET /nodes/{deviceId}/history?limit=10`, and look for the item whose `ack` equals `cmdId`. Give up after 10 s. `ackErr: null` means it worked; otherwise it's the node's reason:

| `ackErr` | Meaning |
|---|---|
| `manual_mode_required` | `setLed` in auto mode |
| `invalid_mode`, `invalid_led_value`, `invalid_temp_limit`, `invalid_open_limit` | The value was the wrong type |
| `temp_limit_out_of_range`, `open_limit_out_of_range` | The limit was out of the node's range |
| `invalid_json`, `unknown_action` | The node couldn't read the command (the API never sends these, so it's a firmware or BLE problem) |
| `command_failed` | The node refused without a reason |

No answer within 10 s usually means the node or gateway is offline: the command isn't queued, so send it again once the node is back. A poll costs 2 reads per second, so several tabs waiting at once may be throttled and get `500`.

**Errors:**

`409`, `setLed` while the node's latest state says `auto`. Send `setMode` `manual` and wait for its ack first. From [`error.auto-mode.json`](../fixtures/api/errors/error.auto-mode.json):

```json
{ "error": { "code": "auto_mode", "message": "setLed needs manual mode" } }
```

`400 invalid_command` for a body that breaks the rules above, including a limit for the other node type or both limits at once. `400 invalid_body` when the body isn't a JSON object. `400 invalid_device_id`, `404 node_not_found`, and `502 publish_failed` when IoT Core couldn't take the command (safe to retry).

## POST /assistant

Answers a plain-language question about the signed-in user's own nodes. It is read-only: it never sends a command or changes a node. It reads each node's latest state, plus the last hour of temperature readings and the last 12 hours of door openings, and asks Amazon Nova 2 Lite. When the data can't answer, the answer says what is missing.

**Request body:** `{ "question": "..." }`, 1 to 500 characters after trimming.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"question":"How many times did the pigs visit at breakfast?"}' "$API_URL/assistant"
```

**Response `200`:**

```json
{ "answer": "pd-3f9a1c2b had 12 openings at breakfast in the last 12 hours, 10 of them pig visits.", "devices": ["pd-3f9a1c2b"], "model": "us.amazon.nova-2-lite-v1:0" }
```

`devices` lists your nodes whose `deviceId` appears in `answer`. Door openings are counted per window of the Phoenix-local day, over the last 12 hours: `midnight_snack` 00:00 to 04:00, `night` 04:00 to 06:00 and 20:00 to 24:00, `breakfast` 06:00 to 09:00, `snack` 09:00 to 11:00 and 14:00 to 17:00, `lunch` 11:00 to 14:00, `dinner` 17:00 to 20:00. Same-named windows from different days are combined. Temperature is available for the last hour only. Historical readings from before you registered a node are never used.

**Errors:** `400 invalid_body` when the body isn't a JSON object or `question` is missing, empty or over 500 characters, and `502 assistant_unavailable` when the model call fails or runs out of time (the whole request has about 9 s; safe to retry).
