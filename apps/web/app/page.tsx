'use client';

import type { Citation, DocumentDto, UserDto } from '@cwyd/shared';
import { useCallback, useEffect, useState } from 'react';
import { AccountMenu } from '../components/AccountMenu';
import { Chat } from '../components/Chat';
import { DocumentPanel, UPLOAD_INPUT_ID } from '../components/DocumentPanel';
import { ProviderNotice } from '../components/ProviderNotice';
import { SourceViewer } from '../components/SourceViewer';
import { api, ApiFailure } from '../lib/api';

const POLL_MS = 2000;

export default function Workspace() {
  const [user, setUser] = useState<UserDto | null>(null);
  const [userError, setUserError] = useState('');
  const [documents, setDocuments] = useState<DocumentDto[] | null>(null);
  const [documentsError, setDocumentsError] = useState('');
  const [source, setSource] = useState<Citation | null>(null);
  /** On a narrow screen only one of the two is shown. */
  const [view, setView] = useState<'chat' | 'documents'>('chat');

  const loadUser = useCallback(() => {
    setUserError('');
    api<UserDto>('/api/auth/me').then(setUser, (failure: ApiFailure) => {
      // A signed-out visitor is already on the way to the sign-in page.
      if (failure.code !== 'unauthenticated') setUserError(failure.message);
    });
  }, []);

  const loadDocuments = useCallback(async () => {
    try {
      setDocuments(await api<DocumentDto[]>('/api/documents'));
      setDocumentsError('');
    } catch (failure) {
      setDocumentsError((failure as Error).message);
    }
  }, []);

  useEffect(loadUser, [loadUser]);
  useEffect(() => {
    if (user) void loadDocuments();
  }, [user, loadDocuments]);

  const processing = documents?.some((d) => d.status === 'processing') ?? false;
  useEffect(() => {
    if (!processing) return;
    const timer = setInterval(() => void loadDocuments(), POLL_MS);
    return () => clearInterval(timer);
  }, [processing, loadDocuments]);

  // A file dropped beside the drop zone must not replace the page with that file.
  useEffect(() => {
    const ignore = (event: DragEvent) => event.preventDefault();
    window.addEventListener('dragover', ignore);
    window.addEventListener('drop', ignore);
    return () => {
      window.removeEventListener('dragover', ignore);
      window.removeEventListener('drop', ignore);
    };
  }, []);

  if (!user) {
    return (
      <main className="text-muted flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-sm">
        {userError ? (
          <>
            <p role="alert">{userError}</p>
            <button type="button" className="btn" onClick={loadUser}>
              Try again
            </button>
          </>
        ) : (
          <p>Loading…</p>
        )}
      </main>
    );
  }

  const tab = (name: typeof view, label: string) => (
    <button
      type="button"
      aria-pressed={view === name}
      className={`rounded-md px-3 py-1 text-sm font-medium ${view === name ? 'bg-surface shadow-sm' : 'text-muted'}`}
      onClick={() => setView(name)}
    >
      {label}
    </button>
  );

  return (
    <div className="flex h-dvh flex-col">
      <header className="border-line bg-surface flex items-center justify-between gap-2 border-b px-3 py-2">
        <h1 className="min-w-0 truncate text-sm font-semibold sm:text-base">
          <span className="max-sm:sr-only">Chat With Your Documents</span>
        </h1>
        <div className="flex items-center gap-2">
          <nav aria-label="View" className="bg-sunken flex gap-1 rounded-lg p-1 md:hidden">
            {tab('chat', 'Chat')}
            {tab('documents', documents?.length ? `Files (${documents.length})` : 'Files')}
          </nav>
          <AccountMenu user={user} />
        </div>
      </header>
      <ProviderNotice user={user} />
      <main
        className={`grid min-h-0 flex-1 grid-cols-1 grid-rows-1 md:grid-cols-[18rem_minmax(0,1fr)] ${source ? 'xl:grid-cols-[18rem_minmax(0,1fr)_30rem]' : ''}`}
      >
        <div className={`border-line min-h-0 md:block md:border-r ${view === 'documents' ? '' : 'hidden'}`}>
          <DocumentPanel documents={documents} error={documentsError} onChanged={loadDocuments} />
        </div>
        <div className={`min-h-0 min-w-0 md:block ${view === 'chat' ? '' : 'hidden'}`}>
          <Chat
            documents={documents}
            onCite={(citation) => {
              setSource(citation);
              void loadDocuments();
            }}
            onUpload={() => {
              setView('documents');
              document.getElementById(UPLOAD_INPUT_ID)?.click();
            }}
          />
        </div>
        {source && <SourceViewer citation={source} documents={documents} onClose={() => setSource(null)} />}
      </main>
    </div>
  );
}
