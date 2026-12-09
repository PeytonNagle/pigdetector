const AUTH_URL = 'https://pigdetector-828411126105.auth.us-west-1.amazoncognito.com';
const CLIENT_ID = '53ag8m9ir3lggeb4qo0p53arbp';
// ?local=<name> on localhost talks to the local test server (cloud/lambda/pd_api/local) as user <name>,
// with no Cognito. It is ignored on any other host, so the deployed site can't be put in this mode.
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname) ? new URLSearchParams(location.search).get('local') : null;
const API_URL = LOCAL ? 'http://localhost:3000' : 'https://z8c550rufd.execute-api.us-west-1.amazonaws.com';
const REDIRECT_URI = `${location.origin}/`;
const LOGOUT_URI = `${location.origin}/index.html`;
const POLL_MS = 5000;
const CHART_WINDOW_MS = 15 * 60 * 1000;
const CHART = { w: 600, h: 160, pad: 4 };
const VISITS_SPAN_MS = 12 * 3600 * 1000; // the most GET /history?openings=true allows
// Each refresh reads every history row in 12 h, so it runs far less often than the 5 s poll.
const VISITS_REFRESH_MS = 60 * 1000;
const VISITS_LIMIT = 1000;
const PHOENIX_OFFSET_MS = -7 * 3600 * 1000; // Phoenix has no DST, as in pd_api inPigHours
// No gaps or overlaps, so every timestamp lands in exactly one window.
const WINDOWS = [
  { name: 'midnight_snack', label: 'Midnight snack', ranges: [['00:00', '04:00']] },
  { name: 'night', label: 'Night', ranges: [['04:00', '06:00'], ['20:00', '24:00']] },
  { name: 'breakfast', label: 'Breakfast', ranges: [['06:00', '09:00']] },
  { name: 'snack', label: 'Snack', ranges: [['09:00', '11:00'], ['14:00', '17:00']] },
  { name: 'lunch', label: 'Lunch', ranges: [['11:00', '14:00']] },
  { name: 'dinner', label: 'Dinner', ranges: [['17:00', '20:00']] },
];

const REGISTER_ERRORS = {
  invalid_device_id: 'Device ID must be pd- plus 8 hex digits.',
  invalid_body: 'Name must be 1 to 40 characters.',
  already_registered: 'That node is already registered to an account.',
  node_not_seen: "The cloud hasn't heard from that node yet. Power it on near the gateway and try again.",
};

const $ = (id) => document.getElementById(id);
let nodes = [];
let histories = {};
const visits = {};
const visitsTriedAt = {}; // failed reads wait too, so a throttled API isn't hit every poll
const visitsFailed = new Set(); // kept until a read works, since retries are a minute apart
let pollTimer = null;
let available = [];
const removed = new Map(); // deviceId -> until when GET /nodes may still list it

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// PKCE stands in for a client secret, which a public browser client can't keep; state blocks forged callbacks.
async function login() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  sessionStorage.setItem('pkce', JSON.stringify({ verifier, state }));
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid email',
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
  });
  location.assign(`${AUTH_URL}/oauth2/authorize?${params}`);
}

function logout() {
  if (LOCAL) return signOutLocally('Logged out. Reload to sign in again.');
  sessionStorage.clear();
  const params = new URLSearchParams({ client_id: CLIENT_ID, logout_uri: LOGOUT_URI });
  location.assign(`${AUTH_URL}/logout?${params}`);
}

// Cognito sends the user back with ?code=&state= (or ?error=); trade the code for tokens once.
async function finishLogin() {
  const query = new URLSearchParams(location.search);
  if (!query.has('code') && !query.has('error')) return;
  history.replaceState(null, '', location.pathname);
  if (query.has('error')) throw new Error(`Login failed: ${query.get('error_description') || query.get('error')}`);

  const pkce = JSON.parse(sessionStorage.getItem('pkce') || 'null');
  sessionStorage.removeItem('pkce');
  if (!pkce || pkce.state !== query.get('state')) throw new Error('Login failed: state mismatch. Try again.');

  const res = await fetch(`${AUTH_URL}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: query.get('code'),
      redirect_uri: REDIRECT_URI,
      code_verifier: pkce.verifier,
    }),
  });
  if (!res.ok) throw new Error(`Login failed: token exchange returned ${res.status}`);
  sessionStorage.setItem('idToken', (await res.json()).id_token);
}

class SignedOut extends Error {}

// API Gateway answers 401 itself for a missing or expired token, so a 401 always means log in again.
async function api(method, path, body) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${sessionStorage.getItem('idToken')}`,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401) throw new SignedOut();
  if (res.status === 204) return null;
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error?.message ?? `HTTP ${res.status}`), { code: data.error?.code });
  return data;
}

