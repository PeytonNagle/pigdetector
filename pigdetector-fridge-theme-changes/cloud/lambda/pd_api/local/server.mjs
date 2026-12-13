// Runs the real pd-api handler on fake DynamoDB, IoT and nodes, and serves web/. See docs/local-testing.md.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { IoTDataPlaneClient } from '@aws-sdk/client-iot-data-plane';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';

const API_PORT = Number(process.env.API_PORT ?? 3000);
const WEB_PORT = Number(process.env.WEB_PORT ?? 5500); // the port the stack's CORS list already allows
const WEB_DIR = fileURLToPath(new URL('../../../../web/', import.meta.url));
const TICK_MS = 2000;
const HISTORY_KEEP_MS = 20 * 60 * 1000;

const tables = { pd_nodes: new Map(), pd_latest: new Map(), pd_history: [] };

DynamoDBDocumentClient.prototype.send = async function send(command) {
  const input = command.input;
  const conditionFailed = () => new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
  if (command instanceof GetCommand) return { Item: structuredClone(tables[input.TableName].get(input.Key.deviceId)) };
  if (command instanceof ScanCommand) return { Items: structuredClone([...tables[input.TableName].values()]) };
  if (command instanceof PutCommand) {
    const table = tables[input.TableName];
    if (input.ConditionExpression === 'attribute_not_exists(deviceId)' && table.has(input.Item.deviceId)) throw conditionFailed();
    table.set(input.Item.deviceId, structuredClone(input.Item));
    return {};
  }
  if (command instanceof DeleteCommand) {
    const node = tables[input.TableName].get(input.Key.deviceId);
    if (input.ConditionExpression === 'ownerSub = :sub' && node?.ownerSub !== input.ExpressionAttributeValues[':sub']) throw conditionFailed();
    tables[input.TableName].delete(input.Key.deviceId);
    return {};
  }
  if (command instanceof UpdateCommand) {
    const table = tables[input.TableName];
    const item = table.get(input.Key.deviceId);
    const values = input.ExpressionAttributeValues;
    if (input.ConditionExpression === 'ownerSub = :sub' && item?.ownerSub !== values[':sub']) throw conditionFailed();
    for (const [alias, field] of Object.entries(input.ExpressionAttributeNames)) item[field] = structuredClone(values[`:${alias.slice(1)}`]);
    return { Attributes: structuredClone(item) };
  }
  if (command instanceof QueryCommand) {
    const values = input.ExpressionAttributeValues;
    if (input.TableName === 'pd_history') {
      const openingsOnly = input.FilterExpression !== undefined;
      const rows = tables.pd_history.filter((h) => h.deviceId === values[':d'] && h.ts >= values[':from'] && h.ts <= values[':to']
        && (!openingsOnly || (h.door === 'open' && h.openSec === 0)));
      return { Items: structuredClone(rows.sort((a, b) => b.ts - a.ts).slice(0, input.Limit)) };
    }
    return { Items: structuredClone([...tables.pd_nodes.values()].filter((n) => n.ownerSub === values[':sub'])) };
  }
  throw new Error(`local server: unsupported command ${command.constructor.name}`);
};

// A publish is logged, then the simulated node acts on it like the firmware does (see applyCommand).
// SIM_MUTE=1 makes the nodes ignore commands, to try the dashboard's "no answer" path.
const MUTE = process.env.SIM_MUTE === '1';
IoTDataPlaneClient.prototype.send = async function send(command) {
  const payload = Buffer.from(command.input.payload).toString('utf8');
  console.log(`publish ${command.input.topic} ${payload}`);
  if (!MUTE) applyCommand(JSON.parse(payload));
  return {};
};

// There is no Bedrock locally, so a small rule-based stand-in plays the model. Like the real one it only sees
// the <data> block and the question, so the real Lambda code (what it collects, the limits, the errors) still runs.
// ASSISTANT_FAIL=1 makes it fail, to try the chat's error message.
const WINDOW_WORDS = { breakfast: 'breakfast', lunch: 'lunch', dinner: 'dinner', snack: 'snack', midnight: 'midnight_snack', night: 'night' };

