import type { Citation, MessageDto } from '@cwyd/shared';
import { AnswerText } from './AnswerText';

export const location = (c: Citation) => [c.page !== null && `Page ${c.page}`, c.section].filter(Boolean).join(' · ');

/** The passages behind an answer, each opening its source. */
function Sources({ title, list, onCite }: { title: string; list: Citation[]; onCite: (c: Citation) => void }) {
  return (
    <div className="border-line mt-4 border-t pt-3">
      <h4 className="text-muted mb-2 text-xs font-semibold tracking-wide uppercase">{title}</h4>
      <ul className="space-y-1.5">
        {list.map((c) => (
          <li key={c.n}>
            <button
              type="button"
              className="border-line bg-surface hover:border-accent flex w-full gap-2 rounded-lg border p-2 text-left"
              onClick={() => onCite(c)}
            >
              <span className="chip mt-0.5 shrink-0">{c.n}</span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold break-words">
                  {[c.name, location(c)].filter(Boolean).join(' · ')}
                </span>
                <span className="text-muted line-clamp-2 text-xs break-words">“{c.quote}”</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Each kind of reply looks different at a glance: its own border, heading and symbol.
const LOOKS = {
  answered: { box: 'border-line bg-surface border', icon: '✓', tone: 'text-ok', title: 'Answer, with sources' },
  not_found: { box: 'border-muted border border-dashed', icon: '∅', tone: 'text-muted', title: 'Not in your documents' },
  unreliable: { box: 'border-warn-line bg-warn-soft border-2', icon: '!', tone: 'text-warn', title: 'No reliable answer' },
  redacted: { box: 'bg-sunken', icon: '–', tone: 'text-muted', title: 'Answer removed' },
};

type Props = {
  message: MessageDto;
  onCite: (citation: Citation) => void;
  /** Asks the question behind an out-of-date answer again; absent while that cannot be done. */
  onAskAgain?: () => void;
};

export function Message({ message, onCite, onAskAgain }: Props) {
  if (message.role === 'user') {
    return (
      <div data-question className="flex justify-end">
        <p className="bg-accent text-on-accent max-w-[85%] rounded-2xl rounded-br-md px-4 py-2 text-[0.95rem] break-words whitespace-pre-wrap">
          <span className="sr-only">You asked: </span>
          {message.content}
        </p>
      </div>
    );
  }

  const look = LOOKS[message.status ?? 'unreliable'];
  const outOfDate = message.superseded;
  const cite = (n: number) => {
    const found = message.citations.find((c) => c.n === n);
    if (found) onCite(found);
  };
  return (
    <article className={`rounded-2xl p-4 ${look.box}`}>
      <h3 className={`mb-2 flex flex-wrap items-center gap-2 text-sm font-semibold ${look.tone}`}>
        <span aria-hidden="true" className="grid size-5 place-items-center rounded-full border border-current text-xs">
          {look.icon}
        </span>
        {look.title}
        {outOfDate && <span className="bg-warn-soft text-warn border-warn-line rounded-full border px-2 text-xs">Out of date</span>}
      </h3>
      {outOfDate && (
        <div className="bg-warn-soft text-warn mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm">
          <p>A document this answer used has since been replaced by a newer version.</p>
          {onAskAgain && (
            <button type="button" className="btn" onClick={onAskAgain}>
              Ask again
            </button>
          )}
        </div>
      )}
      {message.status === 'redacted' ? (
        <p className="text-muted text-sm">A document this answer used was deleted, so the answer was deleted with it.</p>
      ) : (
        <div className={outOfDate ? 'text-muted' : ''}>
          <AnswerText text={message.content} cites={message.citations.map((c) => c.n)} onCite={cite} />
        </div>
      )}
      {message.citations.length > 0 && <Sources title="Sources" list={message.citations} onCite={onCite} />}
      {message.passages.length > 0 && (
        <Sources title="Closest passages, to read yourself" list={message.passages} onCite={onCite} />
      )}
      {message.notice && <p className="text-muted mt-3 text-xs break-words">Note: {message.notice}</p>}
    </article>
  );
}
