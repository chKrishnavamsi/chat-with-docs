import type { ReactNode } from 'react';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-6 px-4 py-10">
      <header className="space-y-2 text-center">
        <p className="text-xl font-semibold">Chat With Your Documents</p>
        <p className="text-muted text-sm">
          Ask questions about your own files. Every answer shows where it came from, and if it cannot be backed up, you
          are told so.
        </p>
      </header>
      {children}
    </main>
  );
}
