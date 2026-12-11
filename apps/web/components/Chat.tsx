'use client';

import {
  MAX_QUESTION_LENGTH,
  type Citation,
  type ConversationDto,
  type DocumentDto,
  type MessageDto,
  type Stage,
} from '@cwyd/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiFailure, askQuestion } from '../lib/api';
import { latestOnly } from '../lib/latest';
import { Dialog } from './Dialog';
import { Message } from './Message';

type Props = {
  documents: DocumentDto[] | null;
  onCite: (citation: Citation) => void;
  onUpload: () => void;
};
type Thread = { id: string; messages: MessageDto[] };
type Pending = { conversationId: string | null; question: string; stage: Stage | null };

const STEPS: { stage: Stage; label: string }[] = [
  { stage: 'searching', label: 'Searching your documents' },
  { stage: 'drafting', label: 'Writing a draft' },
  { stage: 'checking', label: 'Checking it against the sources' },
];

function Progress({ stage }: { stage: Stage | null }) {
  // A revision is a second go at the draft, after the check turned the first one down.
  const current = STEPS.findIndex((s) => s.stage === (stage === 'revising' ? 'drafting' : stage));
  return (
    <div className="border-line bg-surface rounded-2xl border p-4">
      <ol className="space-y-1.5 text-sm">
        {STEPS.map((step, i) => (
          <li key={step.stage} className={`flex items-center gap-2 ${i === current ? 'font-semibold' : 'text-muted'}`}>
            <span aria-hidden="true" className="grid size-4 place-items-center">
              {i === current ? (
                <span className="border-accent size-3 animate-spin rounded-full border-2 border-t-transparent" />
              ) : i < current ? (
                <span className="text-ok">✓</span>
              ) : (
                <span className="bg-line size-1.5 rounded-full" />
              )}
            </span>
            {stage === 'revising' && step.stage === 'drafting' ? 'Revising the draft after the check' : step.label}
          </li>
        ))}
      </ol>
      <p className="text-muted mt-3 text-xs">This can take up to a minute. Nothing is shown until it has been checked.</p>
    </div>
  );
}

