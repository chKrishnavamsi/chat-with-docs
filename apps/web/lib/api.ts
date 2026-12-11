// The API as the web app sees it. Every failure is an ApiFailure with a message fit to show.
import type { ApiError, DocumentDto, MessageDto, Stage } from '@cwyd/shared';
import { sseParser } from './sse';

export class ApiFailure extends Error {
  override name = 'ApiFailure';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly documentId?: string,
    /** Seconds the server asked us to wait. */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

const OFFLINE = 'Could not reach the server. Check your connection and try again.';
const LOST = 'The connection was lost before the answer arrived. Check the conversation again in a moment.';

async function send(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiFailure(0, 'network', OFFLINE);
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as ApiError | null;
  const error = body?.error;
  const failure = new ApiFailure(
    response.status,
    error?.code ?? 'server',
    error?.message ?? 'The server had a problem. Please try again.',
    error?.documentId,
    Number(response.headers.get('Retry-After')) || undefined,
  );
  // The session is gone: nothing on this page can work any more.
  if (failure.code === 'unauthenticated' && typeof window !== 'undefined' && !window.location.pathname.startsWith('/sign-')) {
    window.location.replace('/sign-in');
  }
  throw failure;
}

export async function api<T = void>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await send(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return (response.status === 204 ? undefined : await response.json()) as T;
}

type Sleep = (ms: number) => Promise<unknown>;
const wait: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** With the server's five seconds between tries, about two minutes. */
const BUSY_RETRIES = 24;

/** Sends a file, waiting its turn while the server is busy with other uploads. */
async function upload(path: string, form: FormData, sleep: Sleep): Promise<DocumentDto> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await send(path, { method: 'POST', body: form });
      return (await response.json()) as DocumentDto;
    } catch (error) {
      if (!(error instanceof ApiFailure) || error.code !== 'too_many_uploads' || attempt >= BUSY_RETRIES) throw error;
      await sleep((error.retryAfter ?? 5) * 1000);
    }
  }
}

export function uploadDocument(file: File, onConflict?: 'replace' | 'keep', sleep: Sleep = wait): Promise<DocumentDto> {
  const form = new FormData();
  if (onConflict) form.set('onConflict', onConflict);
  form.set('file', file);
  return upload('/api/documents', form, sleep);
}

export function uploadVersion(documentId: string, file: File, sleep: Sleep = wait): Promise<DocumentDto> {
  const form = new FormData();
  form.set('file', file);
  return upload(`/api/documents/${documentId}/versions`, form, sleep);
}

/** Asks a question, reporting progress, and resolves with the saved answer. An empty documentId means all files. */
export async function askQuestion(
  conversationId: string,
  question: string,
  onStage: (stage: Stage) => void,
  documentId = '',
): Promise<MessageDto> {
  const response = await send(`/api/conversations/${conversationId}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, documentId: documentId || undefined }),
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const push = sseParser();
  let message: MessageDto | undefined;
  // Read to the end, so that the browser does not abort a stream the server is still closing.
  for (;;) {
    const next = await reader.read().catch(() => ({ done: true, value: undefined }));
    if (next.done) {
      if (message) return message;
      throw new ApiFailure(0, 'connection_lost', LOST);
    }
    for (const { event, data } of push(next.value!)) {
      const payload = JSON.parse(data);
      if (event === 'stage') onStage(payload.stage);
      else if (event === 'done') message = payload as MessageDto;
      else if (event === 'error') throw new ApiFailure(200, payload.code, payload.message);
    }
  }
}
