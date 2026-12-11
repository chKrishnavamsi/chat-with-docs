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

/** The named provider, or else whichever key is set, Anthropic, then Groq, then Gemini. */
function llmProvider(env: NodeJS.ProcessEnv): 'anthropic' | 'gemini' | 'groq' | null {
  const named = env.LLM_PROVIDER;
  if (named === 'anthropic' || named === 'gemini' || named === 'groq') return named;
  if (named) throw new Error('LLM_PROVIDER must be anthropic, gemini or groq.');
  if (env.ANTHROPIC_API_KEY) return 'anthropic';
  if (env.GROQ_API_KEY) return 'groq';
  return env.GEMINI_API_KEY ? 'gemini' : null;
}

const SMTP_SETTINGS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];

class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * Null when no SMTP setting is filled in, which leaves email verification off. A half-filled setup
 * is an error, never a quiet "off". The messages name settings and never their values.
 */
function smtpSettings(env: NodeJS.ProcessEnv, port: number) {
  if (!SMTP_SETTINGS.some((name) => env[name])) return null;
  const missing = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].filter((name) => !env[name]);
  if (missing.length) {
    throw new ConfigError(
      `Email verification is only partly set up: ${missing.join(', ')} missing. ` +
        'Fill them in, or empty every SMTP_ setting to run without verification.',
    );
  }
  const from = env.SMTP_FROM || env.SMTP_USER!;
  if (!from.includes('@')) throw new ConfigError('SMTP_FROM must be set to an email address, because SMTP_USER is not one.');
  return { host: env.SMTP_HOST!, port, user: env.SMTP_USER!, pass: env.SMTP_PASS!, from };
}

/** The environment without any SMTP setting, for scripts that sign up their own account. */
export function withoutSmtp(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SMTP_SETTINGS.includes(name)));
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
    groqApiKey: env.GROQ_API_KEY || undefined,
    draftModel: env.DRAFT_MODEL || 'claude-sonnet-5-5',
    approverModel: env.APPROVER_MODEL || 'claude-opus-5-5',
    rewriteModel: env.REWRITE_MODEL || 'claude-haiku-5-5',
    geminiDraftModel: env.GEMINI_DRAFT_MODEL || 'gemini-3.8-flash',
    geminiApproverModel: env.GEMINI_APPROVER_MODEL || 'gemini-4-hydrogen',
    geminiRewriteModel: env.GEMINI_REWRITE_MODEL || 'gemini-3.5-flash-lite',
    // Different models, because Groq counts its per-minute token limit for each one.
    groqDraftModel: env.GROQ_DRAFT_MODEL || 'openai/gpt-oss-120b',
    groqApproverModel: env.GROQ_APPROVER_MODEL || 'qwen/qwen3.8-27b',
    groqRewriteModel: env.GROQ_REWRITE_MODEL || 'openai/gpt-oss-20b',
    // The estimated size of one request. With the reply it has to stay under 8,000 a minute.
    groqMaxInputTokens: positive('GROQ_MAX_INPUT_TOKENS', 5000),
    maxBytes: positive('MAX_BYTES', 25 * 1024 * 1024),
    maxPages: positive('MAX_PAGES', 500),
    maxDocsPerUser: positive('MAX_DOCS_PER_USER', 50),
    maxQuestionsPerUserDay: positive('MAX_QUESTIONS_PER_USER_DAY', 50),
    maxQuestionsGlobalDay: positive('MAX_QUESTIONS_GLOBAL_DAY', 500),
    // The free tiers get longer: Gemini took up to 52 s, and Groq's limits are waited out.
    answerTimeoutMs: positive('ANSWER_TIMEOUT_MS', ['gemini', 'groq'].includes(llmProvider(env) ?? '') ? 120_000 : 60_000),
    smtp: smtpSettings(env, positive('SMTP_PORT', 587)),
    maxMailsPerDay: positive('MAX_MAILS_PER_DAY', 200),
    trustProxy: trustProxy(env.TRUST_PROXY),
    secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === 'true' : env.NODE_ENV === 'production',
  };
}

export type Config = ReturnType<typeof loadConfig>;

export const config: Config = loadConfig(process.env);
