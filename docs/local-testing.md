# Local testing

Run the whole app on your laptop: the web page, the real `pd-api` Lambda code, and simulated nodes. It needs **no AWS account, no Cognito login and no hardware**. Use it to try the dashboard, the *available devices* list, claiming and removing nodes, and two accounts at once.

## What runs

| Piece | Real or stand-in |
|---|---|
| `web/` pages | Real, served at `http://localhost:5500` |
| `cloud/lambda/pd_api/index.mjs` (all API routes) | Real, unchanged |
| AWS IoT publish (`POST /nodes/{id}/commands`) | Logged to the terminal. Simulated nodes ignore commands |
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

The `pd-0000xxxx` range is the one the stack reserves for test gateways, so these IDs can't collide with real hardware. Each door node opens for 12 s every minute. Each temp node drifts around 4.2 °C and crosses its 4.4 °C limit now and then, so the charts move.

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

## Call the API directly

The token is `local-<name>`. Open another terminal:

```bash
T="Authorization: Bearer local-1"
curl -H "$T" localhost:3000/nodes/available                      # unclaimed devices
curl -H "$T" -X POST -d '{"deviceId":"pd-00000001","name":"Door"}' localhost:3000/nodes
curl -H "$T" localhost:3000/nodes                                # my nodes
curl -H "$T" "localhost:3000/nodes/pd-00000001/history?limit=5"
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

Real Cognito sign-in, API Gateway's token check and CORS, DynamoDB's real limits (throttling at the provisioned capacity, eventual consistency on the `byOwner` index), IoT Core and the gateway. Test those on the deployed stack: see [setup.md](setup.md) and [api.md](api.md).
