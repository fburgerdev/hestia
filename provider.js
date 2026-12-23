import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';

export class ProviderError extends Error {}

export function modelProvider({ model, apiKey, baseUrl = 'https://api.openai.com/v1' }) {
  const endpoint = new URL(baseUrl.replace(/\/+$/, '') + '/chat/completions');
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password
      || endpoint.search || endpoint.hash) {
    throw new Error('OPENAI_BASE_URL must be an HTTP(S) API base URL without credentials, query, or fragment.');
  }

  return {
    model,
    async *reply(messages) {
      if (!model) throw new ProviderError('Set HESTIA_MODEL in .env and restart Hestia.');
      if (endpoint.hostname === 'api.openai.com' && !apiKey) {
        throw new ProviderError('Set OPENAI_API_KEY in .env and restart Hestia.');
      }

      const signal = AbortSignal.timeout(300_000);
      const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      let response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            messages: messages.map(({ role, content }) => ({ role, content })),
            stream: true,
          }),
          redirect: 'error',
          signal,
        });
      } catch {
        throw new ProviderError(signal.aborted ? 'The model request timed out.' : 'Hestia could not reach the model provider.');
      }

      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        const detail = response.ok ? 'expected a streaming response' : `HTTP ${response.status}`;
        throw new ProviderError(`The model provider rejected the request (${detail}). Check your model and credentials.`);
      }

      const input = Readable.fromWeb(response.body);
      const lines = createInterface({ input, crlfDelay: Infinity });
      let data = [];
      let finished = false;
      try {
        for await (const line of lines) {
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          if (line !== '' || data.length === 0) continue;

          const event = data.join('\n');
          data = [];
          if (event === '[DONE]') {
            finished = true;
            break;
          }
          const chunk = JSON.parse(event);
          if (chunk.error) throw new ProviderError('The model provider returned an error while replying.');
          const choice = chunk.choices?.[0];
          if (choice?.finish_reason === 'content_filter') {
            throw new ProviderError('The model provider filtered this reply.');
          }
          if (typeof choice?.delta?.content === 'string' && choice.delta.content) {
            yield choice.delta.content;
          }
          if (choice?.finish_reason) finished = true;
        }
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(signal.aborted ? 'The model request timed out.' : 'The model reply was interrupted.');
      } finally {
        lines.close();
        input.destroy();
      }
      if (!finished) throw new ProviderError('The model reply ended early.');
    },
  };
}
