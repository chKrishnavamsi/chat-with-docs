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

export type UserDto = { id: string; email: string };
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
