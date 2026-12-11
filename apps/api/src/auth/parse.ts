import { HttpError } from './middleware.js';

type Schema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } };
};

/** The request body as the schema reads it, or a 400 with its first complaint. */
export function parse<T>(schema: Schema<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new HttpError(400, 'invalid_input', result.error.issues[0]!.message);
  return result.data;
}
