import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { describe, expect, test, vi } from 'vitest';
import { uploadSlots } from '../src/documents/upload-slots.js';

function call(slots: ReturnType<typeof uploadSlots>, userId: string, closed = false) {
  const res = Object.assign(new EventEmitter(), { closed, set: vi.fn() });
  const next = vi.fn();
  slots({ userId } as Request, res as unknown as Response, next);
  return { res, next };
}
const admitted = (c: ReturnType<typeof call>) => c.next.mock.calls.length === 1 && c.next.mock.calls[0]!.length === 0;

describe('uploadSlots', () => {
  test('a slot is released once, however often close is emitted', () => {
    const slots = uploadSlots({ total: 4, perUser: 2 });
    const first = call(slots, 'a');
    call(slots, 'a');
    first.res.emit('close');
    first.res.emit('close');
    expect(admitted(call(slots, 'a'))).toBe(true);
    expect(admitted(call(slots, 'a'))).toBe(false);
  });

  test('a request whose connection has already gone takes no slot', () => {
    const slots = uploadSlots({ total: 1, perUser: 1 });
    // Its close event has been and gone, so a slot taken now would never come back.
    expect(call(slots, 'a', true).next).not.toHaveBeenCalled();
    expect(admitted(call(slots, 'a'))).toBe(true);
  });
});