function show(signedIn, message = '') {
  $('login').hidden = signedIn;
  $('logout').hidden = !signedIn;
  $('dashboard').hidden = !signedIn;
  $('status').textContent = message;
}

function signOutLocally(message) {
  clearTimeout(pollTimer);
  sessionStorage.removeItem('idToken');
  show(false, message);
}

const fmt = (v) => (v === null || v === undefined ? '—' : String(v));

function nodeRows(node) {
  const s = node.latest ?? {};
  const rows = [
    ['Device ID', node.deviceId],
    ['Type', node.type],
    ['Online', node.online ? 'yes' : 'no'],
    ['Last report', s.ts ? new Date(s.ts).toLocaleString() : null],
    ['Mode', s.mode],
    ['LED', s.led === undefined || s.led === null ? null : s.led ? 'on' : 'off'],
  ];
  if (node.type === 'door') rows.push(['Door', s.door], ['Open for (s)', s.openSec], ['Open limit (s)', s.limits?.openMaxSec]);
  if (node.type === 'temp') rows.push(['Temperature (°C)', s.tempC], ['Temp limit (°C)', s.limits?.tempMaxC]);
  return rows;
}

function render() {
  const list = $('nodes');
  list.replaceChildren();
  if (nodes.length === 0) {
    list.append(Object.assign(document.createElement('p'), { className: 'muted', textContent: 'No nodes yet. Register one above.' }));
    return;
  }
  for (const node of nodes) {
    const card = document.createElement('article');
    card.className = 'card';
    const dl = document.createElement('dl');
    for (const [label, value] of nodeRows(node)) {
      dl.append(Object.assign(document.createElement('dt'), { textContent: label }));
      dl.append(Object.assign(document.createElement('dd'), { textContent: fmt(value) }));
    }
    const head = Object.assign(document.createElement('div'), { className: 'card-head' });
    const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'danger', textContent: 'Remove' });
    remove.setAttribute('aria-label', `Remove ${node.name} from my dashboard`);
    remove.addEventListener('click', () => removeNode(node));
    head.append(Object.assign(document.createElement('h2'), { textContent: node.name }), remove);
    card.append(head, dl, chart(node));
    if (node.type === 'door') card.append(visitsTable(node));
    list.append(card);
  }
}

const svg = (tag, attrs) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

// Plots the last 15 minutes: temperature for temp nodes, seconds open for door nodes, with the limit dashed.
function chart(node) {
  const wrap = Object.assign(document.createElement('figure'), { className: 'chart' });
  const [field, limitKey, unit] = node.type === 'temp' ? ['tempC', 'tempMaxC', '°C'] : ['openSec', 'openMaxSec', 's open'];
  const points = (histories[node.deviceId] ?? []).filter((h) => typeof h[field] === 'number').reverse();
  const caption = document.createElement('figcaption');
  caption.className = 'muted';
  if (points.length < 2) {
    caption.textContent = histories[node.deviceId] ? 'Not enough readings in the last 15 minutes to chart.' : 'Loading history…';
    wrap.append(caption);
    return wrap;
  }
  const limit = node.latest?.limits?.[limitKey];
  const values = points.map((p) => p[field]).concat(typeof limit === 'number' ? [limit] : []);
  const lo = Math.min(...values) - 0.5;
  const hi = Math.max(...values) + 0.5;
  const t0 = points[0].ts;
  const t1 = points[points.length - 1].ts;
  const x = (ts) => CHART.pad + ((ts - t0) / (t1 - t0 || 1)) * (CHART.w - 2 * CHART.pad);
  const y = (v) => CHART.pad + ((hi - v) / (hi - lo)) * (CHART.h - 2 * CHART.pad);
  const plot = svg('svg', { viewBox: `0 0 ${CHART.w} ${CHART.h}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${node.name} ${field} over time` });
  if (typeof limit === 'number') {
    plot.append(svg('line', { x1: 0, x2: CHART.w, y1: y(limit), y2: y(limit), class: 'limit' }));
  }
  plot.append(svg('polyline', { points: points.map((p) => `${x(p.ts)},${y(p[field])}`).join(' '), class: 'series' }));
  const latest = points[points.length - 1][field];
  const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  caption.textContent = `${time(t0)} – ${time(t1)} · ${points.length} readings · now ${latest} ${unit}`
    + (typeof limit === 'number' ? ` · limit ${limit} ${unit} (dashed)` : '');
  wrap.append(plot, caption);
  return wrap;
}