function Welcome({ documents, onUpload }: { documents: DocumentDto[] | null; onUpload: () => void }) {
  if (documents === null) return <p className="text-muted py-10 text-center text-sm">Loading…</p>;
  const ready = documents.some((d) => d.status === 'ready');
  const processing = documents.some((d) => d.status === 'processing');
  const steps = [
    { title: 'Upload your documents', text: 'PDF, Word, text or Markdown files.', done: documents.length > 0 },
    {
      title: 'Wait until they say Ready',
      text: processing ? 'Reading your files now…' : 'Long files take a little longer.',
      done: ready,
    },
    { title: 'Ask a question', text: 'Each answer shows the passages it came from, so you can check it.', done: false },
  ];
  return (
    <div className="mx-auto max-w-md py-8">
      <h2 className="text-xl font-semibold">{ready ? 'Ask about your documents' : 'Start with your documents'}</h2>
      <p className="text-muted mt-1 text-sm">
        Answers come only from your files. If they do not hold the answer, you will be told that instead of a guess.
      </p>
      <ol className="mt-5 space-y-3">
        {steps.map((step, i) => (
          <li key={step.title} className="border-line bg-surface flex gap-3 rounded-xl border p-3">
            <span
              aria-hidden="true"
              className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-bold ${step.done ? 'bg-ok text-surface' : 'bg-accent-soft text-accent'}`}
            >
              {step.done ? '✓' : i + 1}
            </span>
            <span>
              <span className="block text-sm font-semibold">
                {step.title}
                {step.done && <span className="sr-only"> (done)</span>}
              </span>
              <span className="text-muted block text-sm">{step.text}</span>
            </span>
          </li>
        ))}
      </ol>
      {documents.length === 0 && (
        <button type="button" className="btn btn-primary mt-4 w-full" onClick={onUpload}>
          Upload a document
        </button>
      )}
    </div>
  );
}

export function Chat({ documents, onCite, onUpload }: Props) {
  const [conversations, setConversations] = useState<ConversationDto[] | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [draft, setDraft] = useState('');
  const [chosenFile, setChosenFile] = useState('');
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  // The conversation on screen now, for work that finishes after the user has moved on.
  const current = useRef<string | null>(null);

  const messages = thread && thread.id === currentId ? thread.messages : [];
  const loading = currentId !== null && thread?.id !== currentId && !error;
  const ready = documents?.some((d) => d.status === 'ready') ?? false;
  // A chosen file that has been deleted falls back to all files, and the picker shows that.
  const fileId = documents?.some((d) => d.id === chosenFile) ? chosenFile : '';
  const mine = pending && pending.conversationId === currentId ? pending : null;
  // Replacing or deleting a document changes what is shown for earlier answers.
  const versions = documents?.map((d) => `${d.id}:${d.version}`).join() ?? '';

  const open = useCallback((id: string | null) => {
    current.current = id;
    setError('');
    setCurrentId(id);
  }, []);

  // Two loads of a conversation can finish out of order, and the older one lacks the newest answer.
  const takeLoad = useRef(latestOnly()).current;

  const load = useCallback(async (id: string) => {
    const isLatest = takeLoad();
    try {
      const list = await api<MessageDto[]>(`/api/conversations/${id}/messages`);
      if (isLatest() && current.current === id) setThread({ id, messages: list });
    } catch (failure) {
      if (isLatest() && current.current === id) setError((failure as Error).message);
    }
  }, [takeLoad]);

  const loadConversations = useCallback(() => api<ConversationDto[]>('/api/conversations'), []);

  useEffect(() => {
    loadConversations().then(
      (list) => {
        setConversations(list);
        if (current.current === null && list[0]) open(list[0].id);
      },
      (failure: Error) => setError(failure.message),
    );
  }, [loadConversations, open]);

  useEffect(() => {
    if (currentId) void load(currentId);
  }, [currentId, versions, load]);

  // The newest question goes to the top, so that its answer reads from the beginning.
  const count = messages.length;
  useEffect(() => {
    const box = scroller.current!;
    const questions = box.querySelectorAll<HTMLElement>('[data-question]');
    const last = questions[questions.length - 1];
    box.scrollTop = last ? last.offsetTop - 16 : 0;
  }, [currentId, count, mine?.question]);

  async function ask(question: string, searchIn = fileId) {
    if (!question || pending || !ready) return;
    let id = currentId;
    let accepted = false;
    setError('');
    setDraft('');
    setPending({ conversationId: id, question, stage: null });
    try {
      if (!id) {
        const created = await api<ConversationDto>('/api/conversations', 'POST');
        id = created.id;
        setConversations((list) => [created, ...(list ?? [])]);
        setPending({ conversationId: id, question, stage: null });
        // Only if the user has not moved elsewhere meanwhile.
        if (current.current === null) {
          setThread({ id, messages: [] });
          open(id);
        }
      }
      await askQuestion(id, question, (stage) => {
        accepted = true;
        setPending({ conversationId: id, question, stage });
      }, searchIn);
    } catch (failure) {
      const code = failure instanceof ApiFailure ? failure.code : '';
      if (current.current === id) setError((failure as Error).message);
      // Refused before it was taken: give the question back.
      if (!accepted && code !== 'connection_lost' && code !== 'answer_failed') setDraft((text) => text || question);
    }
    if (id && current.current === id) await load(id);
    setPending(null);
    // Titles come from the first question.
    loadConversations().then(setConversations, () => {});
  }

  async function remove() {
    setDeleting(false);
    const id = currentId!;
    try {
      await api(`/api/conversations/${id}`, 'DELETE');
      const list = (conversations ?? []).filter((c) => c.id !== id);
      setConversations(list);
      open(list[0]?.id ?? null);
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  const last = messages.at(-1);
  const unanswered = !mine && last?.role === 'user';
  // The server saves the question before answering, so a reload may already show it.
  const showQuestion = mine && !(last?.role === 'user' && last.content === mine.question);
  const blocked =
    documents === null
      ? 'Loading your documents…'
      : !ready
        ? documents.some((d) => d.status === 'processing')
          ? 'You can ask as soon as a document is ready.'
          : 'Upload a document to start asking.'
        : pending && !mine
          ? 'Another conversation is still being answered.'
          : '';

  return (
    <section aria-label="Chat" className="flex h-full min-h-0 flex-col">
      <div className="border-line flex items-center gap-2 border-b p-3">
        <label className="sr-only" htmlFor="conversation">
          Conversation
        </label>
        <select
          id="conversation"
          className="field min-w-0 flex-1 truncate py-1.5"
          value={currentId ?? ''}
          onChange={(event) => open(event.target.value || null)}
        >
          <option value="">New conversation</option>
          {conversations?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title || 'Untitled conversation'}
            </option>
          ))}
        </select>
        <button type="button" className="btn shrink-0" disabled={currentId === null} onClick={() => open(null)}>
          New
        </button>
        <button
          type="button"
          className="btn btn-quiet btn-danger shrink-0"
          disabled={currentId === null || mine !== null}
          onClick={() => setDeleting(true)}
        >
          Delete
        </button>
      </div>

      <div ref={scroller} role="log" aria-label="Conversation" tabIndex={0} className="relative min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-4 p-4">
          {loading ? (
            <p className="text-muted py-10 text-center text-sm">Loading the conversation…</p>
          ) : (
            messages.length === 0 && !mine && <Welcome documents={documents} onUpload={onUpload} />
          )}
          {messages.map((message, i) => {
            const question = messages[i - 1];
            return (
              <Message
                key={message.id}
                message={message}
                onCite={onCite}
                onAskAgain={
                  message.superseded && question?.role === 'user' && ready && !pending
                    ? // All files: which one was chosen the first time is not kept.
                    () => void ask(question.content, '')
                    : undefined
                }
              />
            );
          })}
          {showQuestion && (
            <Message
              message={{
                id: 'pending',
                role: 'user',
                status: null,
                content: mine.question,
                citations: [],
                passages: [],
                notice: null,
                superseded: false,
                createdAt: '',
              }}
              onCite={onCite}
            />
          )}
          {mine && <Progress stage={mine.stage} />}
          {unanswered && (
            <p className="text-muted text-sm">
              No answer yet.{' '}
              <button type="button" className="text-accent underline" onClick={() => void load(currentId!)}>
                Check again
              </button>
            </p>
          )}
        </div>
      </div>

      <form
        className="border-line bg-surface border-t p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void ask(draft.trim());
        }}
      >
        <div className="mx-auto max-w-3xl">
          {error && (
            <p role="alert" className="error-box mb-2">
              {error}
            </p>
          )}
          {documents && documents.length > 0 && (
            <div className="mb-2 flex items-center gap-2">
              <label className="text-muted shrink-0 text-xs" htmlFor="search-in">
                Search in
              </label>
              <select
                id="search-in"
                className="field min-w-0 flex-1 truncate py-1 text-sm"
                value={fileId}
                onChange={(event) => setChosenFile(event.target.value)}
              >
                <option value="">All files</option>
                {documents.map((d) => (
                  <option key={d.id} value={d.id} disabled={d.status !== 'ready'}>
                    {d.name}
                    {d.status !== 'ready' && (d.status === 'processing' ? ' (processing)' : ' (could not be read)')}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="flex items-end gap-2">
            <label className="sr-only" htmlFor="question">
              Your question
            </label>
            <textarea
              id="question"
              className="field field-sizing-content max-h-40 min-h-11 flex-1 resize-none disabled:opacity-60"
              rows={1}
              maxLength={MAX_QUESTION_LENGTH}
              placeholder="Ask about your documents"
              aria-describedby="question-hint"
              disabled={!ready}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void ask(draft.trim());
              }}
            />
            <button type="submit" className="btn btn-primary min-h-11" disabled={!ready || !draft.trim() || pending !== null}>
              Ask
            </button>
          </div>
          <p id="question-hint" className="text-muted mt-1 text-xs">
            {blocked || 'Enter to ask, Shift+Enter for a new line.'}
            {draft.length > MAX_QUESTION_LENGTH - 200 && ` ${MAX_QUESTION_LENGTH - draft.length} characters left.`}
          </p>
        </div>
      </form>

      {deleting && (
        <Dialog title="Delete this conversation?" onClose={() => setDeleting(false)}>
          <p className="text-muted text-sm">Its questions and answers will be deleted. Your documents are not affected.</p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setDeleting(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void remove()}>
              Delete
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
