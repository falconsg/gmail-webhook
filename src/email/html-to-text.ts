/** Turn an HTML body into plain text that keeps lines and table rows. The HTML itself is never passed on. */
import { Parser } from 'htmlparser2';

const SKIPPED = new Set(['head', 'title', 'script', 'style', 'template', 'noscript', 'svg', 'object', 'iframe']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const BLOCKS = new Set([
  'address', 'article', 'blockquote', 'center', 'div', 'dl', 'dd', 'dt', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul',
]);
const HIDDEN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;

/** Marks the end of a table cell until the lines are put together. */
const CELL = '\u0001';

export function htmlToText(html: string): string {
  // Pieces, not one growing string: looking at the end of a long string again and again is slow.
  const out: string[] = [];
  let hiddenDepth = 0; // >0 while inside something that isn't shown
  const last = () => out.at(-1)?.at(-1) ?? '\n';
  /** Start a new line, except right at the start of a table cell. */
  const newLine = () => {
    if (last() !== '\n' && last() !== CELL) out.push('\n');
  };

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (VOID.has(name)) {
          if (hiddenDepth) return;
          if (name === 'br') out.push('\n');
          if (name === 'hr') newLine();
          return;
        }
        if (hiddenDepth || SKIPPED.has(name) || 'hidden' in attributes || HIDDEN.test(attributes.style ?? '')) {
          hiddenDepth++;
          return;
        }
        if (BLOCKS.has(name)) newLine();
      },
      ontext(text) {
        if (hiddenDepth) return;
        const collapsed = text.replace(/[\s\u00a0\u0001]+/g, ' ');
        const piece = /[\s\u0001]/.test(last()) ? collapsed.trimStart() : collapsed;
        if (piece) out.push(piece);
      },
      onclosetag(name) {
        if (VOID.has(name)) return;
        if (hiddenDepth) {
          hiddenDepth--;
          return;
        }
        if (name === 'td' || name === 'th') {
          while (out.at(-1) === '\n') out.pop(); // <td><p>..</p></td> stays on its row
          out.push(CELL);
        } else if (name === 'tr') {
          if (last() !== '\n') out.push('\n');
        } else if (BLOCKS.has(name)) {
          newLine();
        }
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);

  return out
    .join('')
    .split('\n')
    .map((line) => line.split(CELL).map((cell) => cell.trim()).filter(Boolean).join(' | '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
