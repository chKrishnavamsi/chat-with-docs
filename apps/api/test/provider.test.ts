// Which model provider is used, and what the user is told about it.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import { createLlm, providerKey } from '../src/llm/index.js';
import type { Source } from '../src/retrieval/search.js';

const keys = { ANTHROPIC_API_KEY: 'a-not-real', GEMINI_API_KEY: 'g-not-real' };

describe('provider choice', () => {
  test.each([
    [keys, 'anthropic'],
    [{ ANTHROPIC_API_KEY: 'a' }, 'anthropic'],
    [{ GEMINI_API_KEY: 'g' }, 'gemini'],
    [{ ...keys, LLM_PROVIDER: 'gemini' }, 'gemini'],
    [{ GEMINI_API_KEY: 'g', LLM_PROVIDER: 'anthropic' }, 'anthropic'],
    [{ ...keys, LLM_PROVIDER: '' }, 'anthropic'],
    [{ GROQ_API_KEY: 'q' }, 'groq'],
    [{ GROQ_API_KEY: 'q', GEMINI_API_KEY: 'g' }, 'groq'],
    [{ ...keys, GROQ_API_KEY: 'q' }, 'anthropic'],
    [{ ...keys, GROQ_API_KEY: 'q', LLM_PROVIDER: 'groq' }, 'groq'],
    [{ GROQ_API_KEY: 'q', GEMINI_API_KEY: 'g', LLM_PROVIDER: 'gemini' }, 'gemini'],
    [{}, null],
  ])('%j uses %s', (env, provider) => {
    expect(loadConfig(env).llmProvider).toBe(provider);
  });

  test('an unknown provider is rejected, not guessed at', () => {
    expect(() => loadConfig({ LLM_PROVIDER: 'openai' })).toThrow(/LLM_PROVIDER/);
  });

  test('the Gemini models have defaults and can be changed', () => {
    expect(loadConfig({})).toMatchObject({
      geminiDraftModel: 'gemini-3.8-flash',
      geminiApproverModel: 'gemini-4-hydrogen',
      geminiRewriteModel: 'gemini-3.5-flash-lite',
    });
    expect(
      loadConfig({ GEMINI_DRAFT_MODEL: 'a', GEMINI_APPROVER_MODEL: 'b', GEMINI_REWRITE_MODEL: 'c' }),
    ).toMatchObject({ geminiDraftModel: 'a', geminiApproverModel: 'b', geminiRewriteModel: 'c' });
  });

  test('the Groq models and budget have defaults and can be changed', () => {
    expect(loadConfig({})).toMatchObject({
      groqDraftModel: 'openai/gpt-oss-120b',
      groqApproverModel: 'qwen/qwen3.8-27b',
      groqRewriteModel: 'openai/gpt-oss-20b',
      groqMaxInputTokens: 5000,
    });
    const env = { GROQ_DRAFT_MODEL: 'a', GROQ_APPROVER_MODEL: 'b', GROQ_REWRITE_MODEL: 'c', GROQ_MAX_INPUT_TOKENS: '9000' };
    expect(loadConfig(env)).toMatchObject({ groqDraftModel: 'a', groqApproverModel: 'b', groqRewriteModel: 'c', groqMaxInputTokens: 9000 });
  });

  test('the key in use is the chosen provider’s', () => {
    const env = { ...keys, GROQ_API_KEY: 'q-not-real' };
    expect(providerKey(loadConfig(env))).toEqual({ name: 'ANTHROPIC_API_KEY', value: 'a-not-real' });
    expect(providerKey(loadConfig({ ...env, LLM_PROVIDER: 'gemini' }))).toEqual({ name: 'GEMINI_API_KEY', value: 'g-not-real' });
    expect(providerKey(loadConfig({ ...env, LLM_PROVIDER: 'groq' }))).toEqual({ name: 'GROQ_API_KEY', value: 'q-not-real' });
    expect(providerKey(loadConfig({}))).toEqual({ name: 'ANTHROPIC_API_KEY, GROQ_API_KEY or GEMINI_API_KEY', value: undefined });
  });

  const source = { blocks: ['x'], name: 'a', page: null, section: null } as unknown as Source;
  const ask = (env: NodeJS.ProcessEnv) =>
    createLlm(loadConfig(env)).draft('q', [source], null, new AbortController().signal);

  test('with no key, the error names both settings', async () => {
    await expect(ask({})).rejects.toMatchObject({ code: 'missing_key', message: expect.stringMatching(/ANTHROPIC_API_KEY.*GROQ_API_KEY.*GEMINI_API_KEY/) });
    await expect(createLlm(loadConfig({})).rewrite([], 'q', new AbortController().signal)).rejects.toMatchObject({ code: 'missing_key' });
  });

  test('a chosen provider with no key names its own setting', async () => {
    await expect(ask({ LLM_PROVIDER: 'anthropic' })).rejects.toMatchObject({ message: expect.stringMatching(/ANTHROPIC_API_KEY/) });
    await expect(ask({ LLM_PROVIDER: 'gemini' })).rejects.toMatchObject({ message: expect.stringMatching(/GEMINI_API_KEY/) });
    await expect(ask({ LLM_PROVIDER: 'groq' })).rejects.toMatchObject({ message: expect.stringMatching(/GROQ_API_KEY/) });
  });

  test('start-up says where data goes on a free provider, as the config chooses it', async () => {
    const url = new URL('../../../scripts/provider-warning.mjs', import.meta.url).href;
    const { providerWarning } = (await import(url)) as { providerWarning: (env: NodeJS.ProcessEnv) => string | null };
    const q = { GROQ_API_KEY: 'q' };
    const envs = [
      {}, keys, { ANTHROPIC_API_KEY: 'a' }, { GEMINI_API_KEY: 'g' }, q, { ...keys, ...q }, { ...q, GEMINI_API_KEY: 'g' },
      { ...keys, LLM_PROVIDER: 'gemini' }, { ...q, LLM_PROVIDER: 'anthropic' }, { ...keys, ...q, LLM_PROVIDER: 'groq' },
    ];
    for (const env of envs) {
      // The script cannot import the TypeScript config, so the two are held together here.
      const provider = loadConfig(env).llmProvider;
      const warning = providerWarning(env);
      expect(Boolean(warning)).toBe(provider === 'gemini' || provider === 'groq');
      if (warning) expect(warning).toContain(provider === 'groq' ? 'Groq' : 'Google Gemini');
    }
    const gemini = providerWarning({ GEMINI_API_KEY: 'g' })!;
    expect(gemini).toMatch(/improve/i);
    expect(gemini).toMatch(/human reviewers/i);
    const groq = providerWarning(q)!;
    expect(groq).toMatch(/may be logged/i);
    expect(groq).not.toMatch(/train/i);
  });
});

describe('what the web app is told', () => {
  let db: Db;
  beforeAll(async () => {
    db = await createDb({});
  }, 60_000);
  afterAll(async () => {
    await db.close();
  });

  async function me(env: NodeJS.ProcessEnv, email: string) {
    const app = createApp({ db, config: loadConfig(env) });
    const signup = await request(app).post('/api/auth/signup').send({ email, password: 'correct horse battery' });
    const cookie = (signup.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    return (await request(app).get('/api/auth/me').set('Cookie', cookie)).body;
  }

  test('a signed-in user learns that Gemini is used, and nothing about keys', async () => {
    const body = await me({ GEMINI_API_KEY: 'g-not-real' }, 'g@example.com');
    expect(body).toEqual({ id: body.id, email: 'g@example.com', llmProvider: 'gemini' });
  });

  test('and that Groq is used', async () => {
    const body = await me({ GROQ_API_KEY: 'q-not-real' }, 'q@example.com');
    expect(body).toEqual({ id: body.id, email: 'q@example.com', llmProvider: 'groq' });
  });

  test('otherwise the reply is unchanged', async () => {
    const body = await me(keys, 'a@example.com');
    expect(body).toEqual({ id: body.id, email: 'a@example.com' });
  });
});