function phoenixWindow(ts) {
  const d = new Date(ts + PHOENIX_OFFSET_MS);
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return WINDOWS.find((w) => w.ranges.some(([start, end]) => hhmm >= start && hhmm < end));
}

// A window the span never touches gets null, so it reads "no data" rather than 0.
function countByWindow(items, from, to) {
  const counts = Object.fromEntries(WINDOWS.map((w) => [w.name, null]));
  const mark = (ts) => (counts[phoenixWindow(ts).name] ??= { openings: 0, pig: 0 });
  for (let ts = from; ts < to; ts += 60000) mark(ts);
  if (to > from) mark(to - 1); // minute steps can skip a window the span only enters in its last seconds
  for (const item of items) {
    const count = mark(item.ts);
    count.openings += 1;
    if (item.pig) count.pig += 1;
  }
  return counts;
}

function visitsTable(node) {
  const box = Object.assign(document.createElement('section'), { className: 'visits' });
  box.append(Object.assign(document.createElement('h3'), { textContent: 'Pig visits by time of day' }));
  const data = visits[node.deviceId];
  if (!data) {
    const text = visitsFailed.has(node.deviceId) ? "Couldn't load pig visits. Retrying every minute." : 'Loading pig visits…';
    box.append(Object.assign(document.createElement('p'), { className: 'muted', textContent: text }));
    return box;
  }
  const truncated = data.items.length >= VISITS_LIMIT;
  // The API returns nothing from before registration, and only the newest openings past the limit.
  const from = Math.max(data.from, node.createdAt ?? 0, truncated ? data.items.at(-1).ts : 0);
  const counts = countByWindow(data.items, from, data.to);
  const max = Math.max(0, ...Object.values(counts).map((c) => c?.openings ?? 0));
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const title of ['Window', 'Local time', 'Openings', 'Pig visits', '']) {
    head.append(Object.assign(document.createElement('th'), { textContent: title, scope: 'col' }));
  }
  const body = table.createTBody();
  for (const w of WINDOWS) {
    const count = counts[w.name];
    const row = body.insertRow();
    row.insertCell().textContent = w.label;
    row.insertCell().textContent = w.ranges.map(([start, end]) => `${start}–${end}`).join(', ');
    if (!count) {
      Object.assign(row.insertCell(), { colSpan: 3, className: 'muted', textContent: 'no data' });
      continue;
    }
    row.insertCell().textContent = count.openings;
    row.insertCell().textContent = count.pig;
    const bar = Object.assign(document.createElement('div'), { className: 'visit-bar' });
    bar.style.width = `${max ? (count.openings / max) * 100 : 0}%`;
    const pig = Object.assign(document.createElement('div'), { className: 'pig' });
    pig.style.width = `${count.openings ? (count.pig / count.openings) * 100 : 0}%`;
    bar.append(pig);
    const cell = row.insertCell();
    cell.className = 'bar-cell';
    cell.setAttribute('aria-hidden', 'true');
    cell.append(bar);
  }
  const time = (ts) => new Date(ts).toLocaleTimeString([], { timeZone: 'America/Phoenix', hour: 'numeric', minute: '2-digit' });
  const note = Object.assign(document.createElement('p'), { className: 'muted' });
  note.textContent = `Last 12 hours (${time(data.from)} – ${time(data.to)}), Phoenix time. Dark bar: pig visits; light: other openings.`
    + (truncated ? ` Only the newest ${VISITS_LIMIT} openings are counted.` : '');
  box.append(table, note);
  return box;
}

// A failed history read leaves that node's last chart in place; the status line reports it.
async function loadHistories() {
  const from = Date.now() - CHART_WINDOW_MS;
  // removeNode can replace nodes while these are in flight, which would shift the indexes.
  const list = nodes;
  const results = await Promise.allSettled(
    list.map((n) => api('GET', `/nodes/${n.deviceId}/history?from=${from}&limit=500`)),
  );
  const failed = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') histories[list[i].deviceId] = r.value.items;
    else if (r.reason instanceof SignedOut) throw r.reason;
    else failed.push(list[i].name);
  });
  return failed;
}

