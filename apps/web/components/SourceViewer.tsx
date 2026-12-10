'use client';

import type { ChunkDto, Citation, DocumentDto } from '@cwyd/shared';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { api } from '../lib/api';
import { highlight } from '../lib/highlight';
import { location } from './Message';

/** Wide enough to show the source beside the chat; narrower screens get it as a dialog. */
const WIDE = '(min-width: 80rem)';
/** Passages shown either side of the quoted one before "show all", so huge files stay quick. */
const AROUND = 30;

function useWide(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(WIDE);
      query.addEventListener('change', changed);
      return () => query.removeEventListener('change', changed);
    },
    () => window.matchMedia(WIDE).matches,
    () => false,
  );
}

function ExtractedText({ citation }: { citation: Citation }) {
  const [chunks, setChunks] = useState<ChunkDto[] | null>(null);
  const [error, setError] = useState('');
  const [all, setAll] = useState(false);
  const mark = useRef<HTMLElement>(null);

  useEffect(() => {
    api<ChunkDto[]>(`/api/documents/${citation.documentId}/text`).then(setChunks, (failure: Error) => setError(failure.message));
  }, [citation.documentId]);

  useEffect(() => {
    mark.current?.scrollIntoView({ block: 'center' });
  }, [chunks]);

  if (error) {
    return (
      <p role="alert" className="error-box">
        {error}
      </p>
    );
  }
  if (!chunks) return <p className="text-muted text-sm">Loading the text…</p>;

  const cited = Math.max(
    0,
    chunks.findIndex((c) => c.charStart === citation.charStart),
  );
  const from = all ? 0 : Math.max(0, cited - AROUND);
  const shown = chunks.slice(from, all ? undefined : cited + AROUND + 1);
  const ranges = highlight(
    shown.map((c) => c.text),
    citation.quote,
    cited - from,
  );
  const first = ranges[0]?.index;

  return (
    <div className="space-y-3">
      {shown.length < chunks.length && (
        <p className="text-muted text-xs">
          Showing the part around the quote.{' '}
          <button type="button" className="text-accent underline" onClick={() => setAll(true)}>
            Show the whole document
          </button>
        </p>
      )}
      {shown.map((chunk, i) => {
        const range = ranges.find((r) => r.index === i);
        let body: ReactNode = chunk.text;
        if (range) {
          body = (
            <>
              {chunk.text.slice(0, range.start)}
              <mark ref={i === first ? mark : undefined} className="bg-mark text-ink rounded-sm">
                {chunk.text.slice(range.start, range.end)}
              </mark>
              {chunk.text.slice(range.end)}
            </>
          );
        }
        return (
          <div key={from + i}>
            {chunk.section && chunk.section !== shown[i - 1]?.section && (
              <h4 className="mb-1 text-sm font-semibold break-words">{chunk.section}</h4>
            )}
            <p className="text-sm leading-relaxed break-words whitespace-pre-wrap">{body}</p>
          </div>
        );
      })}
    </div>
  );
}

type Props = {
  citation: Citation;
  /** The user's documents now, or null while they are loading. */
  documents: DocumentDto[] | null;
  onClose: () => void;
};

export function SourceViewer({ citation, documents, onClose }: Props) {
  const wide = useWide();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  // Focus returns to whatever opened the source.
  const opener = useRef<HTMLElement | null>(null);

  useEffect(() => {
    opener.current = document.activeElement as HTMLElement | null;
    return () => opener.current?.focus();
  }, []);

  useEffect(() => {
    if (!wide && !dialog.current!.open) dialog.current!.showModal();
    close.current?.focus();
  }, [wide, citation]);

  const doc = documents?.find((d) => d.id === citation.documentId);
  const replaced = doc !== undefined && doc.version !== citation.version;
  const file = `/api/documents/${citation.documentId}/file`;
  const atPage = `${file}#page=${citation.page ?? 1}`;

  const content = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-line flex items-start justify-between gap-2 border-b p-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold break-words">
            Source {citation.n}
            {doc && `: ${citation.name}`}
          </h2>
          {doc && (
            <p className="text-muted text-xs break-words">
              {[location(citation), `version ${citation.version}`].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
        <button ref={close} type="button" className="btn shrink-0" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {/* Delete means gone: nothing of a document, name and headings included, once it has left the list. */}
        {/* A passage shown to be read in full can be long: it scrolls rather than hiding the file. */}
        {doc && (
          <blockquote
            tabIndex={0}
            aria-label="Quoted text"
            className="border-accent bg-accent-soft max-h-40 shrink-0 overflow-y-auto rounded-r-lg border-l-4 px-3 py-2 text-sm break-words whitespace-pre-wrap"
          >
            {citation.quote}
          </blockquote>
        )}
        {documents === null ? (
          <p className="text-muted text-sm">Loading…</p>
        ) : !doc ? (
          <p className="text-muted text-sm">This document was deleted, along with what was quoted from it.</p>
        ) : replaced ? (
          <p className="bg-warn-soft text-warn rounded-lg px-3 py-2 text-sm">
            This quote is from version {citation.version}. The document is now at version {doc.version}, so the old file
            is no longer available.
          </p>
        ) : citation.kind === 'pdf' ? (
          <>
            <p className="text-muted text-xs">
              {citation.page !== null && `Opened at page ${citation.page}. `}
              <a className="text-accent underline" href={atPage} target="_blank" rel="noreferrer">
                Open the PDF in a new tab
              </a>
            </p>
            {/* Keyed by page: changing only the fragment would not move the viewer. */}
            <iframe
              key={`${citation.documentId}:${citation.page}`}
              src={atPage}
              title={`${citation.name}${citation.page !== null ? `, page ${citation.page}` : ''}`}
              className="border-line min-h-80 w-full flex-1 rounded-lg border"
            />
          </>
        ) : (
          <ExtractedText key={`${citation.documentId}:${citation.charStart}:${citation.quote}`} citation={citation} />
        )}
      </div>
    </div>
  );

  if (wide) {
    return (
      <aside
        aria-label="Source"
        className="border-line bg-surface min-h-0 border-l"
        onKeyDown={(event) => event.key === 'Escape' && onClose()}
      >
        {content}
      </aside>
    );
  }
  return (
    <dialog
      ref={dialog}
      aria-label="Source"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="border-line m-0 ml-auto h-dvh max-h-none w-full max-w-xl p-0 md:border-l"
    >
      {content}
    </dialog>
  );
}
