// Wires the Log in / Log out buttons in the shared header. Every page with the header loads this.
import { isSignedIn, login, logout } from './auth.js';

const $ = (id) => document.getElementById(id);

// Shows Log out when a session token exists, Log in otherwise. The dashboard calls this when a session expires.
export function syncNav() {
  const signedIn = isSignedIn();
  if ($('login')) $('login').hidden = signedIn;
  if ($('logout')) $('logout').hidden = !signedIn;
}

$('login')?.addEventListener('click', () => login().catch((err) => {
  const msg = `Couldn't start login: ${err.message}`;
  if ($('status')) $('status').textContent = msg;
  else alert(msg);
}));
$('logout')?.addEventListener('click', logout);
syncNav();
