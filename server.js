import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { modelProvider, ProviderError } from './provider.js';
import { isId, threadStore } from './thread-store.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const hostPattern = /^(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/i;
const maxPromptLength = 24_000;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'Expected a JSON request.');
  }
  const chunks = [];
  let length = 0;
  // Keep the connection available long enough to send the 413 response.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 160 * 1024) {
      request.resume();
      throw new RequestError(413, 'The message is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw new RequestError(400, 'Invalid JSON request.');
  }
}

function appendMessage(thread, message) {
  thread.messages.push(message);
  thread.updatedAt = message.createdAt;
  if (thread.messages.length === 1) {
    const title = Array.from(message.content.replace(/\s+/g, ' '));
    thread.title = title.length > 58 ? title.slice(0, 57).join('') + '…' : title.join('');
  }
}

export async function makeServer({ directory, provider }) {
  const threads = threadStore(directory);
  await threads.init();
  const replying = new Set();

  async function reply(request, response, id) {
    const { messageId, content } = await readJson(request);
    if (!isId(messageId) || (content !== undefined && (typeof content !== 'string'
        || !content.trim() || content.length > maxPromptLength))) {
      throw new RequestError(400, 'Enter a message between 1 and 24,000 characters.');
    }
    if (replying.has(id)) throw new RequestError(409, 'Hestia is already replying to this thread.');
    replying.add(id);
    let stream;
    try {
      const thread = await threads.get(id);
      if (!thread) throw new RequestError(404, 'Thread not found.');
      const last = thread.messages.at(-1);
      const existing = thread.messages.findIndex((message) => message.id === messageId);
      if (existing >= 0 && existing !== thread.messages.length - 1) {
        return json(response, 200, { thread });
      }
      if (last?.role === 'user' && last.id !== messageId) {
        throw new RequestError(409, 'Retry the previous message before sending another.');
      }
      if (existing === -1) {
        if (content === undefined) throw new RequestError(400, 'The message to retry was not found.');
        appendMessage(thread, { id: messageId, role: 'user', content: content.trim(), createdAt: new Date().toISOString() });
        await threads.save(thread);
      } else if (last.role !== 'user') {
        throw new RequestError(400, 'The message to retry was not found.');
      }

      response.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Accel-Buffering': 'no',
      });
      stream = (event) => {
        if (!response.destroyed) response.write(JSON.stringify(event) + '\n');
      };
      stream({ type: 'start', thread });

      let answer = '';
      for await (const text of provider.reply(thread.messages)) {
        answer += text;
        if (answer.length > 1_000_000) throw new ProviderError('The model reply exceeded the size limit.');
        stream({ type: 'delta', text });
      }
      if (!answer.trim()) throw new ProviderError('The model returned an empty reply.');
      appendMessage(thread, {
        id: randomUUID(), role: 'assistant', content: answer,
        createdAt: new Date().toISOString(), model: provider.model,
      });
      await threads.save(thread);
      stream({ type: 'done', thread });
    } catch (error) {
      if (!stream) throw error;
      if (!(error instanceof ProviderError)) console.error(error);
      stream({
        type: 'error',
        message: error instanceof ProviderError ? error.message : 'Hestia could not save the reply.',
      });
    } finally {
      replying.delete(id);
      if (stream) response.end();
    }
  }

  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      const host = request.headers.host ?? '';
      const origin = request.headers.origin?.toLowerCase();
      if (!hostPattern.test(host) || (origin && origin !== `http://${host.toLowerCase()}`)) {
        throw new RequestError(403, 'Use Hestia through its localhost address.');
      }
      const path = new URL(request.url, 'http://localhost').pathname;
      const method = request.method;
      if (method === 'GET' && assets.has(path)) {
        const [file, type] = assets.get(path);
        const contents = await readFile(new URL(`./public/${file}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': type });
        response.end(contents);
        return;
      }
      if (method === 'GET' && path === '/api/config') {
        return json(response, 200, { model: provider.model ?? null });
      }
      if (method === 'GET' && path === '/api/threads') {
        return json(response, 200, await threads.list());
      }
      if (method === 'POST' && path === '/api/threads') {
        await readJson(request);
        return json(response, 201, await threads.create());
      }
      const match = /^\/api\/threads\/([^/]+)(\/reply)?$/.exec(path);
      if (match && isId(match[1])) {
        const [, id, action] = match;
        if (method === 'GET' && !action) {
          const thread = await threads.get(id);
          if (thread) return json(response, 200, { thread, replying: replying.has(id) });
        }
        if (method === 'POST' && action) return await reply(request, response, id);
      }
      throw new RequestError(404, 'Not found.');
    } catch (error) {
      if (error instanceof RequestError) return json(response, error.status, { error: error.message });
      console.error(error);
      if (!response.headersSent) json(response, 500, { error: 'Hestia could not complete the request.' });
      else response.end();
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  const provider = modelProvider({
    model: process.env.HESTIA_MODEL,
    apiKey: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL,
  });
  const directory = fileURLToPath(new URL('./threads/', import.meta.url));
  const server = await makeServer({ directory, provider });
  server.listen(port, '127.0.0.1', () => console.log(`Hestia is listening at http://127.0.0.1:${port}`));
}
