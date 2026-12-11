// API types and zod request schemas shared by the API and the web app.
import { z } from 'zod';

export const MIN_PASSWORD_LENGTH = 10;

const email = z.string({ error: 'Enter your email address.' }).trim().toLowerCase().max(254, 'That email address is too long.');
// The cap bounds the work an anonymous request can ask for.
const password = z.string({ error: 'Enter your password.' }).max(200, 'Use at most 200 characters for the password.');

export const signupSchema = z.object({
  email: email.pipe(z.email('Enter a valid email address.')),
  password: password.min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters for the password.`),
});
/** Sign-in does not apply the sign-up rules: anything that does not match is simply wrong. */
export const loginSchema = z.object({ email, password });
export const deleteAccountSchema = z.object({ password });

// With email verification on, sign-up answers with this instead of a user.
export type PendingSignupDto = {
  /** Proves this browser started the sign-up; sent back with the code. */
  pending: string;
  /** Seconds until another code may be asked for. */
  resendAfter: number;
};
const START_AGAIN = 'Start the sign-up again.';
const pending = z.string({ error: START_AGAIN }).min(1, START_AGAIN).max(100, START_AGAIN);
const ENTER_CODE = 'Enter the 6-digit code.';
export const resendSchema = z.object({ pending });
export const verifySchema = z.object({
  pending,
  code: z
    .string({ error: ENTER_CODE })
    .max(20, ENTER_CODE)
    .transform((value) => value.replace(/\s/g, ''))
    .pipe(z.string().regex(/^\d{6}$/, ENTER_CODE)),
});

export type UserDto = {
  id: string;
  email: string;
  /** Sent by /api/auth/me only when answers come from Gemini, so that the user can be warned. */
  llmProvider?: 'gemini' | 'groq';
};
export type ApiError = { error: { code: string; message: string; documentId?: string } };

export type DocumentDto = {
  id: string;
  name: string;
  kind: 'pdf' | 'docx' | 'txt' | 'md';
  version: number;
  status: 'processing' | 'ready' | 'failed';
  /** Why processing failed, in words meant for the user. */
  error: string | null;
  pages: number | null;
  /** PDF pages with no text to read, usually scans. */
  unreadablePages: number[];
  size: number;
  updatedAt: string;
};
/** One passage of a document's extracted text. */
export type ChunkDto = { page: number | null; section: string | null; charStart: number; charEnd: number; text: string };

/** One cited passage, or one passage shown to read directly. */
export type Citation = {
  /** Shown as [n] in the answer. */
  n: number;
  documentId: string;
  version: number;
  name: string;
  kind: DocumentDto['kind'];
  page: number | null;
  section: string | null;
  charStart: number;
  charEnd: number;
  /** Text taken verbatim from the document. */
  quote: string;
};

export type MessageStatus = 'answered' | 'not_found' | 'unreliable' | 'redacted';

export type MessageDto = {
  id: string;
  role: 'user' | 'assistant';
  /** Null for the user's own questions. */
  status: MessageStatus | null;
  content: string;
  citations: Citation[];
  /** For an answer that could not be given reliably: the closest passages, to read directly. */
  passages: Citation[];
  /** Files that were not searched, because they were still processing or had failed. */
  notice: string | null;
  /** A document it used has since been replaced by a newer version. */
  superseded: boolean;
  createdAt: string;
};

export type ConversationDto = { id: string; title: string; createdAt: string };

/** Progress of an answer, sent while it is being prepared. */
export type Stage = 'searching' | 'drafting' | 'checking' | 'revising';

export const MAX_QUESTION_LENGTH = 2000;
export const askSchema = z.object({
  question: z
    .string({ error: 'Type a question.' })
    .trim()
    .min(1, 'Type a question.')
    .max(MAX_QUESTION_LENGTH, `Questions can be at most ${MAX_QUESTION_LENGTH} characters.`),
  /** Search only this document. Absent: all of the user's documents. */
  documentId: z.guid('Choose one of your files.').optional(),
});
