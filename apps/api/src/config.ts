import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Paths are relative to this, not the working directory: npm runs workspace scripts in apps/api.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Express's "trust proxy": a hop count, a switch, or names and subnets such as "loopback". */
function trustProxy(raw: string | undefined): boolean | number | string {
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

/** The named provider, or else whichever key is set, Anthropic first. */
function llmProvider(env: NodeJS.ProcessEnv): 'anthropic' | 'gemini' | null {
  const named = env.LLM_PROVIDER;
  if (named === 'anthropic' || named === 'gemini') return named;
  if (named) throw new Error('LLM_PROVIDER must be anthropic or gemini.');
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  return env.GEMINI_API_KEY ? 'gemini' : null;
}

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
    // This machine only unless asked: anyone who can reach the server can sign up and spend the key.
    host: env.HOST || '127.0.0.1',
    dataDir: path.resolve(repoRoot, env.DATA_DIR || 'data'),
    databaseUrl: env.DATABASE_URL || undefined,
    appDatabaseUrl: env.APP_DATABASE_URL || undefined,
    llmProvider: llmProvider(env),
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    geminiApiKey: env.GEMINI_API_KEY || undefined,
    draftModel: env.DRAFT_MODEL || 'claude-sonnet-5-5',
    approverModel: env.APPROVER_MODEL || 'claude-opus-5-5',
    rewriteModel: env.REWRITE_MODEL || 'claude-haiku-5-5',
    geminiDraftModel: env.GEMINI_DRAFT_MODEL || 'gemini-3.8-flash',
    geminiApproverModel: env.GEMINI_APPROVER_MODEL || 'gemini-4-hydrogen',
    geminiRewriteModel: env.GEMINI_REWRITE_MODEL || 'gemini-3.5-flash-lite',
    maxBytes: positive('MAX_BYTES', 25 * 1024 * 1024),
    maxPages: positive('MAX_PAGES', 500),
    maxDocsPerUser: positive('MAX_DOCS_PER_USER', 50),
    maxQuestionsPerUserDay: positive('MAX_QUESTIONS_PER_USER_DAY', 50),
    maxQuestionsGlobalDay: positive('MAX_QUESTIONS_GLOBAL_DAY', 500),
    answerTimeoutMs: // Gemini's free tier took up to 52 s on the sample questions, so it gets longer.
    answerTimeoutMs: positive('ANSWER_TIMEOUT_MS', llmProvider(env) === 'gemini' ? 120_000 : 60_000),
    trustProxy: trustProxy(env.TRUST_PROXY),
    secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === 'true' : env.NODE_ENV === 'production',
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config: Config = loadConfig(process.env);
