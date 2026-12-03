import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { IoTDataPlaneClient } from '@aws-sdk/client-iot-data-plane';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { handler } from '../index.mjs';
import { validate } from '../lib/schemas.mjs';
import dbDoor from '../../../../fixtures/db/node.door.json' with { type: 'json' };
import dbTemp from '../../../../fixtures/db/node.temp.json' with { type: 'json' };
import latestTemp from '../../../../fixtures/db/latest.temp.json' with { type: 'json' };
import apiDoor from '../../../../fixtures/api/node.door.json' with { type: 'json' };
import apiTemp from '../../../../fixtures/api/node.temp.json' with { type: 'json' };
import twoNodes from '../../../../fixtures/api/nodes.two-nodes.json' with { type: 'json' };
import availableTwo from '../../../../fixtures/api/available.two-devices.json' with { type: 'json' };
import availableNone from '../../../../fixtures/api/available.none.json' with { type: 'json' };
import registerTemp from '../../../../fixtures/api/register-request.temp.json' with { type: 'json' };
import registerNoName from '../../../../fixtures/api/register-request.no-name.json' with { type: 'json' };
import alreadyRegistered from '../../../../fixtures/api/errors/error.already-registered.json' with { type: 'json' };
import notSeen from '../../../../fixtures/api/errors/error.node-not-seen.json' with { type: 'json' };
import dbHistoryDoor from '../../../../fixtures/db/history.door.json' with { type: 'json' };
import apiHistoryDoor from '../../../../fixtures/api/history.door.json' with { type: 'json' };
import apiHistoryTemp from '../../../../fixtures/api/history.temp.json' with { type: 'json' };
import apiHistoryOpenings from '../../../../fixtures/api/history.openings.json' with { type: 'json' };
import updateDoor from '../../../../fixtures/api/update-request.door.json' with { type: 'json' };
import setMode from '../../../../fixtures/api/command-request.set-mode.json' with { type: 'json' };
import setLed from '../../../../fixtures/api/command-request.set-led.json' with { type: 'json' };
import setLimits from '../../../../fixtures/api/command-request.limits.json' with { type: 'json' };
import autoMode from '../../../../fixtures/api/errors/error.auto-mode.json' with { type: 'json' };

const SUB = dbDoor.ownerSub;
const NOW = 1763164805000;
const latestDoor = { v: 1, deviceId: dbDoor.deviceId, type: 'door', ...apiDoor.latest, source: 'live' };
const nodeTemp = { ...dbTemp, name: apiTemp.name };

const conditionFailed = () => new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

let nodes;
let latest;
let history;
let historyPageSize;
let sent;
let writeError;
let published;
let publishError;
let bedrockSent;
let bedrockReply;

beforeEach(() => {
  nodes = {};
  latest = {};
  history = [];
  historyPageSize = Infinity;
  sent = [];
  writeError = null;
  published = [];
  publishError = null;
  bedrockSent = [];
  bedrockReply = async () => ({ output: { message: { content: [{ text: 'The door opened twice.' }] } } });
  // Hooks also run around subtests, inside a test whose mocks are still on.
  mock.restoreAll();
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  mock.method(DynamoDBDocumentClient.prototype, 'send', async (command) => {
    sent.push(command);
    const input = command.input;
    if (command instanceof QueryCommand && input.TableName === 'pd_history') {
      const { ':d': d, ':from': from, ':to': to } = input.ExpressionAttributeValues;
      const rows = history.filter((h) => h.deviceId === d && h.ts >= from && h.ts <= to).sort((a, b) => b.ts - a.ts);
      const rest = input.ExclusiveStartKey ? rows.filter((h) => h.ts < input.ExclusiveStartKey.ts) : rows;
      // Like DynamoDB, Limit and the page size count rows read, and the filter runs after the read.
      const page = rest.slice(0, Math.min(input.Limit ?? Infinity, historyPageSize));
      const Items = input.FilterExpression ? page.filter((h) => h.door === 'open' && h.openSec === 0) : page;
      return { Items, LastEvaluatedKey: rest.length > page.length ? { deviceId: d, ts: page.at(-1).ts } : undefined };
    }
    if (command instanceof QueryCommand) {
      const sub = input.ExpressionAttributeValues[':sub'];
      return { Items: Object.values(nodes).filter((n) => n.ownerSub === sub) };
    }
    if (command instanceof DeleteCommand) {
      const node = nodes[input.Key.deviceId];
      if (!node || node.ownerSub !== input.ExpressionAttributeValues[':sub']) {
        throw new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
      }
      delete nodes[input.Key.deviceId];
      return {};
    }
    if (command instanceof ScanCommand) return { Items: Object.values(input.TableName === 'pd_nodes' ? nodes : latest) };
    if (command instanceof GetCommand) return { Item: (input.TableName === 'pd_nodes' ? nodes : latest)[input.Key.deviceId] };
    if (command instanceof PutCommand) {
      if (writeError) throw writeError;
      nodes[input.Item.deviceId] = input.Item;
      return {};
    }
    if (command instanceof UpdateCommand) {
      if (writeError) throw writeError;
      const { deviceId } = input.Key;
      if (nodes[deviceId]?.ownerSub !== input.ExpressionAttributeValues[':sub']) throw conditionFailed();
      const set = Object.entries(input.ExpressionAttributeNames).map(([ref, field]) => [field, input.ExpressionAttributeValues[`:${ref.slice(1)}`]]);
      nodes[deviceId] = { ...nodes[deviceId], ...Object.fromEntries(set) };
      return { Attributes: nodes[deviceId] };
    }
    throw new Error(`unexpected command ${command.constructor.name}`);
  });
  mock.method(IoTDataPlaneClient.prototype, 'send', async (command) => {
    if (publishError) throw publishError;
    published.push(command.input);
    return {};
  });
  mock.method(BedrockRuntimeClient.prototype, 'send', async (command, options) => {
    bedrockSent.push({ input: command.input, options });
    return bedrockReply(command);
  });
});

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});

