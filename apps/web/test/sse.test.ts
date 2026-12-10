import { describe, expect, test } from 'vitest';
import { sseParser } from '../lib/sse';

describe('SSE parser', () => {
  test('joins events split anywhere between chunks', () => {
    const stream = 'event: stage\ndata: {"stage":"searching"}\n\nevent: done\ndata: {"id":"1"}\n\n';
    for (let cut = 0; cut <= stream.length; cut++) {
      const push = sseParser();
      expect([...push(stream.slice(0, cut)), ...push(stream.slice(cut))]).toEqual([
        { event: 'stage', data: '{"stage":"searching"}' },
        { event: 'done', data: '{"id":"1"}' },
      ]);
    }
  });

  test('reports an error event, with CRLF and comments', () => {
    const push = sseParser();
    expect(push(': ping\r\n\r\nevent: error\r\ndata: {"code":"answer_failed"}\r')).toEqual([]);
    expect(push('\n\r\n')).toEqual([{ event: 'error', data: '{"code":"answer_failed"}' }]);
  });

  test('an unfinished event is not delivered', () => {
    expect(sseParser()('event: done\ndata: {')).toEqual([]);
  });
});
