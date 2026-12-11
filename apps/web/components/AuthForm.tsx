'use client';

import { MIN_PASSWORD_LENGTH, type PendingSignupDto, type UserDto } from '@cwyd/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { loadPending, savePending, type Pending } from '../lib/pending';
import { VerifyForm } from './VerifyForm';

export function AuthForm({ mode }: { mode: 'sign-in' | 'sign-up' }) {
  const signUp = mode === 'sign-up';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);

  const keep = (next: Pending | null) => {
    savePending(window.sessionStorage, next);
    setPending(next);
  };

  // After a reload, go back to the code step. Not during the first render: the static page has none.
  useEffect(() => {
    if (signUp) setPending(loadPending(window.sessionStorage));
  }, [signUp]);

  // Already signed in: there is nothing to do here.
  useEffect(() => {
    api('/api/auth/me').then(
      () => window.location.replace('/'),
      () => {},
    );
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const email = String(form.get('email')).trim();
      const result = await api<UserDto | PendingSignupDto>(signUp ? '/api/auth/signup' : '/api/auth/login', 'POST', {
        email,
        password: form.get('password'),
      });
      // The server verifies addresses: there is no account until the mailed code is entered.
      if ('pending' in result) {
        keep({ pending: result.pending, email, resendAt: Date.now() + result.resendAfter * 1000 });
        setBusy(false);
      } else {
        window.location.replace('/');
      }
    } catch (failure) {
      setError((failure as Error).message);
      setBusy(false);
    }
  }

  if (pending) return <VerifyForm signup={pending} onChange={keep} />;

  return (
    // post, so that a submit before the script has loaded never puts the password in the address.
    <form method="post" onSubmit={submit} className="border-line bg-surface space-y-4 rounded-2xl border p-6 shadow-sm">
      <h1 className="text-lg font-semibold">{signUp ? 'Create an account' : 'Sign in'}</h1>
      <label className="block space-y-1 text-sm font-medium">
        Email
        <input className="field" name="email" type="email" autoComplete="email" required />
      </label>
      <label className="block space-y-1 text-sm font-medium">
        Password
        <input
          className="field"
          name="password"
          type="password"
          autoComplete={signUp ? 'new-password' : 'current-password'}
          minLength={signUp ? MIN_PASSWORD_LENGTH : undefined}
          maxLength={200}
          aria-describedby={signUp ? 'password-hint' : undefined}
          required
        />
      </label>
      {signUp && (
        <p id="password-hint" className="text-muted text-xs">
          At least {MIN_PASSWORD_LENGTH} characters.
        </p>
      )}
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-primary w-full" disabled={busy}>
        {busy ? 'Please wait…' : signUp ? 'Create account' : 'Sign in'}
      </button>
      <p className="text-muted text-center text-sm">
        {signUp ? 'Already have an account? ' : 'New here? '}
        {/* A full load: next/link's prefetch asks for files a static export built on Windows lacks. */}
        <a className="text-accent font-medium underline" href={signUp ? '/sign-in' : '/sign-up'}>
          {signUp ? 'Sign in' : 'Create an account'}
        </a>
      </p>
    </form>
  );
}