const call = async (routeKey, body, extra = {}) => {
  const res = await handler({
    ...extra,
    routeKey,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: { sub: SUB } } } },
  });
  return { status: res.statusCode, body: res.body === undefined ? undefined : JSON.parse(res.body) };
};

// Every response must match its contract, whatever the test checks next.
const expectError = (res, status, code) => {
  validate('api/errors/error', res.body);
  assert.equal(res.status, status);
  assert.equal(res.body.error.code, code);
};

test('GET /nodes joins the caller\'s nodes with their latest state', async () => {
  nodes = { [dbTemp.deviceId]: nodeTemp, [dbDoor.deviceId]: dbDoor, 'pd-99999999': { ...dbDoor, deviceId: 'pd-99999999', ownerSub: '00000000-0000-4000-8000-000000000000' } };
  latest = { [dbDoor.deviceId]: latestDoor, [dbTemp.deviceId]: latestTemp };
  const res = await call('GET /nodes');
  validate('api/nodes', res.body);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, twoNodes);
  const query = sent.find((c) => c instanceof QueryCommand).input;
  assert.equal(query.IndexName, 'byOwner');
  assert.equal(query.ExpressionAttributeValues[':sub'], SUB);
});

test('GET /nodes marks a node offline when its latest state is 20 s old', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: { ...latestDoor, ts: NOW - 20000 } };
  const res = await call('GET /nodes');
  validate('api/nodes', res.body);
  assert.equal(res.body.nodes[0].online, false);
});

test('GET /nodes returns an empty list when the caller has no nodes', async () => {
  const res = await call('GET /nodes');
  validate('api/nodes', res.body);
  assert.deepEqual(res, { status: 200, body: { nodes: [] } });
});

test('GET /nodes leaves out a bad node and logs it', async (t) => {
  const cases = {
    'type changed since registration': { ...latestTemp, deviceId: dbDoor.deviceId },
    'no latest row': undefined,
  };
  for (const [name, badLatest] of Object.entries(cases)) {
    await t.test(name, async () => {
      const log = mock.method(console, 'error', () => {});
      nodes = { [dbDoor.deviceId]: dbDoor, [dbTemp.deviceId]: nodeTemp };
      latest = { [dbDoor.deviceId]: badLatest, [dbTemp.deviceId]: latestTemp };
      const res = await call('GET /nodes');
      validate('api/nodes', res.body);
      assert.deepEqual(res.body, { nodes: [apiTemp] });
      assert.equal(log.mock.callCount(), 1);
      assert.deepEqual(
        { event: 'invalid_node', deviceId: dbDoor.deviceId },
        (({ event, deviceId }) => ({ event, deviceId }))(JSON.parse(log.mock.calls[0].arguments[0])),
      );
    });
  }
});


test('GET /nodes/available lists reported nodes that no account has registered', async () => {
  nodes = { 'pd-99999999': { ...dbDoor, deviceId: 'pd-99999999' } };
  latest = {
    [dbTemp.deviceId]: latestTemp,
    [dbDoor.deviceId]: latestDoor,
    'pd-99999999': { ...latestDoor, deviceId: 'pd-99999999' },
  };
  const res = await call('GET /nodes/available');
  validate('api/available', res.body);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, availableTwo);
  assert.deepEqual(sent.filter((c) => c instanceof ScanCommand).map((c) => c.input.TableName), ['pd_latest', 'pd_nodes']);
  assert.equal(sent.some((c) => c instanceof GetCommand), false);
});

test('GET /nodes/available marks a silent node offline', async () => {
  latest = { [dbDoor.deviceId]: { ...latestDoor, ts: NOW - 20000 } };
  const res = await call('GET /nodes/available');
  validate('api/available', res.body);
  assert.equal(res.body.devices[0].online, false);
});

test('GET /nodes/available returns an empty list when nothing is waiting', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: latestDoor };
  const res = await call('GET /nodes/available');
  validate('api/available', res.body);
  assert.deepEqual(res, { status: 200, body: availableNone });
});

