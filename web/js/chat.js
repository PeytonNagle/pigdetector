// The "Ask AI" chat on the dashboard. It sends each question to POST /assistant, which answers from the
// signed-in user's own nodes and is read-only. app.js passes in the API call so this file never touches tokens.
const MAX_CHARS = 500; // the API's limit
const KEEP = 30; // messages remembered for this tab
const STORE = 'chatLog';
const SUGGESTIONS = [
  'Are all my nodes online?',
  "What has the temperature been in the last hour?",
  'How many pig visits were there at breakfast?',
  'When was the door last opened?',
];
// By the API's error code; anything else falls back to the message the server sent.
const ERRORS = {
  assistant_unavailable: "The assistant couldn't answer just now. Try again in a moment.",
  invalid_body: `Questions can be 1 to ${MAX_CHARS} characters.`,
};

const $ = (id) => document.getElementById(id);

function load() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE) ?? '[]');
    return Array.isArray(saved) ? saved.filter((m) => m && typeof m.text === 'string' && ['user', 'assistant', 'error'].includes(m.role)) : [];
  } catch {
    return []; // storage blocked or corrupt: start empty
  }
}

function save(messages) {
  try {
    sessionStorage.setItem(STORE, JSON.stringify(messages.slice(-KEEP)));
  } catch { /* the chat still works, it just won't survive a page change */ }
}

// ask(question) resolves { answer }. isSignedOut(err) says the token expired; onSignedOut() sends the user back to log in.
// Returns { clear }, which app.js calls on sign-out so the next user of this tab can't read the log.
export function initChat({ ask, isSignedOut, onSignedOut }) {
  const toggle = $('chatToggle');
  const panel = $('chatPanel');
  const log = $('chatLog');
  const form = $('chatForm');
  const input = $('chatInput');
  const send = $('chatSend');
  const count = $('chatCount');
  const suggestions = $('chatSuggestions');
  let messages = load();
  let waiting = false;
  let generation = 0; // bumped by clear() so a reply that arrives afterwards is dropped

  function addBubble(role, text) {
    const bubble = Object.assign(document.createElement('div'), { className: `msg ${role}`, textContent: text });
    if (role !== 'user') bubble.setAttribute('role', role === 'error' ? 'alert' : 'article');
    log.append(bubble);
    return bubble;
  }

  function render() {
    log.replaceChildren();
    for (const m of messages) addBubble(m.role, m.text);
    suggestions.hidden = messages.length > 0;
    log.scrollTop = log.scrollHeight;
  }

  function clear() {
    generation += 1;
    waiting = false;
    messages = [];
    save(messages);
    render();
    updateCount();
  }

  function updateCount() {
    count.textContent = `${input.value.length}/${MAX_CHARS}`;
    send.disabled = waiting || input.value.trim() === '';
  }

  function setOpen(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) {
      input.focus();
      log.scrollTop = log.scrollHeight;
    }
  }

  async function submit(text) {
    const question = text.trim();
    if (!question || waiting) return;
    if (question.length > MAX_CHARS) {
      messages.push({ role: 'error', text: ERRORS.invalid_body });
      return render();
    }
    waiting = true;
    const gen = generation;
    messages.push({ role: 'user', text: question });
    input.value = '';
    suggestions.hidden = true;
    updateCount();
    render();
    const pending = addBubble('assistant pending', 'Thinking…');
    pending.setAttribute('aria-busy', 'true');
    log.scrollTop = log.scrollHeight;
    try {
      const { answer } = await ask(question);
      if (gen !== generation) return;
      messages.push({ role: 'assistant', text: answer });
    } catch (err) {
      if (gen !== generation) return;
      if (isSignedOut(err)) return onSignedOut();
      messages.push({ role: 'error', text: ERRORS[err.code] ?? `The assistant couldn't answer: ${err.message}` });
      if (!input.value) input.value = question; // so a failed question can be sent again with one click
    } finally {
      if (gen === generation) waiting = false;
    }
    save(messages);
    render();
    updateCount();
  }

  toggle.addEventListener('click', () => setOpen(panel.hidden));
  $('chatClose').addEventListener('click', () => {
    setOpen(false);
    toggle.focus();
  });
  $('chatClear').addEventListener('click', () => {
    if (waiting) return;
    clear();
    input.focus();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setOpen(false);
      toggle.focus();
    }
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit(input.value);
  });
  input.addEventListener('input', updateCount);
  input.addEventListener('keydown', (event) => {
    // Enter sends, Shift+Enter makes a new line. Ignore Enter while an input method is composing text.
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit(input.value);
    }
  });
  for (const text of SUGGESTIONS) {
    const chip = Object.assign(document.createElement('button'), { type: 'button', className: 'chip', textContent: text });
    chip.addEventListener('click', () => submit(text));
    suggestions.append(chip);
  }

  input.maxLength = MAX_CHARS;
  render();
  updateCount();
  return { clear };
}
