const elements = Object.fromEntries([
  'sidebar', 'new-thread', 'thread-list', 'menu', 'thread-title', 'model', 'conversation',
  'welcome', 'messages', 'feedback', 'status', 'retry', 'composer', 'prompt', 'send',
].map((id) => [id, document.getElementById(id)]));

const summaries = new Map();
const threads = new Map();
const drafts = new Map();
const jobs = new Map();
const errors = new Map();
const waiting = new Set();
let active = null;
let visit = 0;
let loaded = false;
let historyError = '';
let creating = false;

async function request(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const response = await fetch(path, options);
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || `Request failed (HTTP ${response.status}).`);
  }
  return response;
}

function remember(thread) {
  threads.set(thread.id, thread);
  summaries.set(thread.id, thread);
}

function renderHistory() {
  const links = [...summaries.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  elements['thread-list'].replaceChildren();
  for (const thread of links) {
    const link = document.createElement('a');
    link.className = 'thread-link';
    link.href = '#' + thread.id;
    link.textContent = thread.title;
    link.title = thread.title;
    if (thread.id === active) link.setAttribute('aria-current', 'page');
    elements['thread-list'].append(link);
  }
  if (links.length === 0 || historyError) {
    const message = document.createElement('p');
    message.textContent = historyError || (loaded ? 'No threads yet' : 'Loading threads…');
    elements['thread-list'].append(message);
  }
}

function renderBody(element, text, assistant) {
  if (!assistant) {
    const paragraph = document.createElement('p');
    paragraph.textContent = text;
    element.append(paragraph);
    return;
  }
  const sections = text.split(/^\x60{3}[^\n]*\n?/m);
  for (const [index, section] of sections.entries()) {
    if (!section.trim()) continue;
    if (index % 2) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = section.replace(/\n$/, '');
      pre.append(code);
      element.append(pre);
      continue;
    }
    for (const block of section.trim().split(/\n[ \t]*\n/)) {
      const paragraph = document.createElement('p');
      for (const [part, value] of block.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/).entries()) {
        if (part % 2 === 0) paragraph.append(value);
        else {
          const bold = value.startsWith('**');
          const inline = document.createElement(bold ? 'strong' : 'code');
          inline.textContent = bold ? value.slice(2, -2) : value.slice(1, -1);
          paragraph.append(inline);
        }
      }
      element.append(paragraph);
    }
  }
}

function addMessage(role, text, streaming = false) {
  const article = document.createElement('article');
  article.className = 'message ' + role;
  const name = document.createElement('h2');
  name.textContent = role === 'user' ? 'You' : 'Hestia';
  const body = document.createElement('div');
  body.className = 'message-content';
  if (streaming) {
    const paragraph = document.createElement('p');
    paragraph.id = 'stream-text';
    paragraph.classList.toggle('thinking', !text);
    paragraph.textContent = text || 'Thinking…';
    body.append(paragraph);
  } else renderBody(body, text, role === 'assistant');
  article.append(name, body);
  elements.messages.append(article);
}

function atBottom() {
  const pane = elements.conversation;
  return pane.scrollHeight - pane.clientHeight - pane.scrollTop < 80;
}

function scrollToBottom() {
  elements.conversation.scrollTop = elements.conversation.scrollHeight;
}

function renderConversation(forceScroll = false) {
  const scroll = forceScroll || atBottom();
  const thread = threads.get(active);
  const job = jobs.get(active);
  const isWaiting = waiting.has(active);
  elements['thread-title'].textContent = thread?.title ?? summaries.get(active)?.title ?? (active ? 'Thread' : 'New thread');
  elements.messages.replaceChildren();
  elements.welcome.hidden = Boolean(active);
  elements.messages.hidden = !active;
  for (const message of thread?.messages ?? []) addMessage(message.role, message.content);
  if (job?.started || isWaiting) addMessage('assistant', job?.text ?? '', true);
  renderComposer();
  if (scroll) scrollToBottom();
}

function renderComposer() {
  const thread = threads.get(active);
  const busy = jobs.has(active) || waiting.has(active) || (!active && creating);
  const pending = thread?.messages.at(-1)?.role === 'user';
  const error = errors.get(active);
  elements.prompt.disabled = busy || pending || Boolean(active && !thread);
  elements.send.disabled = elements.prompt.disabled || !elements.prompt.value.trim();
  elements.retry.hidden = busy || !pending;
  elements.status.textContent = error || (!busy && pending ? 'A saved message is waiting for a reply.' : '');
  elements.feedback.hidden = !elements.status.textContent && elements.retry.hidden;
}

