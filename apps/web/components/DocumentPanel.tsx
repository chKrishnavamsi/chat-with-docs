'use client';

import type { DocumentDto } from '@cwyd/shared';
import { useRef, useState, type DragEvent } from 'react';
import { api, ApiFailure, uploadDocument, uploadVersion } from '../lib/api';
import { Dialog } from './Dialog';

export const UPLOAD_INPUT_ID = 'upload-input';
const ACCEPT = '.pdf,.docx,.txt,.md,.markdown';

type Props = {
  documents: DocumentDto[] | null;
  error: string;
  /** Reloads the list after a change. */
  onChanged: () => Promise<void>;
};
type Choice = 'replace' | 'keep' | null;
type Conflict = { name: string; decide: (choice: Choice) => void };

const size = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function pageList(pages: number[]): string {
  const shown = pages.slice(0, 12).join(', ');
  return pages.length > 12 ? `${shown} and ${pages.length - 12} more` : shown;
}

export function DocumentPanel({ documents, error, onChanged }: Props) {
  const [waiting, setWaiting] = useState<string[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [deleting, setDeleting] = useState<DocumentDto | null>(null);
  const [dragging, setDragging] = useState(false);
  const versionInput = useRef<HTMLInputElement>(null);
  const versionOf = useRef('');
  // Uploads go one at a time, whatever was dropped when: the server limits how many it takes.
  const queue = useRef(Promise.resolve());

  function enqueue(file: File, send: () => Promise<unknown>) {
    setWaiting((names) => [...names, file.name]);
    queue.current = queue.current.then(async () => {
      try {
        await send();
      } catch (failure) {
        setProblems((list) => [...list, `${file.name}: ${(failure as Error).message}`]);
      }
      await onChanged();
      setWaiting((names) => names.slice(1));
    });
  }

  async function add(file: File) {
    try {
      await uploadDocument(file);
    } catch (failure) {
      if (!(failure instanceof ApiFailure) || failure.code !== 'name_exists') throw failure;
      const choice = await new Promise<Choice>((decide) => setConflict({ name: file.name, decide }));
      setConflict(null);
      if (choice) await uploadDocument(file, choice);
    }
  }

  function addAll(files: FileList | null) {
    setProblems([]);
    for (const file of Array.from(files ?? [])) enqueue(file, () => add(file));
  }

  function drop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    addAll(event.dataTransfer.files);
  }

  async function remove(document: DocumentDto) {
    setDeleting(null);
    setProblems([]);
    try {
      await api(`/api/documents/${document.id}`, 'DELETE');
    } catch (failure) {
      setProblems([`${document.name}: ${(failure as Error).message}`]);
    }
    await onChanged();
  }

  return (
    <section
      aria-labelledby="documents-heading"
      className={`flex h-full min-h-0 flex-col ${dragging ? 'bg-accent-soft' : ''}`}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget as Node) && setDragging(false)}
      onDrop={drop}
    >
      <div className="border-line space-y-2 border-b p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 id="documents-heading" className="text-sm font-semibold">
            Your documents
          </h2>
          <button type="button" className="btn btn-primary" onClick={() => window.document.getElementById(UPLOAD_INPUT_ID)?.click()}>
            Upload
          </button>
        </div>
        <p className="text-muted text-xs">PDF, Word (.docx), text or Markdown. You can also drop files here.</p>
        <input
          id={UPLOAD_INPUT_ID}
          type="file"
          accept={ACCEPT}
          multiple
          hidden
          onChange={(event) => {
            addAll(event.target.files);
            event.target.value = '';
          }}
        />
        <input
          ref={versionInput}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            const id = versionOf.current;
            if (file) {
              setProblems([]);
              enqueue(file, () => uploadVersion(id, file));
            }
            event.target.value = '';
          }}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div aria-live="polite">
          {waiting.length > 0 && (
            <p className="bg-accent-soft mb-2 rounded-lg px-3 py-2 text-sm break-words">
              Uploading {waiting[0]}…{waiting.length > 1 && ` (${waiting.length - 1} more waiting)`}
            </p>
          )}
        </div>
        {problems.length > 0 && (
          <div role="alert" className="error-box mb-2 space-y-1 break-words">
            {problems.map((problem, i) => (
              <p key={i}>{problem}</p>
            ))}
            <button type="button" className="underline" onClick={() => setProblems([])}>
              Dismiss
            </button>
          </div>
        )}
        {error && (
          <p role="alert" className="error-box mb-2">
            {error}{' '}
            <button type="button" className="underline" onClick={() => void onChanged()}>
              Try again
            </button>
          </p>
        )}

        {documents === null ? (
          !error && <p className="text-muted text-sm">Loading your documents…</p>
        ) : documents.length === 0 ? (
          <p className="border-line text-muted rounded-lg border border-dashed px-3 py-6 text-center text-sm">
            No documents yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {documents.map((doc) => (
              <li key={doc.id} className="border-line bg-surface rounded-xl border p-3">
                <p className="text-sm font-medium break-words">{doc.name}</p>
                <p className="text-muted mt-0.5 text-xs">
                  {[
                    doc.kind.toUpperCase(),
                    size(doc.size),
                    doc.pages !== null && `${doc.pages} ${doc.pages === 1 ? 'page' : 'pages'}`,
                    doc.version > 1 && `version ${doc.version}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="mt-2 flex items-center gap-1.5 text-xs font-semibold">
                  {doc.status === 'ready' && <span className="text-ok">✓ Ready</span>}
                  {doc.status === 'failed' && <span className="text-danger">✕ Could not be read</span>}
                  {doc.status === 'processing' && (
                    <>
                      <span aria-hidden="true" className="border-accent size-3 animate-spin rounded-full border-2 border-t-transparent" />
                      <span className="text-accent">Reading…</span>
                    </>
                  )}
                </p>
                {doc.status === 'failed' && doc.error && <p className="text-danger mt-1 text-xs break-words">{doc.error}</p>}
                {doc.unreadablePages.length > 0 && (
                  <p className="bg-warn-soft text-warn mt-2 rounded-md px-2 py-1 text-xs">
                    No readable text on {doc.unreadablePages.length === 1 ? 'page' : 'pages'} {pageList(doc.unreadablePages)}{' '}
                    (probably scanned). Answers cannot use {doc.unreadablePages.length === 1 ? 'it' : 'them'}.
                  </p>
                )}
                <div className="mt-2 flex gap-1">
                  <button
                    type="button"
                    className="btn btn-quiet min-h-8 text-xs"
                    aria-label={`Upload a new version of ${doc.name}`}
                    onClick={() => {
                      versionOf.current = doc.id;
                      versionInput.current?.click();
                    }}
                  >
                    New version
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-danger min-h-8 text-xs"
                    aria-label={`Delete ${doc.name}`}
                    onClick={() => setDeleting(doc)}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {conflict && (
        <Dialog title="You already have a file with this name" onClose={() => conflict.decide(null)}>
          <p className="text-muted text-sm break-words">
            Replace “{conflict.name}” with this file, so that answers use only the new one? Or keep both.
          </p>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <button type="button" className="btn btn-quiet" onClick={() => conflict.decide(null)}>
              Cancel
            </button>
            <button type="button" className="btn" onClick={() => conflict.decide('keep')}>
              Keep both
            </button>
            <button type="button" className="btn btn-primary" onClick={() => conflict.decide('replace')}>
              Replace
            </button>
          </div>
        </Dialog>
      )}
      {deleting && (
        <Dialog title="Delete this document?" onClose={() => setDeleting(null)}>
          <p className="text-muted text-sm break-words">
            “{deleting.name}” will be deleted for good, and answers that used it will be removed from your conversations.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setDeleting(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void remove(deleting)}>
              Delete
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