test('GET /nodes/available leaves out a node POST /nodes would refuse, without logging', async () => {
  const log = mock.method(console, 'error', () => {});
  latest = { [dbTemp.deviceId]: latestTemp, [dbDoor.deviceId]: { ...latestDoor, limits: undefined } };
  const res = await call('GET /nodes/available');
  validate('api/available', res.body);
  assert.deepEqual(res.body.devices.map((d) => d.deviceId), [dbTemp.deviceId]);
  assert.equal(log.mock.callCount(), 0);
});

test('DELETE /nodes/{id} unclaims the caller\'s node, which then shows as available again', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: latestDoor };
  const res = await call('DELETE /nodes/{deviceId}', undefined, { pathParameters: { deviceId: dbDoor.deviceId } });
  assert.deepEqual(res, { status: 204, body: undefined });
  assert.deepEqual(nodes, {});
  const del = sent.find((c) => c instanceof DeleteCommand).input;
  assert.equal(del.TableName, 'pd_nodes');
  assert.equal(del.ConditionExpression, 'ownerSub = :sub');
  assert.equal(del.ExpressionAttributeValues[':sub'], SUB);
  const available = await call('GET /nodes/available');
  assert.deepEqual(available.body.devices.map((d) => d.deviceId), [dbDoor.deviceId]);
  assert.equal(Object.keys(latest).length, 1, 'pd_latest is left alone');
});

test('DELETE /nodes/{id} treats another account\'s node and an unknown node as not found', async (t) => {
  const other = { ...dbDoor, ownerSub: '00000000-0000-4000-8000-000000000000' };
  const cases = { 'someone else\'s node': { [dbDoor.deviceId]: other }, 'unregistered node': {} };
  for (const [name, stored] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = { ...stored };
      expectError(await call('DELETE /nodes/{deviceId}', undefined, { pathParameters: { deviceId: dbDoor.deviceId } }), 404, 'node_not_found');
      assert.deepEqual(nodes, stored);
    });
  }
});

test('DELETE /nodes/{id} rejects a bad device ID', async () => {
  expectError(await call('DELETE /nodes/{deviceId}', undefined, { pathParameters: { deviceId: 'pd-xyz' } }), 400, 'invalid_device_id');
  assert.equal(sent.length, 0);
});

test('POST /nodes registers a seen node to the caller', async () => {
  latest = { [dbTemp.deviceId]: latestTemp };
  const res = await call('POST /nodes', registerTemp);
  validate('api/node', res.body);
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { ...apiTemp, createdAt: NOW });
  const put = sent.find((c) => c instanceof PutCommand).input;
  validate('db/node', put.Item);
  assert.equal(put.TableName, 'pd_nodes');
  assert.equal(put.Item.ownerSub, SUB);
  assert.equal(put.Item.type, latestTemp.type);
  assert.equal(put.ConditionExpression, 'attribute_not_exists(deviceId)');
});

test('POST /nodes trims and lowercases the device ID', async () => {
  latest = { [dbTemp.deviceId]: latestTemp };
  const res = await call('POST /nodes', { deviceId: '  PD-8B21E4D0 ' });
  assert.equal(res.status, 201);
  assert.equal(res.body.deviceId, 'pd-8b21e4d0');
  assert.ok(nodes['pd-8b21e4d0']);
});

test('POST /nodes names the node after its ID when no name is given', async () => {
  latest = { [dbTemp.deviceId]: latestTemp };
  const res = await call('POST /nodes', registerNoName);
  assert.equal(res.status, 201);
  assert.equal(nodes[dbTemp.deviceId].name, dbTemp.deviceId);
});

test('POST /nodes rejects bad bodies', async (t) => {
  // Each case names the code it should get, so a case can't pass by failing for another reason.
  const cases = {
    'ID not matching the pattern': [{ deviceId: 'pd-xyz' }, 'invalid_device_id'],
    'numeric ID': [{ deviceId: 12345678 }, 'invalid_device_id'],
    'bad ID and bad name': [{ deviceId: 'nope', name: '' }, 'invalid_device_id'],
    'not JSON': ['{deviceId:', 'invalid_body'],
    'no body': [undefined, 'invalid_body'],
    'null body': ['null', 'invalid_body'],
    'array body': [[registerTemp], 'invalid_body'],
    'missing ID': [{ name: 'Fridge' }, 'invalid_body'],
    'blank name': [{ ...registerTemp, name: '   ' }, 'invalid_body'],
    'name over 40 characters': [{ ...registerTemp, name: 'x'.repeat(41) }, 'invalid_body'],
    'numeric name': [{ ...registerTemp, name: 7 }, 'invalid_body'],
  };
  for (const [name, [body, code]] of Object.entries(cases)) {
    await t.test(name, async () => {
      latest = { [dbTemp.deviceId]: latestTemp };
      expectError(await call('POST /nodes', body), 400, code);
      assert.equal(sent.length, 0);
    });
  }
});