// Like loadHistories: a failed read keeps that node's last table, and the status line names the node.
// Not awaited by poll, so a slow 12 h read doesn't hold back the live cards.
async function loadVisits() {
  const to = Date.now();
  const from = to - VISITS_SPAN_MS;
  const list = nodes.filter((n) => n.type === 'door' && (visitsTriedAt[n.deviceId] ?? 0) <= to - VISITS_REFRESH_MS);
  for (const n of list) visitsTriedAt[n.deviceId] = to;
  const results = await Promise.allSettled(
    list.map((n) => api('GET', `/nodes/${n.deviceId}/history?openings=true&from=${from}&to=${to}&limit=${VISITS_LIMIT}`)),
  );
  results.forEach((r, i) => {
    const id = list[i].deviceId;
    if (r.reason instanceof SignedOut) throw r.reason;
    if (!nodes.some((n) => n.deviceId === id)) return; // removed while the read was in flight
    if (r.status === 'rejected') {
      visitsFailed.add(id);
    } else if (!(visits[id]?.to > to)) { // a stalled older read mustn't replace a newer one
      visits[id] = { from, to, items: r.value.items };
      visitsFailed.delete(id);
    }
  });
  if (list.length) render();
}

async function poll() {
  try {
    // A GET right after a delete can still list the node, so hide it for a while.
    for (const [id, until] of removed) if (until < Date.now()) removed.delete(id);
    nodes = (await api('GET', '/nodes')).nodes.filter((n) => !removed.has(n.deviceId));
    loadVisits().catch((err) => {
      if (err instanceof SignedOut) signOutLocally('Your session expired. Log in again.');
      else $('status').textContent = `Couldn't show pig visits: ${err.message}`;
    });
    const failed = await loadHistories();
    if (!sessionStorage.getItem('idToken')) return; // the visits read signed out meanwhile
    render();
    const noVisits = nodes.filter((n) => visitsFailed.has(n.deviceId)).map((n) => n.name);
    $('status').textContent = `Updated ${new Date().toLocaleTimeString()}`
      + (failed.length ? ` · couldn't load history for ${failed.join(', ')}` : '')
      + (noVisits.length ? ` · couldn't load pig visits for ${noVisits.join(', ')}` : '');
  } catch (err) {
    if (err instanceof SignedOut) return signOutLocally('Your session expired. Log in again.');
    $('status').textContent = `Couldn't load nodes: ${err.message}`;
  }
  pollTimer = setTimeout(poll, POLL_MS);
}

// Unclaims a node: it leaves this dashboard and is listed as available again, for any account.
async function removeNode(node) {
  const ok = confirm(`Remove ${node.name} (${node.deviceId}) from your dashboard?\n\nIts readings stay in the cloud, and any account can add this device afterwards.`);
  if (!ok) return;
  $('registerStatus').textContent = `Removing ${node.deviceId}…`;
  try {
    await api('DELETE', `/nodes/${node.deviceId}`);
  } catch (err) {
    if (err instanceof SignedOut) return signOutLocally('Your session expired. Log in again.');
    if (err.code !== 'node_not_found') { // not found means it's already gone, which is what the user wanted
      $('registerStatus').textContent = `Couldn't remove ${node.deviceId}: ${err.message}`;
      return;
    }
  }
  removed.set(node.deviceId, Date.now() + 30000);
  nodes = nodes.filter((n) => n.deviceId !== node.deviceId);
  delete histories[node.deviceId];
  delete visits[node.deviceId];
  delete visitsTriedAt[node.deviceId];
  visitsFailed.delete(node.deviceId);
  render();
  $('registerStatus').textContent = `Removed ${node.deviceId}. It's available to add again.`;
  if (!$('available').hidden) refreshAvailable();
}

async function register(event) {
  event.preventDefault();
  const name = $('name').value.trim();
  $('registerStatus').textContent = 'Registering…';
  try {
    const node = await api('POST', '/nodes', { deviceId: $('deviceId').value, ...(name && { name }) });
    // A GET right after a register can miss the new node, so add the 201 body directly.
    nodes = [...nodes.filter((n) => n.deviceId !== node.deviceId), node];
    removed.delete(node.deviceId);
    render();
    $('register').reset();
    $('registerStatus').textContent = `Registered ${node.deviceId}.`;
  } catch (err) {
    if (err instanceof SignedOut) return signOutLocally('Your session expired. Log in again.');
    $('registerStatus').textContent = REGISTER_ERRORS[err.code] ?? `Couldn't register: ${err.message}`;
  }
}

