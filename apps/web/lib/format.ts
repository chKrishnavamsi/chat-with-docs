// The only formatting answers get: paragraphs, headings, lists, tables, bold and citation marks.
// Anything else, links and images included, stays as the text it is. Input may be hostile, so
// every pattern here is linear.

export type Block =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; start: number; items: string[] }
  | { type: 'table'; head: string[]; rows: string[][] };

export type Inline = { type: 'text'; text: string } | { type: 'bold'; children: Inline[] } | { type: 'cite'; n: number };

const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^[-*•]\s+(.*)$/;
const NUMBERED = /^(\d{1,9})[.)]\s+(.*)$/;
const MARK_AT_END = /\[\d{1,4}\]$/;
const RULE_CELL = /^:?-+:?$/;

/** A table line's cells, and the citation marks that follow its closing pipe. */
function row(line: string): { cells: string[]; marks: string } {
  let rest = line.trim();
  let marks = '';
  for (let mark = MARK_AT_END.exec(rest); mark; mark = MARK_AT_END.exec(rest)) {
    marks = ` ${mark[0]}${marks}`;
    rest = rest.slice(0, mark.index).trimEnd();
  }
  // Marks belong outside only when they come after a closing pipe.
  if (!rest.endsWith('|')) {
    rest = `${rest}${marks}`;
    marks = '';
  }
  if (rest.startsWith('|')) rest = rest.slice(1);
  if (rest.endsWith('|')) rest = rest.slice(0, -1);
  return { cells: rest.split('|').map((cell) => cell.trim()), marks };
}

const isRule = (line: string | undefined) =>
  line !== undefined && line.includes('|') && row(line).cells.every((cell) => RULE_CELL.test(cell));

export function parseAnswer(source: string): Block[] {
  const lines = source.split('\n').map((line) => line.trim());
  const blocks: Block[] = [];
  /** The block the next line may continue; a blank line ends it. */
  let open: Block | null = null;
  const start = (block: Block) => {
    blocks.push(block);
    open = block;
    return block;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) {
      open = null;
      continue;
    }
    if (line.includes('|') && isRule(lines[i + 1])) {
      const head = row(line).cells;
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|'); i++) {
        const { cells, marks } = row(lines[i]!);
        if (marks) cells[cells.length - 1] += marks;
        rows.push(cells);
      }
      i--;
      blocks.push({ type: 'table', head, rows });
      open = null;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', text: heading[1]! });
      open = null;
      continue;
    }
    const current = open as Block | null;
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet) {
      const list = current?.type === 'ul' ? current : (start({ type: 'ul', items: [] }) as Extract<Block, { type: 'ul' }>);
      list.items.push(bullet[1]!);
    } else if (numbered) {
      const list =
        current?.type === 'ol'
          ? current
          : (start({ type: 'ol', start: Number(numbered[1]), items: [] }) as Extract<Block, { type: 'ol' }>);
      list.items.push(numbered[2]!);
    } else if (current?.type === 'paragraph') {
      current.text += `\n${line}`;
    } else if (current?.type === 'ul' || current?.type === 'ol') {
      current.items[current.items.length - 1] += `\n${line}`;
    } else {
      start({ type: 'paragraph', text: line });
    }
  }
  return blocks;
}

const INLINE = /(\*\*[^*]+\*\*|\[\d{1,4}\])/;

export function parseInline(text: string): Inline[] {
  // With a capturing group, split puts the matches at the odd indexes.
  return text.split(INLINE).flatMap((part, i): Inline[] => {
    if (!part) return [];
    if (i % 2 === 0) return [{ type: 'text', text: part }];
    if (part.startsWith('**')) return [{ type: 'bold', children: parseInline(part.slice(2, -2)) }];
    return [{ type: 'cite', n: Number(part.slice(1, -1)) }];
  });
}
