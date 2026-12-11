import type { UserDto } from '@cwyd/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ProviderNotice } from '../components/ProviderNotice';

const notice = (user: UserDto) => renderToStaticMarkup(createElement(ProviderNotice, { user }));
const user = { id: 'u1', email: 'a@example.com' };

describe('free tier notice', () => {
  test('says what Google may do with what is sent, when Gemini is used', () => {
    const out = notice({ ...user, llmProvider: 'gemini' });
    expect(out).toMatch(/Google Gemini/);
    expect(out).toMatch(/improve its products/);
    expect(out).toMatch(/people may read/);
  });

  test('says where data goes when Groq is used, claiming nothing about training', () => {
    const out = notice({ ...user, llmProvider: 'groq' });
    expect(out).toMatch(/sent to Groq/);
    expect(out).toMatch(/may be logged/);
    expect(out).not.toMatch(/Gemini|train|improve/);
  });

  test('is absent otherwise', () => {
    expect(notice(user)).toBe('');
  });
});
