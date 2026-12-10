import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Paths are relative to this, not the working directory: npm runs workspace scripts in apps/api.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Reads settings from the environment. Load .env with node's --env-file-if-exists flag. */
export function loadConfig(env: NodeJS.ProcessEnv) {
  const positive = (name: string, fallback: number): number => {
    const raw = env[name];
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number.`);
    return value;
  };
  return {
    port: positive('PORT', 4000),
    dataDir: path.resolve(repoRoot, env.DATA_DIR || 'data'),
    databaseUrl: env.DATABASE_URL || undefined,
    appDatabaseUrl: env.APP_DATABASE_URL || undefined,
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    draftModel: env.DRAFT_MODEL || 'claude-sonnet-5-5',
    approverModel: env.APPROVER_MODEL || 'claude-opus-5-5',
    rewriteModel: env.REWRITE_MODEL || 'claude-haiku-5-5',
    maxBytes: positive('MAX_BYTES', 25 * 1024 * 1024),
    maxPages: positive('MAX_PAGES', 500),
    maxDocsPerUser: positive('MAX_DOCS_PER_USER', 50),
    maxQuestionsPerUserDay: positive('MAX_QUESTIONS_PER_USER_DAY', 50),
    maxQuestionsGlobalDay: positive('MAX_QUESTIONS_GLOBAL_DAY', 500),
    answerTimeoutMs: positive('ANSWER_TIMEOUT_MS', 60_000),
    secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === 'true' : env.NODE_ENV === 'production',
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config: Config = loadConfig(process.env);
