import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiFailure, askQuestion, uploadDocument } from '../lib/api';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const stream = (...chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
        c.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
  );
const respond = (...responses: Response[]) => {
  const mock = vi.fn(async () => responses.shift()!);
  vi.stubGlobal('fetch', mock);
  return mock;
};
afterEach(() => vi.unstubAllGlobals());

const file = new File(['hello'], 'a.txt');

describe('upload', () => {
  test('waits and retries while other uploads are in progress', async () => {
    const busy = () => json(429, { error: { code: 'too_many_uploads', message: 'busy' } }, { 'Retry-After': '5' });
    const mock = respond(busy(), busy(), json(201, { id: 'd1' }));
    const waits: number[] = [];
    await expect(uploadDocument(file, undefined, async (ms) => void waits.push(ms))).resolves.toEqual({ id: 'd1' });
    expect(waits).toEqual([5000, 5000]);
    expect(mock).toHaveBeenCalledTimes(3);
  });

  test('does not retry the hourly limit, and reports a name conflict', async () => {
    respond(json(429, { error: { code: 'rate_limited', message: 'Too many attempts.' } }, { 'Retry-After': '900' }));
    await expect(uploadDocument(file)).rejects.toMatchObject({ code: 'rate_limited' });
    respond(json(409, { error: { code: 'name_exists', message: 'exists', documentId: 'd9' } }));
    await expect(uploadDocument(file)).rejects.toMatchObject({ code: 'name_exists', documentId: 'd9' });
  });

  test('says something useful when the reply is not ours', async () => {
    respond(new Response('<html>Bad gateway</html>', { status: 502 }));
    await expect(uploadDocument(file)).rejects.toBeInstanceOf(ApiFailure);
  });
});

describe('ask', () => {
  test('reports stages and returns the message', async () => {
    respond(stream('event: stage\ndata: {"stage":"sear', 'ching"}\n\nevent: done\ndata: {"id":"m1"}\n\n'));
    const stages: string[] = [];
    await expect(askQuestion('c1', 'q', (s) => stages.push(s))).resolves.toEqual({ id: 'm1' });
    expect(stages).toEqual(['searching']);
  });

  test('sends the chosen file only when there is one', async () => {
    const done = () => stream('event: done\ndata: {"id":"m1"}\n\n');
    const mock = respond(done(), done());
    await askQuestion('c1', 'q', () => {}, 'd1');
    await askQuestion('c1', 'q', () => {}, '');
    const bodies = mock.mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
    expect(bodies).toEqual([{ question: 'q', documentId: 'd1' }, { question: 'q' }]);
  });

  test('an error event rejects with its message', async () => {
    respond(stream('event: error\ndata: {"code":"answer_failed","message":"Could not be saved."}\n\n'));
    await expect(askQuestion('c1', 'q', () => {})).rejects.toMatchObject({ code: 'answer_failed' });
  });

  test('a stream that ends early rejects', async () => {
    respond(stream('event: stage\ndata: {"stage":"drafting"}\n\n'));
    await expect(askQuestion('c1', 'q', () => {})).rejects.toMatchObject({ code: 'connection_lost' });
  });

  test('a refusal before the stream is a plain error', async () => {
    respond(json(429, { error: { code: 'daily_limit', message: 'Tomorrow.' } }));
    await expect(askQuestion('c1', 'q', () => {})).rejects.toMatchObject({ code: 'daily_limit', message: 'Tomorrow.' });
  });
});
