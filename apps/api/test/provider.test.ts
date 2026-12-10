// Which model provider is used, and what the user is told about it.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import { createLlm } from '../src/llm/index.js';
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

  const source = { blocks: ['x'], name: 'a', page: null, section: null } as unknown as Source;
  const ask = (env: NodeJS.ProcessEnv) =>
    createLlm(loadConfig(env)).draft('q', [source], null, new AbortController().signal);

  test('with no key, the error names both settings', async () => {
    await expect(ask({})).rejects.toMatchObject({ code: 'missing_key', message: expect.stringMatching(/ANTHROPIC_API_KEY.*GEMINI_API_KEY/) });
    await expect(createLlm(loadConfig({})).rewrite([], 'q', new AbortController().signal)).rejects.toMatchObject({ code: 'missing_key' });
  });

  test('a chosen provider with no key names its own setting', async () => {
    await expect(ask({ LLM_PROVIDER: 'anthropic' })).rejects.toMatchObject({ message: expect.stringMatching(/ANTHROPIC_API_KEY/) });
    await expect(ask({ LLM_PROVIDER: 'gemini' })).rejects.toMatchObject({ message: expect.stringMatching(/GEMINI_API_KEY/) });
  });

  test('start-up warns about the free tier only when Gemini is used', async () => {
    const url = new URL('../../../scripts/provider-warning.mjs', import.meta.url).href;
    const { geminiWarning } = (await import(url)) as { geminiWarning: (env: NodeJS.ProcessEnv) => string | null };
    for (const env of [{}, keys, { ANTHROPIC_API_KEY: 'a' }, { GEMINI_API_KEY: 'g' }, { ...keys, LLM_PROVIDER: 'gemini' }, { GEMINI_API_KEY: 'g', LLM_PROVIDER: 'anthropic' }]) {
      // The script cannot import the TypeScript config, so the two are held together here.
      expect(Boolean(geminiWarning(env))).toBe(loadConfig(env).llmProvider === 'gemini');
    }
    const warning = geminiWarning({ GEMINI_API_KEY: 'g' })!;
    expect(warning).toMatch(/improve/i);
    expect(warning).toMatch(/human reviewers/i);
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

  test('otherwise the reply is unchanged', async () => {
    const body = await me(keys, 'a@example.com');
    expect(body).toEqual({ id: body.id, email: 'a@example.com' });
  });
});
