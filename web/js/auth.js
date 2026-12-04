// Sign-in helpers shared by every page: Cognito hosted login (OAuth code + PKCE) and the session token.
// The ID token lives in sessionStorage, so it is gone when the tab closes.
export const AUTH_URL = 'https://pigdetector-828411126105.auth.us-west-1.amazoncognito.com';
export const CLIENT_ID = '53ag8m9ir3lggeb4qo0p53arbp';

// ?local=<name> on localhost talks to the local test server (cloud/lambda/pd_api/local) as user <name>,
// with no Cognito. It is ignored on any other host, so the deployed site can't be put in this mode.
// The name is remembered for the tab so it survives moving between pages.
const onLocalhost = ['localhost', '127.0.0.1'].includes(location.hostname);
try {
  const asked = new URLSearchParams(location.search).get('local');
  if (onLocalhost && asked) sessionStorage.setItem('localUser', asked);
  if (!onLocalhost) sessionStorage.removeItem('localUser');
} catch { /* storage blocked: local mode just won't stick */ }
export const LOCAL = onLocalhost ? sessionStorage.getItem('localUser') : null;

export const API_URL = LOCAL ? 'http://localhost:3000' : 'https://z8c550rufd.execute-api.us-west-1.amazonaws.com';
// Cognito sends the user to callback.html with ?code=; both URLs are allowed in cloud/template.yaml.
const REDIRECT_URI = `${location.origin}/callback.html`;
const LOGOUT_URI = `${location.origin}/index.html`;

if (LOCAL) sessionStorage.setItem('idToken', `local-${LOCAL}`);
else if (sessionStorage.getItem('idToken')?.startsWith('local-')) sessionStorage.removeItem('idToken');

export const isSignedIn = () => Boolean(sessionStorage.getItem('idToken'));

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Starts the hosted login. The random verifier stays in this tab; only its SHA-256 hash goes to Cognito.
export async function login() {
  if (LOCAL) return location.assign('dashboard.html');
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

export function logout() {
  if (LOCAL) {
    sessionStorage.clear();
    return location.assign('index.html');
  }
  sessionStorage.clear();
  const params = new URLSearchParams({ client_id: CLIENT_ID, logout_uri: LOGOUT_URI });
  location.assign(`${AUTH_URL}/logout?${params}`);
}

// Runs on callback.html. Cognito sends the user back with ?code=&state= (or ?error=);
// trade the code for tokens once. Resolves true when signed in, false if this isn't a login redirect.
export async function finishLogin() {
  const query = new URLSearchParams(location.search);
  if (!query.has('code') && !query.has('error')) return false;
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
  return true;
}
