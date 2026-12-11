'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiFailure } from '../lib/api';
import { secondsLeft, type Pending } from '../lib/pending';

/** The second step of sign-up. `onChange(null)` goes back to the first. */
export function VerifyForm({ signup, onChange }: { signup: Pending; onChange: (next: Pending | null) => void }) {
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(() => secondsLeft(signup.resendAt, Date.now()));

  useEffect(() => {
    const tick = () => setWait(secondsLeft(signup.resendAt, Date.now()));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [signup.resendAt]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = new FormData(event.currentTarget).get('code');
    setBusy(true);
    setError('');
    setSent('');
    try {
      await api('/api/auth/verify', 'POST', { pending: signup.pending, code });
      onChange(null);
      window.location.replace('/');
    } catch (failure) {
      setError((failure as Error).message);
      setBusy(false);
    }
  }

  async function resend() {
    setBusy(true);
    setError('');
    setSent('');
    try {
      const { resendAfter } = await api<{ resendAfter: number }>('/api/auth/resend', 'POST', { pending: signup.pending });
      onChange({ ...signup, resendAt: Date.now() + resendAfter * 1000 });
      setSent('A new mail is on its way. Only the newest code works.');
    } catch (failure) {
      setError((failure as Error).message);
      const { code, retryAfter } = failure as ApiFailure;
      if (code === 'resend_too_soon' && retryAfter) onChange({ ...signup, resendAt: Date.now() + retryAfter * 1000 });
    }
    setBusy(false);
  }

  return (
    <form method="post" onSubmit={submit} className="border-line bg-surface space-y-4 rounded-2xl border p-6 shadow-sm">
      <h1 className="text-lg font-semibold">Check your email</h1>
      <p id="code-hint" className="text-muted text-sm break-words">
        We sent a mail to <span className="text-ink font-medium">{signup.email}</span> with a code that works for 10
        minutes. If that address already has an account, the mail says so and has no code.
      </p>
      <label className="block space-y-1 text-sm font-medium">
        6-digit code
        <input
          className="field text-center tracking-widest tabular-nums"
          name="code"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={20}
          aria-describedby="code-hint"
          autoFocus
          required
        />
      </label>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      <p role="status" className="text-ok text-sm empty:hidden">
        {sent}
      </p>
      <button type="submit" className="btn btn-primary w-full" disabled={busy}>
        {busy ? 'Please wait…' : 'Verify and create account'}
      </button>
      <div className="flex flex-wrap justify-between gap-2">
        <button type="button" className="btn btn-quiet" disabled={busy || wait > 0} onClick={resend}>
          {wait > 0 ? `Resend code in ${wait} s` : 'Resend code'}
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => onChange(null)}>
          Use a different email
        </button>
      </div>
    </form>
  );
}