test('POST /nodes refuses a node any account already registered', async () => {
  latest = { [dbTemp.deviceId]: latestTemp };
  writeError = new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
  const res = await call('POST /nodes', registerTemp);
  expectError(res, 409, 'already_registered');
  assert.deepEqual(res.body, alreadyRegistered);
});

test('POST /nodes refuses a node the cloud has never heard from', async () => {
  const res = await call('POST /nodes', registerTemp);
  expectError(res, 422, 'node_not_seen');
  assert.deepEqual(res.body, notSeen);
  assert.equal(sent.some((c) => c instanceof PutCommand), false);
});

test('POST /nodes refuses a node whose last message breaks the contract', async (t) => {
  // Each would store a node that GET /nodes then leaves out forever, while a retry gets 409.
  const { limits: _limits, ...noLimits } = latestTemp;
  const cases = {
    'missing limits': noLimits,
    'unknown type': { ...latestTemp, type: 'Temp' },
  };
  for (const [name, badLatest] of Object.entries(cases)) {
    await t.test(name, async () => {
      latest = { [dbTemp.deviceId]: badLatest };
      expectError(await call('POST /nodes', registerTemp), 422, 'node_not_seen');
      assert.equal(sent.some((c) => c instanceof PutCommand), false);
    });
  }
});

const HISTORY_ROUTE = 'GET /nodes/{deviceId}/history';
const getHistory = (deviceId, query) => call(HISTORY_ROUTE, undefined, { pathParameters: { deviceId }, queryStringParameters: query });
const tempRows = () => apiHistoryTemp.items.map((item) => ({ v: 1, deviceId: dbTemp.deviceId, type: 'temp', ...item }));

test('GET history returns the caller\'s readings newest first, without deviceId, type or v', async () => {
  nodes = { [dbTemp.deviceId]: nodeTemp };
  history = [...tempRows()].reverse();
  const res = await getHistory(dbTemp.deviceId);
  validate('api/history', res.body);
  assert.deepEqual(res, { status: 200, body: apiHistoryTemp });
});

test('GET history gives a pig verdict only on door openings inside pig hours', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  const later = { ...dbHistoryDoor, ts: dbHistoryDoor.ts + 5000, openSec: 5 };
  history = [dbHistoryDoor, later];
  const res = await getHistory(dbDoor.deviceId);
  validate('api/history', res.body);
  assert.deepEqual(res.body, apiHistoryDoor);
  nodes = { [dbDoor.deviceId]: { ...dbDoor, pigHours: { start: '08:00', end: '09:00' } } };
  assert.equal((await getHistory(dbDoor.deviceId)).body.items[1].pig, false);
});

const doorRow = (ts, openSec, door = 'open') => ({ ...dbHistoryDoor, ts, door, openSec });
const [openingNight, openingDay] = apiHistoryOpenings.items;

test('GET history with openings=true returns only opening rows with a pig verdict', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  history = [
    doorRow(openingNight.ts, 0),
    doorRow(openingNight.ts + 5000, 5),
    doorRow(openingNight.ts + 9000, 0, 'closed'),
    doorRow(openingDay.ts, 0),
  ];
  const res = await getHistory(dbDoor.deviceId, { openings: 'true', from: String(openingDay.ts), to: String(openingNight.ts + 9000) });
  validate('api/history', res.body);
  assert.deepEqual(res.body, apiHistoryOpenings);
});

test('GET history with openings=true fills limit across pages of non-openings', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  const base = openingNight.ts;
  history = [0, 1, 2, 3, 4, 5, 6].map((i) => doorRow(base - i * 1000, i % 3 === 0 ? 0 : i));
  historyPageSize = 2;
  const res = await getHistory(dbDoor.deviceId, { openings: 'true', from: String(base - 6000), to: String(base), limit: '2' });
  assert.deepEqual(res.body.items.map((item) => item.ts), [base, base - 3000]);
});

test('GET history with openings=true rejects a temp node without reading history', async () => {
  nodes = { [dbTemp.deviceId]: nodeTemp };
  history = tempRows();
  const res = await getHistory(dbTemp.deviceId, { openings: 'true', from: '0', to: '1000' });
  expectError(res, 400, 'invalid_query');
  assert.equal(sent.some((c) => c instanceof QueryCommand), false);
});

test('GET history applies from, to and limit', async () => {
  nodes = { [dbTemp.deviceId]: nodeTemp };
  history = tempRows();
  const [newest, oldest] = apiHistoryTemp.items;
  assert.deepEqual((await getHistory(dbTemp.deviceId, { limit: '1' })).body.items, [newest]);
  assert.deepEqual((await getHistory(dbTemp.deviceId, { to: String(oldest.ts) })).body.items, [oldest]);
  assert.deepEqual((await getHistory(dbTemp.deviceId, { from: String(newest.ts + 1) })).body, { items: [] });
  assert.deepEqual((await getHistory(dbTemp.deviceId, { openings: 'false' })).body.items, [newest, oldest]);
});

