import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { modelProvider } from './provider.js';
import { makeServer } from './server.js';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('streams, saves, reopens and retries chats without duplicating a user message', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hestia-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  let releaseFirstReply;
  const firstReply = new Promise((resolve) => { releaseFirstReply = resolve; });
  const upstream = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    calls.push(JSON.parse(body));
    if (calls.length === 2) {
      response.writeHead(503).end();
      return;
    }
    if (calls.length === 1) await firstReply;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    response.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\r\n\r\n');
    response.write('data: {"choices":[{"delta":{"content":"world 🌍"}}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
  const upstreamUrl = await listen(upstream);
  t.after(() => close(upstream));
  const provider = modelProvider({ model: 'test-model', baseUrl: upstreamUrl + '/v1' });
  let server = await makeServer({ directory, provider });
  let url = await listen(server);
  t.after(() => close(server));

  const get = async (path) => (await fetch(url + path)).json();
  const post = (path, body, extraHeaders) => fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const events = async (response) => (await response.text()).trim().split('\n').map(JSON.parse);

  assert.match(await (await fetch(url)).text(), /<title>Hestia<\/title>/);
  assert.deepEqual(await get('/api/config'), { model: 'test-model' });
  const foreign = await post('/api/threads', {}, { Origin: 'https://other.example' });
  assert.equal(foreign.status, 403);
  assert.deepEqual(await get('/api/threads'), []);
  const created = await post('/api/threads', {}, { Origin: url });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  const path = '/api/threads/' + id;
  const firstMessage = randomUUID();
  const first = await post(path + '/reply', { messageId: firstMessage, content: 'First prompt' });
  try {
    const snapshot = await get(path);
    assert.equal(snapshot.replying, true);
    assert.equal(snapshot.thread.messages[0].content, 'First prompt');
    const busy = await post(path + '/reply', { messageId: firstMessage });
    assert.equal(busy.status, 409);
  } finally {
    releaseFirstReply();
  }
  const firstEvents = await events(first);
  assert.deepEqual(firstEvents.map(({ type }) => type), ['start', 'delta', 'delta', 'done']);
  const repeat = await post(path + '/reply', { messageId: firstMessage, content: 'First prompt' });
  assert.equal((await repeat.json()).thread.messages.length, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].stream, true);
  assert.equal(calls[0].model, 'test-model');

  const secondMessage = randomUUID();
  const failed = await events(await post(path + '/reply', { messageId: secondMessage, content: 'Follow-up' }));
  assert.match(failed.at(-1).message, /503/);
  const saved = JSON.parse(await readFile(join(directory, id + '.json'), 'utf8'));
  assert.deepEqual(saved.messages.map(({ role, content }) => [role, content]), [
    ['user', 'First prompt'], ['assistant', 'Hello world 🌍'], ['user', 'Follow-up'],
  ]);
  assert.deepEqual(calls[1].messages, saved.messages.map(({ role, content }) => ({ role, content })));

  await close(server);
  server = await makeServer({ directory, provider });
  url = await listen(server);
  assert.deepEqual((await get(path)).thread, saved);
  assert.equal((await get('/api/threads'))[0].title, 'First prompt');
  const retry = await events(await post(path + '/reply', { messageId: secondMessage }));
  assert.equal(retry.at(-1).type, 'done');
  assert.deepEqual(calls[2], calls[1]);
  assert.equal((await get(path)).thread.messages.length, 4);
});
