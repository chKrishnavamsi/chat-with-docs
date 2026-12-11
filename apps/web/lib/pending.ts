// A sign-up waiting for its code, kept for this tab so that a reload (common on phones, after
// switching to the mail app) does not lose it. It holds no password and no code.
export type Pending = { pending: string; email: string; resendAt: number };

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const KEY = 'pending-signup';

export function loadPending(store: Store): Pending | null {
  try {
    const value = JSON.parse(store.getItem(KEY) ?? 'null') as Partial<Pending> | null;
    return typeof value?.pending === 'string' && typeof value.email === 'string' && typeof value.resendAt === 'number'
      ? (value as Pending)
      : null;
  } catch {
    return null;
  }
}

export function savePending(store: Store, value: Pending | null): void {
  try {
    if (value) store.setItem(KEY, JSON.stringify(value));
    else store.removeItem(KEY);
  } catch {
    // Storage is switched off or full: a reload will start the sign-up again.
  }
}

export const secondsLeft = (until: number, now: number): number => Math.max(0, Math.ceil((until - now) / 1000));
