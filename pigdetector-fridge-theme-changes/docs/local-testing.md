# Local testing

Run the whole app on your laptop: the web page, the real `pd-api` Lambda code, and simulated nodes. It needs **no AWS account, no Cognito login and no hardware**. Use it to try the dashboard, the *available devices* list, claiming and removing nodes, and two accounts at once.

## What runs

| Piece | Real or stand-in |
|---|---|
| `web/` pages | Real, served at `http://localhost:5500` |
| `cloud/lambda/pd_api/index.mjs` (all API routes) | Real, unchanged |
| AWS IoT publish (`POST /nodes/{id}/commands`) | Logged to the terminal, then the simulated node acts on it and acknowledges it like the firmware (mode, LED, limits). `SIM_MUTE=1` makes nodes ignore commands |
| Amazon Bedrock (the AI model behind `POST /assistant`) | A small rule-based stand-in. It sees the same data block and question the real model would, so the real Lambda code still runs. Every answer starts with *(local stand-in, not a real model)* |
| DynamoDB (`pd_nodes`, `pd_latest`, `pd_history`) | In-memory stand-in. Empty again after a restart |
| API Gateway | A small server at `http://localhost:3000` |
| Cognito login | Skipped. `?local=<name>` signs you in as user `<name>` |
| Nodes and gateway | Five simulated nodes that report every 2 s |

The simulated nodes:

| Device ID | Type | State at start |
|---|---|---|
| `pd-00000001` | door | free to claim |
| `pd-00000002` | temp | free to claim |
| `pd-00000003` | door | free to claim |
| `pd-00000004` | temp | free to claim |
| `pd-00000005` | temp | already owned by another account |

The `pd-0000xxxx` range is the one the stack reserves for test gateways, so these IDs can't collide with real hardware. Each door node opens for 12 s every minute (limit starts at 10 s). Each temp node drifts around 4.2 °C and crosses its 4.4 °C limit now and then, so the charts move. All nodes start in auto mode.

## Setup

You need Node 22 (the version in `.nvmrc`) and a terminal.

1. **Get the code and use Node 22.**

   ```bash
   cd pigdetector
   nvm use          # or any Node 22 install; check with: node -v
   ```

2. **Install the dev tools at the repo root.** This also turns on the pre-commit secret scan, and installs the tools that check the fixtures.

   ```bash
   npm install
   ```

3. **Install the Lambda's packages.**

   ```bash
   cd cloud/lambda/pd_api
   npm ci
   ```

4. **Check the tests pass before you start.** Both should end with `# fail 0`.

   ```bash
   npm test                      # Lambda tests (you're in cloud/lambda/pd_api)
   cd ../../.. && npm test       # fixture contracts (back at the repo root)
   cd cloud/lambda/pd_api
   ```

5. **Start the local server.** Leave this terminal open.

   ```bash
   npm run local
   ```

   You should see:

   ```
   API  http://localhost:3000  (token "local-<name>" is user <name>)
   Web  http://localhost:5500/dashboard.html?local=1
   Simulated nodes: pd-00000001 to pd-00000004 are free to claim; pd-00000005 belongs to another account.
   ```

   If a port is taken, pick others: `API_PORT=3001 WEB_PORT=5501 npm run local`. The web page expects the API on port 3000 and the stack's CORS list allows port 5500, so change ports only if you must.

6. **Open the app** at <http://localhost:5500/dashboard.html?local=1>. A dashed banner says *Local test mode: signed in as "1"*. You are user `1`, with no nodes yet.

## Walkthrough

### Claim devices

1. Click **Show available devices**. You should see `pd-00000001` to `pd-00000004`, each with a checkbox on the left and its type and online status. `pd-00000005` is not listed, because another account owns it.
2. Tick `pd-00000001` and `pd-00000002`. The button at the bottom, **Add selected devices to my dashboard**, was grey and is now active.
3. Click it. The status line says *Added 2 to your dashboard*, two cards appear below, and the two IDs leave the list.
4. The cards show live values and a chart that keeps updating every few seconds.

### Control a node (auto/manual, LED, limits)

Claim `pd-00000001` (door) and `pd-00000002` (temp), then use the **Controls** box on each card.

1. **Starts in Automatic.** The *Automatic* button is highlighted, the **LED** switch is greyed out with *Manual mode only*, and the card says `Mode auto`.
2. Click **Manual**. Status line: *Switching to manual mode…* then *Switched to manual mode.* (about 1 to 2 s). The card says `Mode manual` and the LED switch is now usable.
3. Click the **LED** switch. *LED turned on.* appears and the card says `LED on`. Click again for off. In manual mode the LED stays put, even when the door opens or the temperature crosses its limit.
4. Set a limit. Door card: type `45` in **Door open limit** and click **Set limit** (5 to 600 s, whole numbers). Temp card: type `3.8` in **Temperature limit** (-30 to 20 °C). The card's `Open limit (s)` / `Temp limit (°C)` row and the dashed chart line move to the new value. Limits work in either mode.
5. Click **Automatic**. The LED switch greys out again and the LED follows the limits: the door LED comes on when the door has been open longer than the limit, the temp LED when the temperature is above its limit.
6. Try bad values: `4` or `601` on the door, `21` on the temp node, `10.5` on the door, or an empty box. The page shows a red message and sends nothing.
7. Type a number in a limit box and wait 10 s without clicking **Set limit**. The page refreshes every 5 s, but your typing and cursor stay.
8. In the server terminal each command shows as a `publish pigdetector/pd-.../cmd {...}` line.

