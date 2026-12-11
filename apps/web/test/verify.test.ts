import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { VerifyForm } from '../components/VerifyForm';
import { loadPending, savePending, secondsLeft } from '../lib/pending';

const signup = { pending: 'token', email: 'ada@example.test', resendAt: Date.now() + 60_000 };
const page = (resendAt = signup.resendAt) =>
  renderToStaticMarkup(createElement(VerifyForm, { signup: { ...signup, resendAt }, onChange: () => {} }));

describe('the code step', () => {
  test('has a labelled numeric one-time-code field', () => {
    const out = page();
    expect(out).toMatch(/<label[^>]*>.*6-digit code.*<input[^>]*name="code"/s);
    expect(out).toMatch(/inputMode="numeric"/i);
    expect(out).toMatch(/autoComplete="one-time-code"/i);
    expect(out).toContain('ada@example.test');
  });

  test('says what happens for an address that has an account, without saying whether this one has', () => {
    expect(page()).toMatch(/already has an account/);
  });

  test('offers another code after the cooldown, and a different address', () => {
    expect(page()).toMatch(/<button[^>]*disabled=""[^>]*>Resend code in (59|60) s</);
    expect(page(Date.now() - 1)).toMatch(/>Resend code</);
    expect(page()).toContain('Use a different email');
  });
});

describe('a sign-up waiting for its code', () => {
  const storage = () => {
    const items = new Map<string, string>();
    return {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    };
  };

  test('survives a reload of the tab, until cleared', () => {
    const store = storage();
    savePending(store, signup);
    expect(loadPending(store)).toEqual(signup);
    savePending(store, null);
    expect(loadPending(store)).toBeNull();
  });

  test('damaged or unavailable storage is no sign-up, not a crash', () => {
    const store = storage();
    store.setItem('pending-signup', '{"pending":1}');
    expect(loadPending(store)).toBeNull();
    store.setItem('pending-signup', 'nonsense');
    expect(loadPending(store)).toBeNull();
    const blocked = () => {
      throw new Error('blocked');
    };
    const broken = { getItem: blocked, setItem: blocked, removeItem: blocked };
    expect(loadPending(broken)).toBeNull();
    expect(() => savePending(broken, signup)).not.toThrow();
  });

  test('counts down to the next code', () => {
    expect(secondsLeft(10_000, 4_500)).toBe(6);
    expect(secondsLeft(10_000, 20_000)).toBe(0);
  });
});
