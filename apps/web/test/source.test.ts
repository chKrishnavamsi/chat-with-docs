import type { Citation, DocumentDto, MessageDto } from '@cwyd/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { Message } from '../components/Message';
import { SourceViewer } from '../components/SourceViewer';

const citation: Citation = {
  n: 1,
  documentId: 'd1',
  version: 1,
  name: 'salaries.txt',
  kind: 'txt',
  page: 3,
  section: 'Secret heading',
  charStart: 0,
  charEnd: 10,
  quote: 'Secret quoted words',
};
const document = { id: 'd1', version: 1 } as DocumentDto;

const viewer = (documents: DocumentDto[] | null) =>
  renderToStaticMarkup(createElement(SourceViewer, { citation, documents, onClose: () => {} }));

describe('source viewer', () => {
  test('shows nothing taken from a deleted document', () => {
    const out = viewer([]);
    expect(out).toContain('This document was deleted, along with what was quoted from it');
    expect(out).not.toMatch(/Secret|salaries|blockquote/);
    expect(out).toContain('Close');
  });

  test('keeps the quote of a replaced version', () => {
    const out = viewer([{ ...document, version: 2 }]);
    expect(out).toContain('Secret quoted words');
    expect(out).toContain('now at version 2');
  });

  test('shows no quote until it knows the document still exists', () => {
    expect(viewer(null)).not.toContain('Secret');
  });
});

describe('an out-of-date message', () => {
  const message = (status: MessageDto['status']): MessageDto => ({
    id: 'm1',
    role: 'assistant',
    status,
    content: 'Text.',
    citations: [],
    passages: [],
    notice: null,
    superseded: true,
    createdAt: '',
  });

  test.each([
    ['answered', 'Answer, with sources'],
    ['not_found', 'Not in your documents'],
    ['unreliable', 'No reliable answer'],
  ] as const)('keeps saying it was %s', (status, title) => {
    const out = renderToStaticMarkup(createElement(Message, { message: message(status), onCite: () => {} }));
    expect(out).toContain(title);
    expect(out).toContain('Out of date');
  });
});
