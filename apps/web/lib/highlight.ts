export type Range = { index: number; start: number; end: number };

const SPACE = /\s/;

/**
 * Where a quote is in consecutive passages of a document, one range for each passage it touches.
 * Runs of whitespace, including the breaks between passages, match each other. The passage at
 * `preferred` is searched first, since the same words can appear twice.
 */
export function highlight(texts: string[], quote: string, preferred = 0): Range[] {
  const needle = quote.replace(/\s+/g, ' ').trim();
  if (!needle) return [];
  // The passages with whitespace collapsed, and where each kept character came from.
  const chars: string[] = [];
  const at: { index: number; offset: number }[] = [];
  let from = 0;
  let spaced = true;
  const push = (char: string, index: number, offset: number) => {
    chars.push(char);
    at.push({ index, offset });
  };
  texts.forEach((text, index) => {
    if (index === preferred) from = chars.length;
    for (let offset = 0; offset < text.length; offset++) {
      const space = SPACE.test(text[offset]!);
      if (!space) push(text[offset]!, index, offset);
      else if (!spaced) push(' ', index, offset);
      spaced = space;
    }
    if (!spaced) push(' ', index, text.length);
    spaced = true;
  });

  const haystack = chars.join('');
  let found = haystack.indexOf(needle, from);
  if (found < 0) found = haystack.indexOf(needle);
  if (found < 0) return [];

  const ranges: Range[] = [];
  for (let i = found; i < found + needle.length; i++) {
    const { index, offset } = at[i]!;
    // The space standing for the break after a passage is not part of any passage.
    if (offset >= texts[index]!.length) continue;
    const last = ranges.at(-1);
    if (last?.index === index) last.end = offset + 1;
    else ranges.push({ index, start: offset, end: offset + 1 });
  }
  return ranges;
}
