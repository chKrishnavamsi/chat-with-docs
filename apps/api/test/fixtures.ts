// Documents generated in code, so no binary fixtures are committed.
import JSZip from 'jszip';
import { degrees, PDFDocument, StandardFonts, type PDFPage } from 'pdf-lib';

export type Line = {
  x: number;
  /** Distance from the top of the page. */
  y: number;
  text: string;
  size?: number;
  bold?: boolean;
  rotate?: number;
};

/** A4-ish portrait pages, each a list of positioned strings. */
export async function pdf(pages: Line[][], opts: { rotate?: number } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const lines of pages) {
    const page: PDFPage = doc.addPage([600, 800]);
    if (opts.rotate) page.setRotation(degrees(opts.rotate));
    for (const l of lines) {
      page.drawText(l.text, {
        x: l.x,
        y: 800 - l.y,
        size: l.size ?? 10,
        font: l.bold ? bold : regular,
        ...(l.rotate ? { rotate: degrees(l.rotate) } : {}),
      });
    }
  }
  return doc.save();
}

/** Table rows at fixed column positions, one every `step` points from `top`. */
export function rows(cells: string[][], top: number, xs = [60, 240, 420], step = 18, bold = false): Line[] {
  return cells.flatMap((row, r) =>
    row.flatMap((text, c) => (text ? [{ x: xs[c]!, y: top + r * step, text, bold }] : [])),
  );
}

/**
 * pdf-lib cannot encrypt, so this is a hand-written PDF whose standard security handler has a
 * user password that is not the empty string: readers must ask for one.
 */
export function encryptedPdf(): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>',
    `<< /Filter /Standard /V 1 /R 2 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> /P -4 >>`,
  ];
  let body = '%PDF-1.6\n';
  const offsets = objects.map((o, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<${'33'.repeat(16)}> <${'33'.repeat(16)}>] >>\n`;
  body += `startxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

export const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const run = (text: string) => `<w:r><w:t xml:space="preserve">${escape(text)}</w:t></w:r>`;
export const para = (text: string, style?: string) =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${run(text)}</w:p>`;
export const table = (cells: string[][]) =>
  `<w:tbl>${cells.map((r) => `<w:tr>${r.map((c) => `<w:tc>${para(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;

export async function docx(body: string, extra: Record<string, string> = {}): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`);
  for (const [name, content] of Object.entries(extra)) zip.file(name, content);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}
