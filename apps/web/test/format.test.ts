import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { AnswerText } from '../components/AnswerText';
import { parseAnswer } from '../lib/format';

const html = (text: string, cites: number[] = []) =>
  renderToStaticMarkup(createElement(AnswerText, { text, cites, onCite: () => {} }));

describe('answer formatter', () => {
  test('never renders links or images', () => {
    const out = html('See [x](http://evil) and ![](http://evil) or <a href="http://evil">y</a> <img src=x> http://evil');
    // No such element: markup in the text is escaped, so it shows as written.
    expect(out).not.toMatch(/<a[\s>]|<img/i);
    expect(out).toContain('[x](http://evil)');
    expect(out).toContain('![](http://evil)');
  });

  test('links inside lists, bold and tables stay text too', () => {
    const out = html('- **[x](http://evil)**\n\n| a |\n|---|\n| ![](http://evil) |');
    expect(out).not.toMatch(/<a[\s>]|<img/i);
  });

  test('paragraphs, bullets, numbers and bold', () => {
    const out = html('First **bold** line.\nSame paragraph.\n\n- one\n- two\n\n3. three\n4. four');
    expect(out).toContain('<strong>bold</strong>');
    expect(out.match(/<p[\s>]/g)).toHaveLength(1);
    expect(out).toMatch(/<ul[^>]*><li>one<\/li><li>two<\/li><\/ul>/);
    expect(out).toMatch(/<ol[^>]*start="3"[^>]*><li>three<\/li><li>four<\/li><\/ol>/);
  });

  test('tables, with citation marks that follow a row kept in its last cell', () => {
    expect(parseAnswer('Prices:\n| Item | Cost |\n| --- | ---: |\n| Pen | 2 | [1]\n| Pad | 3 [2] |')).toEqual([
      { type: 'paragraph', text: 'Prices:' },
      { type: 'table', head: ['Item', 'Cost'], rows: [['Pen', '2 [1]'], ['Pad', '3 [2]']] },
    ]);
  });

  test('a lone pipe line is not a table', () => {
    expect(parseAnswer('a | b')).toEqual([{ type: 'paragraph', text: 'a | b' }]);
  });

  test('only known citation numbers become buttons', () => {
    const out = html('Net 30 [1]. See section [7].', [1]);
    expect(out.match(/<button/g)).toHaveLength(1);
    expect(out).toContain('[7]');
  });

  test('headings become bold lines, and empty input is empty', () => {
    expect(parseAnswer('## Summary')).toEqual([{ type: 'heading', text: 'Summary' }]);
    expect(parseAnswer('  \n ')).toEqual([]);
  });

  test('stays quick on hostile input', () => {
    const started = Date.now();
    parseAnswer(`${'**'.repeat(50_000)}\n${'|'.repeat(100_000)}\n${' '.repeat(100_000)}x`);
    html('['.repeat(100_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