function standInAnswer(question, data) {
  const q = question.toLowerCase();
  const door = data.nodes.filter((n) => n.type === 'door');
  const temp = data.nodes.filter((n) => n.type === 'temp');
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (data.nodes.length === 0) return "You don't have any nodes registered yet, so I have no data to answer from.";
  if (/\b(turn|switch|set|change|send|enable|disable)\b/.test(q)) return "I'm read-only: I can't send commands or change settings. Use the Controls on the node's card.";
  const word = Object.keys(WINDOW_WORDS).find((w) => q.includes(w));
  if (word) {
    if (door.length === 0) return 'None of your nodes is a door node, so I have no openings to count.';
    return door.map((n) => {
      const w = n.windows?.[WINDOW_WORDS[word]];
      return w ? `${n.deviceId} had ${plural(w.openings, 'opening')} at ${word} since ${n.openingsSinceLocal}, ${w.pig} of them pig visits.` : `${n.deviceId} has no data for ${word} yet.`;
    }).join('\n');
  }
  if (/temp|cold|warm|hot|°|degree/.test(q)) {
    if (temp.length === 0) return 'None of your nodes is a temperature node, so I have no temperature readings.';
    return temp.map((n) => (n.lastHour.count
      ? `${n.deviceId}: ${n.lastHour.count} readings in the last hour, from ${n.lastHour.minC} to ${n.lastHour.maxC} °C (mean ${n.lastHour.meanC} °C). Its limit is ${n.latest.limits.tempMaxC} °C.`
      : `${n.deviceId} has no readings in the last hour.`)).join('\n');
  }
  if (/door|open|pig|visit/.test(q)) {
    if (door.length === 0) return 'None of your nodes is a door node, so I have no openings to report.';
    return door.map((n) => (n.lastOpeningAt
      ? `${n.deviceId} last opened at ${n.lastOpeningAt} (UTC), with ${plural(n.openingsLastHour, 'opening')} in the last hour.`
      : `${n.deviceId} has had no openings since ${n.openingsSinceLocal}.`)).join('\n');
  }
  return data.nodes.map((n) => `${n.deviceId} (${n.name}) is a ${n.type} node, ${n.online ? 'online' : 'offline'}, in ${n.latest.mode} mode, LED ${n.latest.led ? 'on' : 'off'}.`).join('\n');
}

BedrockRuntimeClient.prototype.send = async function send(command) {
  if (process.env.ASSISTANT_FAIL === '1') throw new Error('local stand-in set to fail');
  const text = command.input.messages[0].content[0].text;
  const data = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(text)[1]);
  const question = text.slice(text.lastIndexOf('\n\nQuestion: ') + '\n\nQuestion: '.length);
  console.log(`assistant question: ${question}`);
  return { output: { message: { content: [{ text: `(local stand-in, not a real model)\n${standInAnswer(question, data)}` }] } } };
};

// Imported after the patch is in place; the handler looks send() up at call time, so order is only for readability.
const { handler } = await import('../index.mjs');

// pd-0000xxxx is the range the stack reserves for test gateways, so these can never collide with real hardware.
const SIM = [
  { deviceId: 'pd-00000001', type: 'door' },
  { deviceId: 'pd-00000002', type: 'temp' },
  { deviceId: 'pd-00000003', type: 'door' },
  { deviceId: 'pd-00000004', type: 'temp' },
  { deviceId: 'pd-00000005', type: 'temp' }, // seeded as already owned by another account
];

// What each simulated node remembers between readings, like the firmware's globals.
const nodeState = new Map(SIM.map(({ deviceId, type }) => [
  deviceId,
  { mode: 'auto', manualLed: false, limits: type === 'door' ? { openMaxSec: 10 } : { tempMaxC: 4.4 } },
]));

function reading({ deviceId, type }, ts, ack = {}) {
  const state = nodeState.get(deviceId);
  const base = { v: 1, deviceId, type, ts, mode: state.mode, ack: ack.cmdId ?? null, ackErr: ack.ackErr ?? null, source: 'live' };
  // In auto the LED follows the limit; in manual it stays wherever the last setLed put it.
  const led = (byRule) => (state.mode === 'manual' ? state.manualLed : byRule);
  if (type === 'door') {
    // A 60 s cycle: open for the first 12 s, with the LED on once it has been open longer than the limit.
    const phase = ts % 60000;
    const open = phase < 12000;
    const openSec = open ? Math.floor(phase / 1000) : 0;
    return { ...base, led: led(open && openSec > state.limits.openMaxSec), door: open ? 'open' : 'closed', openSec, limits: { ...state.limits } };
  }
  const tempC = Math.round((4.2 + 0.6 * Math.sin(ts / 25000 + Number(deviceId.slice(-1))) + (Math.random() - 0.5) * 0.1) * 100) / 100;
  return { ...base, led: led(tempC > state.limits.tempMaxC), tempC, limits: { ...state.limits } };
}

function report(device, ts, ack) {
  const row = reading(device, ts, ack);
  tables.pd_latest.set(device.deviceId, row);
  tables.pd_history.push(structuredClone(row));
}

// The firmware's rules for setLimits: whole seconds 5 to 600 for a door, -30 to 20 °C for a temp node.
const LIMIT_RULES = {
  door: { key: 'openMaxSec', min: 5, max: 600, whole: true, invalid: 'invalid_open_limit', range: 'open_limit_out_of_range' },
  temp: { key: 'tempMaxC', min: -30, max: 20, whole: false, invalid: 'invalid_temp_limit', range: 'temp_limit_out_of_range' },
};