test('GET history hides readings from before the caller registered the node', async () => {
  const [newest, oldest] = apiHistoryTemp.items;
  nodes = { [dbTemp.deviceId]: { ...nodeTemp, createdAt: newest.ts } };
  history = tempRows();
  assert.deepEqual((await getHistory(dbTemp.deviceId)).body.items, [newest]);
  assert.deepEqual((await getHistory(dbTemp.deviceId, { to: String(oldest.ts) })).body, { items: [] });
});

test('GET history hides nodes the caller doesn\'t own', async (t) => {
  const cases = {
    'another account\'s node': { [dbTemp.deviceId]: { ...nodeTemp, ownerSub: '00000000-0000-4000-8000-000000000000' } },
    'unregistered node': {},
  };
  for (const [name, owned] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = owned;
      history = tempRows();
      expectError(await getHistory(dbTemp.deviceId), 404, 'node_not_found');
      assert.equal(sent.some((c) => c instanceof QueryCommand), false);
    });
  }
});

test('GET history rejects bad IDs and queries', async (t) => {
  const cases = {
    'bad ID': ['pd-xyz', {}, 'invalid_device_id'],
    'non-numeric from': [dbTemp.deviceId, { from: 'yesterday' }, 'invalid_query'],
    'from after to': [dbTemp.deviceId, { from: '10', to: '5' }, 'invalid_query'],
    'limit 0': [dbTemp.deviceId, { limit: '0' }, 'invalid_query'],
    'limit over 1000': [dbTemp.deviceId, { limit: '1001' }, 'invalid_query'],
    'openings not true or false': [dbDoor.deviceId, { openings: '1', from: '0', to: '1000' }, 'invalid_query'],
    'openings named like an object method': [dbDoor.deviceId, { openings: 'toString', from: '0', to: '1000' }, 'invalid_query'],
    'bounds too large to be numbers': [dbDoor.deviceId, { openings: 'true', from: '9'.repeat(400), to: '9'.repeat(400) }, 'invalid_query'],
    'openings without from': [dbDoor.deviceId, { openings: 'true', to: '1000' }, 'invalid_query'],
    'openings without to': [dbDoor.deviceId, { openings: 'true', from: '0' }, 'invalid_query'],
    'openings over 12 hours': [dbDoor.deviceId, { openings: 'true', from: '0', to: String(12 * 3600 * 1000 + 1) }, 'invalid_query'],
  };
  for (const [name, [deviceId, query, code]] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = { [dbTemp.deviceId]: nodeTemp };
      expectError(await getHistory(deviceId, query), 400, code);
      assert.equal(sent.length, 0);
    });
  }
});

const OTHER_SUB = '00000000-0000-4000-8000-000000000000';
const withPath = (deviceId) => ({ pathParameters: { deviceId } });
const getNode = (deviceId) => call('GET /nodes/{deviceId}', undefined, withPath(deviceId));
const patchNode = (deviceId, body) => call('PATCH /nodes/{deviceId}', body, withPath(deviceId));
const sendCommand = (deviceId, body) => call('POST /nodes/{deviceId}/commands', body, withPath(deviceId));
const nodeUpdate = () => sent.find((c) => c instanceof UpdateCommand)?.input;
const payloadOf = (input) => JSON.parse(Buffer.from(input.payload).toString('utf8'));

test('GET node rejects a bad device ID before reading', async () => {
  expectError(await getNode('pd-xyz'), 400, 'invalid_device_id');
  assert.equal(sent.length, 0);
});

test('GET node hides nodes the caller doesn\'t own', async (t) => {
  const cases = {
    'another account\'s node': { [dbDoor.deviceId]: { ...dbDoor, ownerSub: OTHER_SUB } },
    'unregistered node': {},
  };
  for (const [name, owned] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = owned;
      latest = { [dbDoor.deviceId]: latestDoor };
      expectError(await getNode(dbDoor.deviceId), 404, 'node_not_found');
      assert.equal(sent.some((c) => c.input.TableName === 'pd_latest'), false);
    });
  }
});

test('GET node returns the caller\'s node joined with its latest state', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: latestDoor };
  const res = await getNode(dbDoor.deviceId);
  validate('api/node', res.body);
  assert.deepEqual(res, { status: 200, body: apiDoor });
});

test('GET node answers 500 and logs a node whose stored state breaks the contract', async () => {
  const log = mock.method(console, 'error', () => {});
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: { ...latestTemp, deviceId: dbDoor.deviceId } };
  expectError(await getNode(dbDoor.deviceId), 500, 'internal');
  assert.equal(JSON.parse(log.mock.calls[0].arguments[0]).event, 'invalid_node');
});

