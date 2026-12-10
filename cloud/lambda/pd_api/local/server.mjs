// Runs the real pd-api handler on fake DynamoDB, IoT and nodes, and serves web/. See docs/local-testing.md.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { IoTDataPlaneClient } from '@aws-sdk/client-iot-data-plane';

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

// Simulated nodes don't act on commands, so a publish is only logged.
IoTDataPlaneClient.prototype.send = async function send(command) {
  console.log(`publish ${command.input.topic} ${Buffer.from(command.input.payload).toString('utf8')}`);
  return {};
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

function reading({ deviceId, type }, ts) {
  const base = { v: 1, deviceId, type, ts, mode: 'auto', ack: null, ackErr: null, source: 'live' };
  if (type === 'door') {
    // A 60 s cycle: open for the first 12 s, with the LED on once it has been open longer than the 10 s limit.
    const phase = ts % 60000;
    const open = phase < 12000;
    const openSec = open ? Math.floor(phase / 1000) : 0;
    return { ...base, led: open && openSec > 10, door: open ? 'open' : 'closed', openSec, limits: { openMaxSec: 10 } };
  }
  const tempC = Math.round((4.2 + 0.6 * Math.sin(ts / 25000 + Number(deviceId.slice(-1))) + (Math.random() - 0.5) * 0.1) * 100) / 100;
  return { ...base, led: tempC > 4.4, tempC, limits: { tempMaxC: 4.4 } };
}

function report(device, ts) {
  const row = reading(device, ts);
  tables.pd_latest.set(device.deviceId, row);
  tables.pd_history.push(structuredClone(row));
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
