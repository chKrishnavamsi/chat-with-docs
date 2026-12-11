import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

describe('config', () => {
  test('defaults work with an empty environment', () => {
    expect(loadConfig({})).toEqual({
      port: 4000,
      host: '127.0.0.1',
      dataDir: path.join(root, 'data'),
      databaseUrl: undefined,
      appDatabaseUrl: undefined,
      llmProvider: null,
      anthropicApiKey: undefined,
      geminiApiKey: undefined,
      groqApiKey: undefined,
      draftModel: 'claude-sonnet-5-5',
      approverModel: 'claude-opus-5-5',
      rewriteModel: 'claude-haiku-5-5',
      geminiDraftModel: 'gemini-3.8-flash',
      geminiApproverModel: 'gemini-4-hydrogen',
      geminiRewriteModel: 'gemini-3.5-flash-lite',
      groqDraftModel: 'openai/gpt-oss-120b',
      groqApproverModel: 'qwen/qwen3.8-27b',
      groqRewriteModel: 'openai/gpt-oss-20b',
      groqMaxInputTokens: 5000,
      maxBytes: 25 * 1024 * 1024,
      maxPages: 500,
      maxDocsPerUser: 50,
      maxQuestionsPerUserDay: 50,
      maxQuestionsGlobalDay: 500,
      answerTimeoutMs: 60_000,
      secureCookies: false,
      trustProxy: false,
      smtp: null,
      maxMailsPerDay: 200,
    });
  });

  test('environment variables override, and blank ones count as unset', () => {
    const config = loadConfig({
      PORT: '8080',
      MAX_PAGES: '10',
      DRAFT_MODEL: 'other',
      APPROVER_MODEL: '',
      ANTHROPIC_API_KEY: '',
      NODE_ENV: 'production',
    });
    expect(config).toMatchObject({
      port: 8080,
      maxPages: 10,
      draftModel: 'other',
      approverModel: 'claude-opus-5-5',
      anthropicApiKey: undefined,
      secureCookies: true,
    });
    expect(loadConfig({ NODE_ENV: 'production', SECURE_COOKIES: 'false' }).secureCookies).toBe(false);
  });

  test('a relative DATA_DIR is resolved from the repository root, not the working directory', () => {
    expect(loadConfig({ DATA_DIR: './elsewhere' }).dataDir).toBe(path.join(root, 'elsewhere'));
  });

  test('HOST opens the server beyond this machine only when set', () => {
    expect(loadConfig({ HOST: '' }).host).toBe('127.0.0.1');
    expect(loadConfig({ HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
  });

  test.each([
    ['', false],
    ['false', false],
    ['true', true],
    ['1', 1],
    ['loopback', 'loopback'],
  ])('TRUST_PROXY=%j', (value, expected) => {
    expect(loadConfig({ TRUST_PROXY: value }).trustProxy).toBe(expected);
  });

  // A typo must not silently switch a spending limit off.
  test.each(['abc', '-1', '1.5', '0'])('rejects the limit %s', (value) => {
    expect(() => loadConfig({ MAX_QUESTIONS_GLOBAL_DAY: value })).toThrow(/MAX_QUESTIONS_GLOBAL_DAY/);
  });
});

test('Gemini gets longer to answer, and a set limit wins on either provider', () => {
  expect(loadConfig({ GEMINI_API_KEY: 'not-real' }).answerTimeoutMs).toBe(120_000);
  expect(loadConfig({ ANTHROPIC_API_KEY: 'not-real' }).answerTimeoutMs).toBe(60_000);
  expect(loadConfig({ GEMINI_API_KEY: 'not-real', ANSWER_TIMEOUT_MS: '45000' }).answerTimeoutMs).toBe(45_000);
});