test('PATCH node rejects bad IDs and bodies', async (t) => {
  const cases = {
    'bad ID': ['pd-xyz', updateDoor, 'invalid_device_id'],
    'not JSON': [dbDoor.deviceId, '{name:', 'invalid_body'],
    'no body': [dbDoor.deviceId, undefined, 'invalid_body'],
    'array body': [dbDoor.deviceId, [updateDoor], 'invalid_body'],
    'neither field': [dbDoor.deviceId, { color: 'red' }, 'invalid_body'],
    'blank name': [dbDoor.deviceId, { name: '   ' }, 'invalid_body'],
    'name over 40 characters': [dbDoor.deviceId, { name: 'x'.repeat(41) }, 'invalid_body'],
    'numeric name': [dbDoor.deviceId, { name: 7 }, 'invalid_body'],
    'hour 24': [dbDoor.deviceId, { pigHours: { start: '24:00', end: '05:00' } }, 'invalid_body'],
    'start equals end': [dbDoor.deviceId, { pigHours: { start: '05:00', end: '05:00' } }, 'invalid_body'],
    'null pig hours': [dbDoor.deviceId, { pigHours: null }, 'invalid_body'],
  };
  for (const [name, [deviceId, body, code]] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = { [dbDoor.deviceId]: dbDoor };
      latest = { [dbDoor.deviceId]: latestDoor };
      expectError(await patchNode(deviceId, body), 400, code);
      assert.equal(nodeUpdate(), undefined);
    });
  }
});

test('PATCH node hides nodes the caller doesn\'t own', async (t) => {
  const cases = {
    'another account\'s node': [{ [dbDoor.deviceId]: { ...dbDoor, ownerSub: OTHER_SUB } }, null],
    'unregistered node': [{}, null],
    'owner changed before the write': [{ [dbDoor.deviceId]: dbDoor }, conditionFailed()],
  };
  for (const [name, [owned, error]] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = owned;
      writeError = error;
      latest = { [dbDoor.deviceId]: latestDoor };
      expectError(await patchNode(dbDoor.deviceId, updateDoor), 404, 'node_not_found');
      if (!error) assert.equal(nodeUpdate(), undefined);
    });
  }
});

test('PATCH node stores the new name and pig hours and returns the node', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: latestDoor };
  const res = await patchNode(dbDoor.deviceId, updateDoor);
  validate('api/node', res.body);
  assert.deepEqual(res, { status: 200, body: { ...apiDoor, ...updateDoor } });
  validate('db/node', nodes[dbDoor.deviceId]);
  assert.deepEqual(nodes[dbDoor.deviceId], { ...dbDoor, ...updateDoor });
  const update = nodeUpdate();
  assert.equal(update.TableName, 'pd_nodes');
  assert.equal(update.ConditionExpression, 'ownerSub = :sub');
});

// Writing only the sent fields keeps two overlapping PATCHes from undoing each other.
test('PATCH node writes only the fields sent', async (t) => {
  const cases = { 'name only': { name: 'Back door' }, 'pig hours only': { pigHours: { start: '01:00', end: '02:00' } } };
  for (const [name, body] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = { [dbDoor.deviceId]: dbDoor };
      latest = { [dbDoor.deviceId]: latestDoor };
      assert.equal((await patchNode(dbDoor.deviceId, body)).status, 200);
      assert.deepEqual(nodes[dbDoor.deviceId], { ...dbDoor, ...body });
      assert.deepEqual(Object.values(nodeUpdate().ExpressionAttributeNames), Object.keys(body));
    });
  }
});

test('PATCH node trims the name and pig hours', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: latestDoor };
  const res = await patchNode(dbDoor.deviceId, { name: '  Back door ', pigHours: { start: ' 22:30', end: '06:00 ' } });
  assert.equal(res.status, 200);
  assert.equal(nodes[dbDoor.deviceId].name, 'Back door');
  assert.deepEqual(nodes[dbDoor.deviceId].pigHours, { start: '22:30', end: '06:00' });
});

test('PATCH node saves nothing when its stored state breaks the contract', async () => {
  mock.method(console, 'error', () => {});
  nodes = { [dbDoor.deviceId]: dbDoor };
  latest = { [dbDoor.deviceId]: { ...latestTemp, deviceId: dbDoor.deviceId } };
  expectError(await patchNode(dbDoor.deviceId, updateDoor), 500, 'internal');
  assert.equal(nodeUpdate(), undefined);
});

test('PATCH node refuses pig hours on a temp node', async () => {
  nodes = { [dbTemp.deviceId]: nodeTemp };
  latest = { [dbTemp.deviceId]: latestTemp };
  expectError(await patchNode(dbTemp.deviceId, { pigHours: updateDoor.pigHours }), 400, 'invalid_body');
  assert.equal(nodeUpdate(), undefined);
});

const ownBoth = (doorMode = 'manual') => {
  nodes = { [dbDoor.deviceId]: dbDoor, [dbTemp.deviceId]: nodeTemp };
  latest = { [dbDoor.deviceId]: { ...latestDoor, mode: doorMode }, [dbTemp.deviceId]: latestTemp };
};