To see the *no answer* case, stop the server and restart it with `SIM_MUTE=1 npm run local`. Any control now shows *No answer from the node within 10 seconds…* and goes back to the node's real state.

### Ask AI (chat)

1. Click **💬 Ask AI** at the bottom right. A panel opens with four suggested questions. Without any claimed nodes, any question gets *You don't have any nodes registered yet…*
2. Claim `pd-00000001` and `pd-00000002`, then **wait about 10 s**. The assistant only sees readings from after you registered a node, so right after claiming it says there are no readings yet.
3. Click *What has the temperature been in the last hour?*. After a moment *Thinking…* is replaced by `pd-00000002: N readings in the last hour, from … to … °C`.
4. Type *How many pig visits were there at breakfast?* and press **Enter** (**Shift+Enter** starts a new line). Door answers count openings per time window.
5. Type *turn the LED on*. The answer says it is read-only and points you to the Controls.
6. Reload the page and reopen the chat: the conversation is still there for this tab. **Clear** empties it, and logging out removes it.
7. Press **Esc** to close the panel.

The stand-in only understands a few kinds of question (status, temperature, door and pig visits, a time of day such as breakfast, and commands). The real model, on the deployed site, handles free-form questions. To see the error message, restart with `ASSISTANT_FAIL=1 npm run local` and ask anything: *The assistant couldn't answer just now…* appears and your question goes back in the box.

### Remove (unclaim) a device

1. Click **Remove** on a card and confirm.
2. The card disappears and the status says *Removed pd-0000000X. It's available to add again.* With the available list open, the ID is back in it.
3. Wait 10 s. The card stays gone (the page hides it while the server catches up).

### Two accounts

Each browser tab keeps its own login, so two tabs are two users.

1. In a second tab open <http://localhost:5500/dashboard.html?local=2> (user `2`).
2. Click **Show available devices**. IDs user `1` claimed are missing from the list.
3. In the first tab, **Remove** one device. In the second tab click **Show available devices** twice (close, then reopen). The released ID appears, and user `2` can claim it.

### Error cases

| Try | Expect |
|---|---|
| Type `pd-00000005` into **Device ID** and click **Register node** | *That node is already registered to an account.* |
| Type `pd-0000ffff` (a node that never reported) | *The cloud hasn't heard from that node yet…* |
| Type `hello` | *Device ID must be pd- plus 8 hex digits.* |
| Two tabs both tick the same device and click **Add** | One succeeds. The other lists it under *Couldn't add* |
| Door limit `601`, `4` or `10.5` | Red message in the page, nothing sent |
| `setLed` by curl while in auto mode | `409 auto_mode` (the page greys the switch out so you can't) |
| A question with `ASSISTANT_FAIL=1` | *The assistant couldn't answer just now…* in the chat |
| Any control with `SIM_MUTE=1` | *No answer from the node within 10 seconds…* |

## Call the API directly

The token is `local-<name>`. Open another terminal:

```bash
T="Authorization: Bearer local-1"
curl -H "$T" localhost:3000/nodes/available                      # unclaimed devices
curl -H "$T" -X POST -d '{"deviceId":"pd-00000001","name":"Door"}' localhost:3000/nodes
curl -H "$T" localhost:3000/nodes                                # my nodes
curl -H "$T" "localhost:3000/nodes/pd-00000001/history?limit=5"
curl -H "$T" -X POST -d '{"action":"setMode","mode":"manual"}' localhost:3000/nodes/pd-00000001/commands   # 202 {"cmdId":"c-..."}
curl -H "$T" -X POST -d '{"action":"setLed","led":true}' localhost:3000/nodes/pd-00000001/commands
curl -H "$T" -X POST -d '{"action":"setLimits","limits":{"openMaxSec":45}}' localhost:3000/nodes/pd-00000001/commands
curl -H "$T" "localhost:3000/nodes/pd-00000001/history?limit=3"  # newest row has ack = the cmdId
curl -H "$T" -X POST -d '{"question":"Are my nodes online?"}' localhost:3000/assistant   # {"answer":"…","devices":[…],"model":"…"}
curl -H "$T" -X DELETE -i localhost:3000/nodes/pd-00000001       # unclaim: 204 No Content
curl -i localhost:3000/nodes                                     # no token: 401, as API Gateway does
```

## Start over

Press `Ctrl+C` in the server terminal and run `npm run local` again. All claims are forgotten and the simulated nodes start fresh. Reload the page.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Page says *Log in to see your nodes.* | The address has no `?local=1`, or you opened it in a new tab. Use <http://localhost:5500/dashboard.html?local=1>. Local mode only works on `localhost` or `127.0.0.1`, never on the deployed site. |
| *Couldn't load nodes: Failed to fetch* | The server isn't running, or the API isn't on port 3000. Check the server terminal. |
| `EADDRINUSE` when starting | Another program uses port 3000 or 5500. Stop it, or see step 5 for other ports. |
| `Cannot find package '@aws-sdk/…'` | Run `npm ci` inside `cloud/lambda/pd_api` (step 3). |
| `SyntaxError` about `with { type: 'json' }` | Node is older than 22. Run `nvm use`. |

## What this doesn't cover

The real firmware and BLE/gateway path (the simulated nodes copy the firmware's rules but are not it), real Cognito sign-in, API Gateway's token check and CORS, DynamoDB's real limits (throttling at the provisioned capacity, eventual consistency on the `byOwner` index), IoT Core and the gateway. Test those on the deployed stack: see [setup.md](setup.md) and [api.md](api.md).