async function loadThread(id, currentVisit = visit) {
  try {
    const { thread, replying } = await (await request('/api/threads/' + encodeURIComponent(id))).json();
    if (jobs.has(id) || currentVisit !== visit) return;
    remember(thread);
    if (replying) {
      waiting.add(id);
      setTimeout(() => {
        if (active === id && currentVisit === visit && !jobs.has(id)) void loadThread(id, currentVisit);
      }, 1200);
    } else waiting.delete(id);
  } catch (error) {
    if (currentVisit !== visit) return;
    waiting.delete(id);
    errors.set(id, error.message);
  }
  if (active === id) {
    renderHistory();
    renderConversation();
  }
}

function closeMenu() {
  elements.sidebar.classList.remove('open');
  elements.menu.setAttribute('aria-expanded', 'false');
}

function navigate() {
  active = location.hash.slice(1) || null;
  visit += 1;
  elements.prompt.value = drafts.get(active) ?? '';
  closeMenu();
  renderHistory();
  renderConversation(true);
  if (active && !jobs.has(active)) void loadThread(active);
}

async function readReply(response, consume) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line) consume(JSON.parse(line));
      }
    }
  } finally {
    await reader.cancel();
  }
}

async function reply(id, messageId, content) {
  if (jobs.has(id)) return;
  const job = { started: false, text: '' };
  let completed = false;
  jobs.set(id, job);
  errors.delete(id);
  if (active === id) renderComposer();
  try {
    const response = await request('/api/threads/' + id + '/reply', { messageId, content });
    if (response.headers.get('content-type')?.includes('application/json')) {
      remember((await response.json()).thread);
      completed = true;
    } else {
      await readReply(response, (event) => {
        if (event.type === 'start') {
          job.started = true;
          remember(event.thread);
          if (drafts.get(id)?.trim() === content) drafts.delete(id);
          if (active === id) {
            elements.prompt.value = drafts.get(id) ?? '';
            renderConversation(true);
          }
          renderHistory();
        }
        if (event.type === 'delta') {
          job.text += event.text;
          const paragraph = document.getElementById('stream-text');
          if (active === id && paragraph) {
            const scroll = atBottom();
            if (paragraph.classList.contains('thinking')) {
              paragraph.classList.remove('thinking');
              paragraph.textContent = event.text;
            } else paragraph.firstChild.appendData(event.text);
            if (scroll) scrollToBottom();
          }
        }
        if (event.type === 'done') {
          remember(event.thread);
          completed = true;
        }
        if (event.type === 'error') throw new Error(event.message);
      });
    }
    if (!completed) throw new Error('The reply stream was interrupted.');
  } catch (error) {
    errors.set(id, error.message);
  } finally {
    jobs.delete(id);
    renderHistory();
    if (active === id) {
      renderConversation();
      if (!completed) await loadThread(id);
      if (active === id && completed) elements.prompt.focus();
    }
  }
}

elements.composer.addEventListener('submit', async (event) => {
  event.preventDefault();
  const content = elements.prompt.value.trim();
  if (!content || elements.send.disabled) return;
  let id = active;
  if (!id) {
    const currentVisit = visit;
    creating = true;
    errors.delete(null);
    renderComposer();
    try {
      const thread = await (await request('/api/threads', {})).json();
      remember(thread);
      id = thread.id;
      drafts.set(id, content);
      drafts.delete(null);
      if (!active && visit === currentVisit) {
        history.replaceState(null, '', '#' + id);
        navigate();
      }
      renderHistory();
    } catch (error) {
      errors.set(null, error.message);
    } finally {
      creating = false;
      renderComposer();
    }
  }
  if (id) await reply(id, crypto.randomUUID(), content);
});

elements.retry.addEventListener('click', () => {
  const message = threads.get(active)?.messages.at(-1);
  if (message?.role === 'user') void reply(active, message.id);
});
elements.prompt.addEventListener('input', () => {
  drafts.set(active, elements.prompt.value);
  renderComposer();
});
elements.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!elements.send.disabled) elements.composer.requestSubmit();
  }
});
elements['new-thread'].addEventListener('click', () => {
  if (active) {
    history.pushState(null, '', location.pathname);
    navigate();
  }
  closeMenu();
  elements.prompt.focus();
});
elements.menu.addEventListener('click', () => {
  const open = elements.sidebar.classList.toggle('open');
  elements.menu.setAttribute('aria-expanded', String(open));
});
elements.conversation.addEventListener('click', closeMenu);
window.addEventListener('hashchange', navigate);

navigate();
void request('/api/threads').then((response) => response.json()).then((items) => {
  for (const item of items) {
    if (!summaries.has(item.id)) summaries.set(item.id, item);
  }
}).catch((error) => { historyError = error.message; }).finally(() => {
  loaded = true;
  renderHistory();
});
void request('/api/config').then((response) => response.json()).then(({ model }) => {
  elements.model.textContent = model || 'Model setup needed';
  elements.model.title = model || 'Set HESTIA_MODEL in .env';
}).catch(() => { elements.model.textContent = 'Server unavailable'; });