test('POST command rejects bad IDs and commands', async (t) => {
  const door = dbDoor.deviceId;
  const temp = dbTemp.deviceId;
  const cases = {
    'bad ID': ['pd-xyz', setMode, 'invalid_device_id'],
    'not JSON': [door, '{action:', 'invalid_body'],
    'no body': [door, undefined, 'invalid_body'],
    'array body': [door, [setMode], 'invalid_body'],
    'unknown action': [door, { action: 'reboot' }, 'invalid_command'],
    'setMode without mode': [door, { action: 'setMode' }, 'invalid_command'],
    'LED as a string': [door, { action: 'setLed', led: 'on' }, 'invalid_command'],
    'open limit under 5 s': [door, { action: 'setLimits', limits: { openMaxSec: 4 } }, 'invalid_command'],
    'temp limit over 20 C': [temp, { action: 'setLimits', limits: { tempMaxC: 21 } }, 'invalid_command'],
    'no limit given': [door, { action: 'setLimits', limits: {} }, 'invalid_command'],
    'temp limit on a door node': [door, { action: 'setLimits', limits: { tempMaxC: 3 } }, 'invalid_command'],
    'open limit on a temp node': [temp, { action: 'setLimits', limits: { openMaxSec: 45 } }, 'invalid_command'],
    'both limits': [door, { action: 'setLimits', limits: { openMaxSec: 45, tempMaxC: 3 } }, 'invalid_command'],
  };
  for (const [name, [deviceId, body, code]] of Object.entries(cases)) {
    await t.test(name, async () => {
      ownBoth();
      expectError(await sendCommand(deviceId, body), 400, code);
      assert.equal(published.length, 0);
    });
  }
});

test('POST command hides nodes the caller doesn\'t own', async (t) => {
  const cases = {
    'another account\'s node': { [dbDoor.deviceId]: { ...dbDoor, ownerSub: OTHER_SUB } },
    'unregistered node': {},
  };
  for (const [name, owned] of Object.entries(cases)) {
    await t.test(name, async () => {
      nodes = owned;
      latest = { [dbDoor.deviceId]: { ...latestDoor, mode: 'manual' } };
      expectError(await sendCommand(dbDoor.deviceId, setMode), 404, 'node_not_found');
      assert.equal(published.length, 0);
    });
  }
});

test('POST command publishes to the node\'s cmd topic and returns 202 with the cmdId', async (t) => {
  for (const [name, body] of Object.entries({ setMode, setLed, setLimits })) {
    await t.test(name, async () => {
      ownBoth();
      const res = await sendCommand(dbDoor.deviceId, body);
      validate('api/command', res.body);
      assert.equal(res.status, 202);
      assert.equal(published.length, 1);
      const [input] = published;
      assert.equal(input.topic, `pigdetector/${dbDoor.deviceId}/cmd`);
      assert.equal(input.qos, 1);
      assert.ok(!input.retain);
      const message = payloadOf(input);
      validate('mqtt/cmd', message);
      assert.deepEqual(message, { cmdId: res.body.cmdId, deviceId: dbDoor.deviceId, ...body });
    });
  }
});

test('POST command publishes only the command\'s own fields', async (t) => {
  const cases = {
    'stray keys': [{ ...setMode, led: true, note: 'x' }, { action: 'setMode', mode: setMode.mode }],
    'stray limit key': [{ action: 'setLimits', limits: { openMaxSec: 45, color: 'red' } }, setLimits],
  };
  for (const [name, [body, expected]] of Object.entries(cases)) {
    await t.test(name, async () => {
      ownBoth();
      const res = await sendCommand(dbDoor.deviceId, body);
      assert.deepEqual(payloadOf(published[0]), { cmdId: res.body.cmdId, deviceId: dbDoor.deviceId, ...expected });
    });
  }
});

test('POST command makes a new cmdId every time', async () => {
  ownBoth();
  const first = await sendCommand(dbDoor.deviceId, setMode);
  const second = await sendCommand(dbDoor.deviceId, setMode);
  assert.notEqual(first.body.cmdId, second.body.cmdId);
});

test('POST command refuses setLed while the node is in auto mode', async () => {
  ownBoth('auto');
  const res = await sendCommand(dbDoor.deviceId, setLed);
  expectError(res, 409, 'auto_mode');
  assert.deepEqual(res.body, autoMode);
  assert.equal(published.length, 0);
});

test('POST command answers 502 and logs when the publish fails', async () => {
  const log = mock.method(console, 'error', () => {});
  ownBoth();
  publishError = new Error('connect ETIMEDOUT');
  expectError(await sendCommand(dbDoor.deviceId, setMode), 502, 'publish_failed');
  assert.equal(log.mock.callCount(), 1);
});

const ask = (question, extra) => call('POST /assistant', { question }, extra);
// The data block is the JSON the model is shown; tests read it back from the Bedrock request.
const dataSent = () => JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(bedrockSent.at(-1).input.messages[0].content[0].text)[1]);
// Phoenix has no DST, so local time is UTC-7.
const phoenix = (day, hour, minute) => Date.UTC(2025, 10, day, hour + 7, minute);