// Does what the node's firmware does with a command, then sends one extra state message at once with
// ack = cmdId (ackErr says why it refused). The regular tick goes back to ack null.
function applyCommand({ cmdId, deviceId, action, mode, led, limits }) {
  const device = SIM.find((d) => d.deviceId === deviceId);
  if (!device) return;
  const state = nodeState.get(deviceId);
  let ackErr = null;
  if (action === 'setMode') {
    if (mode === 'manual') {
      state.manualLed = tables.pd_latest.get(deviceId)?.led ?? false; // manual starts with the LED as it was
      state.mode = 'manual';
    } else if (mode === 'auto') state.mode = 'auto';
    else ackErr = 'invalid_mode';
  } else if (action === 'setLed') {
    if (state.mode !== 'manual') ackErr = 'manual_mode_required';
    else if (typeof led !== 'boolean') ackErr = 'invalid_led_value';
    else state.manualLed = led;
  } else if (action === 'setLimits') {
    const rule = LIMIT_RULES[device.type];
    const value = limits?.[rule.key];
    if (typeof value !== 'number' || (rule.whole && !Number.isInteger(value))) ackErr = rule.invalid;
    else if (value < rule.min || value > rule.max) ackErr = rule.range;
    else state.limits[rule.key] = value;
  } else ackErr = 'unknown_action';
  report(device, Date.now(), { cmdId, ackErr });
}

const OTHER_USER = '00000000-0000-4000-8000-000000000001';
const start = Date.now();
for (const device of SIM) {
  for (let ts = start - 10 * 60 * 1000; ts < start; ts += 5000) report(device, ts); // 10 min of history so charts aren't empty
  report(device, start);
}
tables.pd_nodes.set('pd-00000005', { v: 1, deviceId: 'pd-00000005', ownerSub: OTHER_USER, type: 'temp', name: 'Someone else\'s probe', createdAt: start - 3600000, pigHours: null });

setInterval(() => {
  const now = Date.now();
  for (const device of SIM) report(device, now);
  tables.pd_history = tables.pd_history.filter((h) => h.ts > now - HISTORY_KEEP_MS);
}, TICK_MS).unref();

// The token is "local-<name>"; each name becomes a stable fake Cognito user, so two tabs can be two accounts.
const subFor = (name) => {
  const h = createHash('sha1').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const ROUTES = [
  ['GET', /^\/nodes$/, 'GET /nodes'],
  ['POST', /^\/nodes$/, 'POST /nodes'],
  ['GET', /^\/nodes\/available$/, 'GET /nodes/available'],
  ['GET', /^\/nodes\/([^/]+)\/history$/, 'GET /nodes/{deviceId}/history'],
  ['GET', /^\/nodes\/([^/]+)$/, 'GET /nodes/{deviceId}'],
  ['PATCH', /^\/nodes\/([^/]+)$/, 'PATCH /nodes/{deviceId}'],
  ['DELETE', /^\/nodes\/([^/]+)$/, 'DELETE /nodes/{deviceId}'],
  ['POST', /^\/nodes\/([^/]+)\/commands$/, 'POST /nodes/{deviceId}/commands'],
  ['POST', /^\/assistant$/, 'POST /assistant'],
];

function cors(req) {
  return {
    'access-control-allow-origin': req.headers.origin ?? '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, PATCH, DELETE',
    vary: 'origin',
  };
}

// A malformed %-escape would otherwise throw out of the request handler and stop the server.
function decodePath(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return res.writeHead(204, cors(req)).end();
  const match = ROUTES.map(([method, re, routeKey]) => [method, re.exec(url.pathname), routeKey]).find(([method, m]) => m && method === req.method);
  const token = /^Bearer local-(.+)$/.exec(req.headers.authorization ?? '')?.[1];
  let out;
  if (!token) out = { statusCode: 401, body: JSON.stringify({ message: 'Unauthorized' }) }; // what API Gateway answers
  else if (!match) out = { statusCode: 404, body: JSON.stringify({ message: 'Not Found' }) };
  else if (match[1][1] && decodePath(match[1][1]) === null) out = { statusCode: 400, body: JSON.stringify({ message: 'Bad Request' }) };
  else {
    out = await handler({
      routeKey: match[2],
      pathParameters: match[1][1] ? { deviceId: decodePath(match[1][1]) } : undefined,
      queryStringParameters: url.search ? Object.fromEntries(url.searchParams) : undefined,
      body: await readBody(req),
      isBase64Encoded: false,
      requestContext: { authorizer: { jwt: { claims: { sub: subFor(token) } } } },
    });
  }
  res.writeHead(out.statusCode, { 'content-type': 'application/json', ...cors(req) }).end(out.body);
}).listen(API_PORT, () => console.log(`API  http://localhost:${API_PORT}  (token "local-<name>" is user <name>)`));

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  let rel = decodePath(new URL(req.url, 'http://localhost').pathname);
  if (rel === null) return res.writeHead(400).end();
  if (rel.endsWith('/')) rel += 'index.html';
  // resolve() and sep keep this right on Windows, where paths use backslashes.
  const root = resolve(WEB_DIR);
  const file = resolve(root, `.${rel}`);
  if (!file.startsWith(root + sep)) return res.writeHead(403).end();
  let content;
  try {
    content = await readFile(file); // read first, so a missing file (like /favicon.ico) can still get a 404
  } catch {
    return res.writeHead(404).end('Not found');
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(content);
}).listen(WEB_PORT, () => {
  console.log(`Web  http://localhost:${WEB_PORT}/dashboard.html?local=1`);
  console.log('Simulated nodes: pd-00000001 to pd-00000004 are free to claim; pd-00000005 belongs to another account.');
});