// Devices the cloud has heard from that no account has claimed yet: GET /nodes/available returns
// { devices: [{ deviceId, type, lastSeen, online }] }. Ones already on this dashboard are hidden.
async function loadAvailable() {
  const { devices } = await api('GET', '/nodes/available');
  const mine = new Set(nodes.map((n) => n.deviceId));
  return devices.filter((d) => !mine.has(d.deviceId));
}

function updateAddButton() {
  const count = $('availableList').querySelectorAll('input:checked').length;
  $('addSelected').disabled = count === 0;
}

function renderAvailable() {
  const list = $('availableList');
  list.replaceChildren();
  $('addSelected').hidden = available.length === 0;
  for (const device of available) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: device.deviceId });
    box.addEventListener('change', updateAddButton);
    label.append(
      box,
      Object.assign(document.createElement('code'), { textContent: device.deviceId }),
      Object.assign(document.createElement('span'), { className: 'muted', textContent: `${device.type} · ${device.online ? 'online' : 'offline'}` }),
    );
    li.append(label);
    list.append(li);
  }
  updateAddButton();
}

async function showAvailable() {
  const panel = $('available');
  const opening = panel.hidden;
  panel.hidden = !opening;
  $('showAvailable').setAttribute('aria-expanded', String(opening));
  if (opening) await refreshAvailable();
}

async function refreshAvailable() {
  $('availableStatus').textContent = 'Loading…';
  try {
    available = await loadAvailable();
    $('availableStatus').textContent = available.length ? '' : 'No available devices right now. Power on a node near the gateway and try again.';
    renderAvailable();
  } catch (err) {
    if (err instanceof SignedOut) return signOutLocally('Your session expired. Log in again.');
    $('availableStatus').textContent = `Couldn't load devices: ${err.message}`;
  }
}

async function addSelected() {
  const ids = [...$('availableList').querySelectorAll('input:checked')].map((b) => b.value);
  if (!ids.length) return;
  $('addSelected').disabled = true;
  $('availableStatus').textContent = `Adding ${ids.length} device${ids.length > 1 ? 's' : ''}…`;
  const results = await Promise.allSettled(ids.map((id) => api('POST', '/nodes', { deviceId: id })));
  const failed = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      nodes = [...nodes.filter((n) => n.deviceId !== r.value.deviceId), r.value];
      removed.delete(r.value.deviceId);
      available = available.filter((d) => d.deviceId !== ids[i]);
    } else if (r.reason instanceof SignedOut) {
      signOutLocally('Your session expired. Log in again.');
    } else {
      failed.push(`${ids[i]} (${REGISTER_ERRORS[r.reason.code] ?? r.reason.message})`);
    }
  });
  if (!$('dashboard').hidden) {
    render();
    renderAvailable();
    const added = ids.length - failed.length;
    $('availableStatus').textContent = (added ? `Added ${added} to your dashboard. ` : '')
      + (failed.length ? `Couldn't add: ${failed.join('; ')}` : '')
      + (!available.length && !failed.length ? 'No more available devices.' : '');
  }
}

$('showAvailable').addEventListener('click', showAvailable);
$('addSelected').addEventListener('click', addSelected);
$('login').addEventListener('click', () => login().catch((err) => show(false, `Couldn't start login: ${err.message}`)));
$('logout').addEventListener('click', logout);
$('register').addEventListener('submit', register);

if (LOCAL) {
  sessionStorage.setItem('idToken', `local-${LOCAL}`);
  $('localBanner').textContent = `Local test mode: signed in as "${LOCAL}". The data is fake and resets when the local server restarts.`;
  $('localBanner').hidden = false;
} else if (sessionStorage.getItem('idToken')?.startsWith('local-')) {
  sessionStorage.removeItem('idToken');
}
try {
  await finishLogin();
} catch (err) {
  sessionStorage.removeItem('idToken');
  show(false, err.message);
}
if (sessionStorage.getItem('idToken')) {
  show(true, 'Loading…');
  poll();
} else if (!$('status').textContent) {
  show(false, 'Log in to see your nodes.');
}