test('POST /assistant shows the model only the caller\'s nodes and readings from the last hour since they registered', async () => {
  const stranger = 'pd-99999999';
  nodes = {
    [dbDoor.deviceId]: dbDoor,
    [dbTemp.deviceId]: { ...nodeTemp, createdAt: NOW - 1800000 },
    [stranger]: { ...nodeTemp, deviceId: stranger, ownerSub: OTHER_SUB },
  };
  latest = { [dbDoor.deviceId]: latestDoor, [dbTemp.deviceId]: latestTemp, [stranger]: { ...latestTemp, deviceId: stranger } };
  const row = (deviceId, minutesAgo, tempC) => ({ ...latestTemp, deviceId, ts: NOW - minutesAgo * 60000, tempC });
  history = [
    row(dbTemp.deviceId, 10, 4), row(dbTemp.deviceId, 5, 5), row(dbTemp.deviceId, 1, 6),
    row(dbTemp.deviceId, 120, 99),
    row(dbTemp.deviceId, 3, null),
    row(dbTemp.deviceId, 40, 77),
    row(stranger, 5, 55),
  ];
  const res = await ask('How warm is it?');
  assert.equal(res.status, 200);
  const { nodes: shown } = dataSent();
  assert.deepEqual(shown.map((n) => n.deviceId).sort(), [dbDoor.deviceId, dbTemp.deviceId].sort());
  const temp = shown.find((n) => n.deviceId === dbTemp.deviceId);
  assert.deepEqual({ count: temp.lastHour.count, minC: temp.lastHour.minC, maxC: temp.lastHour.maxC, meanC: temp.lastHour.meanC }, { count: 3, minC: 4, maxC: 6, meanC: 5 });
  assert.equal(bedrockSent[0].input.toolConfig, undefined);
});

test('POST /assistant answers with the model\'s text and only the caller\'s node ids it mentions', async () => {
  nodes = { [dbDoor.deviceId]: dbDoor, [dbTemp.deviceId]: nodeTemp };
  latest = { [dbDoor.deviceId]: latestDoor, [dbTemp.deviceId]: latestTemp };
  bedrockReply = async () => ({ output: { message: { content: [{ text: `${dbDoor.deviceId} is open. pd-99999999 is not yours.` }] } } });
  const res = await ask('What is open?');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { answer: `${dbDoor.deviceId} is open. pd-99999999 is not yours.`, devices: [dbDoor.deviceId], model: 'us.amazon.nova-2-lite-v1:0' });
});

test('POST /assistant rejects a missing, empty or over-long question without calling the model', async (t) => {
  const cases = { missing: {}, empty: { question: '   ' }, 'not a string': { question: 7 }, 'too long': { question: 'x'.repeat(501) } };
  for (const [name, body] of Object.entries(cases)) {
    await t.test(name, async () => {
      expectError(await call('POST /assistant', body), 400, 'invalid_body');
      assert.equal(bedrockSent.length, 0);
    });
  }
});

test('POST /assistant counts door openings in the right day-part window', async (t) => {
  const cases = {
    'overnight to morning': {
      now: phoenix(15, 8, 0),
      openings: [[14, 20, 0], [14, 23, 59], [15, 0, 0], [15, 3, 59], [15, 4, 0], [15, 5, 59], [15, 6, 0], [15, 7, 0]],
      expected: { midnight_snack: [2, 2], night: [4, 2], breakfast: [2, 0] },
      notCovered: ['snack', 'lunch', 'dinner'],
    },
    'daytime': {
      now: phoenix(15, 20, 0),
      openings: [[15, 8, 59], [15, 9, 0], [15, 10, 59], [15, 11, 0], [15, 13, 59], [15, 14, 0], [15, 16, 59], [15, 17, 0], [15, 19, 59]],
      expected: { night: [0, 0], breakfast: [1, 0], snack: [4, 0], lunch: [2, 0], dinner: [2, 0] },
      notCovered: ['midnight_snack'],
    },
  };
  for (const [name, { now, openings, expected, notCovered }] of Object.entries(cases)) {
    await t.test(name, async () => {
      mock.timers.setTime(now);
      nodes = { [dbDoor.deviceId]: dbDoor };
      latest = { [dbDoor.deviceId]: latestDoor };
      history = [...openings.map(([d, h, m]) => doorRow(phoenix(d, h, m), 0)), doorRow(now - 3600000, 5), doorRow(now - 60000, 0, 'closed')];
      await ask('When do the pigs visit?');
      const { windows, windowsNotCovered } = dataSent().nodes[0];
      assert.deepEqual(Object.fromEntries(Object.entries(windows).map(([k, v]) => [k, [v.openings, v.pig]])), expected);
      assert.deepEqual(windowsNotCovered, notCovered);
    });
  }
});
