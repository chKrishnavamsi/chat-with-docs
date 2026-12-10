// Renders an answer as React text. No HTML from the answer is ever interpreted, and there are no
// links or images, so nothing in a document can make the page send anything anywhere.
import { Fragment, type ReactNode } from 'react';
import { parseAnswer, parseInline, type Inline } from '../lib/format';

type Props = { text: string; cites: number[]; onCite: (n: number) => void };

export function AnswerText({ text, cites, onCite }: Props) {
  const nodes = (parts: Inline[]): ReactNode =>
    parts.map((part, i) => {
      if (part.type === 'text') return <Fragment key={i}>{part.text}</Fragment>;
      if (part.type === 'bold') return <strong key={i}>{nodes(part.children)}</strong>;
      if (!cites.includes(part.n)) return <Fragment key={i}>[{part.n}]</Fragment>;
      return (
        <button key={i} type="button" className="chip" aria-label={`Show source ${part.n}`} onClick={() => onCite(part.n)}>
          {part.n}
        </button>
      );
    });
  const inline = (value: string) => nodes(parseInline(value));

  return (
    <div className="answer">
      {parseAnswer(text).map((block, i) => {
        switch (block.type) {
          case 'paragraph':
            return <p key={i}>{inline(block.text)}</p>;
          case 'heading':
            return (
              <p key={i} className="font-semibold">
                {inline(block.text)}
              </p>
            );
          case 'ul':
            return (
              <ul key={i}>
                {block.items.map((item, j) => (
                  <li key={j}>{inline(item)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={i} start={block.start}>
                {block.items.map((item, j) => (
                  <li key={j}>{inline(item)}</li>
                ))}
              </ol>
            );
          case 'table':
            return (
              <div key={i} className="table-scroll" tabIndex={0} role="region" aria-label="Table">
                <table>
                  <thead>
                    <tr>
                      {block.head.map((cell, j) => (
                        <th key={j} scope="col">
                          {inline(cell)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((cells, j) => (
                      <tr key={j}>
                        {cells.map((cell, k) => (
                          <td key={k}>{inline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
}
