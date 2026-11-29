/**
 * Copy of `web/src/utils/textBlocks.ts` of the Folio server repository: keep the two the same
 * (and both in step with the server's `cfl::epub_text`).
 *
 * Readable text of a document, block by block, computed from the DOM exactly as the server's
 * `cfl::epub_text` computes it from the XHTML source, so that the paragraphs of an audio
 * manifest (EPUB tracks number their paragraphs by block) and the sentence offsets returned by
 * text to speech can be turned back into DOM ranges for highlighting.
 *
 * A **block** is the outermost element that holds text itself, directly or through inline
 * elements. A wrapper that only holds such elements is not a block; its children are. An element
 * with mixed content is split: each run of text and inline elements between its block-level
 * children is a block of its own.
 *
 * Text rules (same as the server): `<br>` and the start / end of every nested block-level
 * element are line breaks; any other whitespace run is one space; spaces next to a line break
 * and at both ends are removed, as are empty lines; `<script>`, `<style>`, `<rt>`, `<rp>` are
 * left out. Offsets into the text are in **Unicode code points**, as on the server.
 */

/** Elements that are inline by default (`cfl::epub_text::INLINE_TAGS`). */
const INLINE_TAGS = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'del', 'dfn', 'em',
  'font', 'i', 'img', 'ins', 'kbd', 'label', 'mark', 'nobr', 'q', 'rb', 'ruby', 's', 'samp',
  'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr',
]);

/** Elements whose content is never read. */
const SKIPPED_TAGS = new Set(['script', 'style', 'rt', 'rp', 'head', 'title']);

/** Unicode `White_Space` (what Rust's `char::is_whitespace` accepts), without the line separator. */
const WHITESPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2029\u202f\u205f\u3000]/;

/** A character of collected text and the DOM position it came from (`null`: a line break). */
interface SourceChar {
  ch: string;
  node: Text | null;
  /** UTF-16 offset of the character in `node`. */
  offset: number;
}

/** Normalized text and, for every code point of it, where it is in the DOM. */
export interface TextMap {
  text: string;
  /** Per code point: the text node and UTF-16 offset; `null` for a line break between lines. */
  positions: ({ node: Text; offset: number; length: number } | null)[];
}

/** A block of text found in a document. */
export interface DomTextBlock extends TextMap {
  /** The block element, or the parent of an inline run. */
  element: Element;
  /** Lower-case tag of the block element (`#text` for a run that starts with a text node). */
  tag: string;
}

const tagOf = (el: Element): string => el.localName.toLowerCase();
const isInline = (el: Element) => INLINE_TAGS.has(tagOf(el));
const isSkipped = (el: Element) => SKIPPED_TAGS.has(tagOf(el));
const hasContent = (text: string | null) => !!text && text.trim().length > 0;

/** Whether the element holds text itself or through inline elements. */
function hasInlineText(el: Element): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      if (hasContent(child.nodeValue)) return true;
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const e = child as Element;
      if (isInline(e) && !isSkipped(e) && hasInlineText(e)) return true;
    }
  }
  return false;
}

/** Whether any text is inside the element, at any depth. */
function hasText(el: Element): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      if (hasContent(child.nodeValue)) return true;
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const e = child as Element;
      if (!isSkipped(e) && hasText(e)) return true;
    }
  }
  return false;
}

/** Whether a block-level child (through inline elements) holds text: mixed content. */
function hasBlockWithText(el: Element): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const e = child as Element;
    if (isSkipped(e)) continue;
    if (isInline(e)) {
      if (hasBlockWithText(e)) return true;
    } else if (hasText(e)) {
      return true;
    }
  }
  return false;
}

const LINE: SourceChar = { ch: '\n', node: null, offset: 0 };

function pushTextNode(node: Text, out: SourceChar[]) {
  const value = node.nodeValue ?? '';
  let offset = 0;
  for (const ch of value) {
    out.push({ ch, node, offset });
    offset += ch.length;
  }
}

/** Collects the text of `el`'s children (`collect_text` on the server). */
function collectText(el: Element, out: SourceChar[]) {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      pushTextNode(child as Text, out);
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const e = child as Element;
      if (isSkipped(e)) continue;
      if (tagOf(e) === 'br') {
        out.push(LINE);
        continue;
      }
      const block = !isInline(e);
      if (block) out.push(LINE);
      collectText(e, out);
      if (block) out.push(LINE);
    }
  }
}

