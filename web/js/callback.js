// callback.html: Cognito redirects here after login. Swap the code for tokens, then open the dashboard.
import { finishLogin, isSignedIn, login } from './auth.js';

const message = document.getElementById('message');
const retry = document.getElementById('retry');

try {
  const exchanged = await finishLogin();
  // Opened directly (no ?code=): go where the session already lets us, or home.
  location.replace(exchanged || isSignedIn() ? 'dashboard.html' : 'index.html');
} catch (err) {
  document.getElementById('title').textContent = "Couldn't sign you in";
  message.textContent = err.message;
  retry.hidden = false;
  retry.addEventListener('click', () => login().catch((e) => { message.textContent = e.message; }));
}
