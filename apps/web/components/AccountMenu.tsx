'use client';

import type { UserDto } from '@cwyd/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { Dialog } from './Dialog';

export function AccountMenu({ user }: { user: UserDto }) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }, [open]);

  async function signOut() {
    try {
      await api('/api/auth/logout', 'POST');
      window.location.replace('/sign-in');
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  async function deleteAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const password = new FormData(event.currentTarget).get('password');
    setBusy(true);
    setError('');
    try {
      await api('/api/auth/account', 'DELETE', { password });
      window.location.replace('/sign-up');
    } catch (failure) {
      setError((failure as Error).message);
      setBusy(false);
    }
  }

  return (
    <div ref={root} className="relative">
      <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true" className="bg-accent-soft text-accent grid size-5 place-items-center rounded-full text-xs font-bold">
          {user.email[0]!.toUpperCase()}
        </span>
        Account
      </button>
      {open && (
        <div className="border-line bg-surface absolute right-0 z-20 mt-2 w-64 rounded-xl border p-2 shadow-lg">
          <p className="text-muted px-2 py-1 text-xs">Signed in as</p>
          <p className="truncate px-2 pb-2 text-sm font-medium">{user.email}</p>
          <button type="button" className="btn btn-quiet text-ink w-full justify-start" onClick={signOut}>
            Sign out
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-danger w-full justify-start"
            onClick={() => {
              setError('');
              setOpen(false);
              setDeleting(true);
            }}
          >
            Delete account…
          </button>
          {error && !deleting && (
            <p role="alert" className="error-box mt-1">
              {error}
            </p>
          )}
        </div>
      )}
      {deleting && (
        <Dialog title="Delete your account?" onClose={() => setDeleting(false)}>
          <form method="post" onSubmit={deleteAccount} className="space-y-3">
            <p className="text-muted text-sm">
              This permanently deletes your documents, conversations and account. It cannot be undone.
            </p>
            <label className="block space-y-1 text-sm font-medium">
              Your password, to confirm
              <input className="field" name="password" type="password" autoComplete="current-password" required />
            </label>
            {error && (
              <p role="alert" className="error-box">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn" onClick={() => setDeleting(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-danger" disabled={busy}>
                Delete everything
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  );
}