/** Collapses whitespace like the server's `normalize`, keeping track of where every character came from. */
function normalize(chars: SourceChar[]): TextMap {
  const lines: SourceChar[][] = [];
  let line: SourceChar[] = [];
  let pendingSpace: SourceChar | null = null;
  const endLine = () => {
    if (line.length > 0) lines.push(line);
    line = [];
    pendingSpace = null;
  };
  for (const c of chars) {
    if (c.node === null) {
      endLine();
    } else if (WHITESPACE.test(c.ch)) {
      // A space is only written between two words of the same line.
      if (line.length > 0 && !pendingSpace) pendingSpace = c;
    } else {
      if (pendingSpace) {
        line.push({ ...pendingSpace, ch: ' ' });
        pendingSpace = null;
      }
      line.push(c);
    }
  }
  endLine();

  let text = '';
  const positions: TextMap['positions'] = [];
  lines.forEach((l, i) => {
    if (i > 0) {
      text += '\n';
      positions.push(null);
    }
    for (const c of l) {
      text += c.ch;
      positions.push({ node: c.node as Text, offset: c.offset, length: c.ch.length });
    }
  });
  return { text, positions };
}

/** The normalized text of one element (a rendered paragraph, a heading) with its DOM map. */
export function textMapOf(element: Element): TextMap {
  const chars: SourceChar[] = [];
  collectText(element, chars);
  return normalize(chars);
}

/** The text blocks of a document's `<body>`, in order (`cfl::epub_text` on the server). */
export function documentTextBlocks(doc: Document): DomTextBlock[] {
  const blocks: DomTextBlock[] = [];
  if (doc.body) collectBlocks(doc.body, blocks);
  return blocks;
}

function collectBlocks(parent: Element, out: DomTextBlock[]) {
  let run: SourceChar[] = [];
  let runTag: string | null = null;
  const flush = () => {
    const map = normalize(run);
    if (runTag && map.text) out.push({ element: parent, tag: runTag, ...map });
    run = [];
    runTag = null;
  };

  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
      if (hasContent(child.nodeValue)) runTag ??= '#text';
      pushTextNode(child as Text, run);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const element = child as Element;
    if (isSkipped(element)) continue;

    if (isInline(element)) {
      if (tagOf(element) === 'br') {
        run.push(LINE);
      } else {
        if (hasInlineText(element)) runTag ??= tagOf(element);
        collectText(element, run);
      }
      continue;
    }

    flush();
    if (hasInlineText(element) && !hasBlockWithText(element)) {
      const map = textMapOf(element);
      if (map.text) out.push({ element, tag: tagOf(element), ...map });
    } else {
      collectBlocks(element, out);
    }
  }
  flush();
}

/** Code-point length of a string. */
export const codePointLength = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

/** DOM range of code points `[start, end)` of a mapped text; `null` when it holds no character. */
export function rangeOfText(map: TextMap, start: number, end: number): Range | null {
  const { positions } = map;
  let first = Math.max(0, start);
  let last = Math.min(positions.length, end) - 1;
  while (first <= last && !positions[first]) first++;
  while (last >= first && !positions[last]) last--;
  const from = positions[first];
  const to = positions[last];
  if (!from || !to) return null;
  const range = from.node.ownerDocument.createRange();
  try {
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset + to.length);
  } catch {
    return null;
  }
  return range;
}

/** Collapses whitespace and drops stress marks so that slightly different copies of a text compare equal. */
const comparable = (s: string) => s.replace(/\u0301/g, '').replace(/\s+/g, ' ').trim();

/**
 * Where a piece of another copy of a text is in `text`: the offsets are used as they are when
 * both copies are the same; otherwise the piece's text is searched from `fromCp` on (pieces are
 * looked up in order). Returns code-point offsets or `null`.
 */
export function locatePiece(
  text: string,
  sourceText: string,
  piece: { start: number; end: number; text: string },
  fromCp = 0,
): { start: number; end: number } | null {
  if (text === sourceText) return { start: piece.start, end: piece.end };
  const needle = comparable(piece.text);
  if (!needle) return null;

  // Search in a whitespace-collapsed copy and map the hit back to code points of `text`.
  const cps = Array.from(text);
  let collapsed = '';
  const origin: number[] = [];
  let lastSpace = true;
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i];
    if (ch === '\u0301') continue;
    if (/\s/.test(ch)) {
      if (lastSpace) continue;
      collapsed += ' ';
      origin.push(i);
      lastSpace = true;
    } else {
      // Characters outside the BMP take two UTF-16 units; keep `origin` per UTF-16 unit.
      collapsed += ch;
      for (let k = 0; k < ch.length; k++) origin.push(i);
      lastSpace = false;
    }
  }
  const fromUnit = Math.max(0, origin.findIndex((cp) => cp >= fromCp));
  let at = collapsed.indexOf(needle, fromUnit);
  if (at < 0) at = collapsed.indexOf(needle);
  if (at < 0) return null;
  const startCp = origin[at];
  const endCp = origin[at + needle.length - 1] + 1;
  return { start: startCp, end: endCp };
}
