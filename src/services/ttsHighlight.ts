/** The part of the foliate-js `<foliate-view>` the highlighter uses. */
export interface HighlightView {
  lastLocation?: { range?: Range | null } | null;
  renderer: {
    scrollToAnchor(anchor: Range, select?: boolean): Promise<void>;
  };
}

type HighlightWindow = Window & {
  CSS?: { highlights?: Map<string, unknown> };
  Highlight?: new (...ranges: Range[]) => unknown;
};

const HIGHLIGHT_NAME = 'folio-tts';
const HIGHLIGHT_STYLE_ID = 'folio-tts-highlight-style';

/**
 * Highlights the text being read aloud (CSS Custom Highlight API, so the book's DOM is not
 * touched) and turns the page when it is not visible.
 */
export class ReaderHighlighter {
  readonly #getView: () => HighlightView | null;
  #docs = new Set<Document>();

  constructor(getView: () => HighlightView | null) {
    this.#getView = getView;
  }

  show(range: Range) {
    const doc = range.startContainer.ownerDocument;
    const win = doc?.defaultView as HighlightWindow | null;
    if (doc && win?.CSS?.highlights && typeof win.Highlight === 'function') {
      if (!doc.getElementById(HIGHLIGHT_STYLE_ID)) {
        const style = doc.createElement('style');
        style.id = HIGHLIGHT_STYLE_ID;
        style.textContent = `::highlight(${HIGHLIGHT_NAME}) { background-color: rgba(255, 196, 0, 0.35); }`;
        (doc.head ?? doc.documentElement).appendChild(style);
      }
      win.CSS.highlights.set(HIGHLIGHT_NAME, new win.Highlight(range));
      this.#docs.add(doc);
    }
    if (!this.#isVisible(range)) {
      // 'navigation' (not 'selection'): the engine would select the sentence otherwise
      void this.#getView()?.renderer.scrollToAnchor(range, false);
    }
  }

  clear() {
    for (const doc of this.#docs) {
      (doc.defaultView as HighlightWindow | null)?.CSS?.highlights?.delete(HIGHLIGHT_NAME);
    }
    this.#docs.clear();
  }

  #isVisible(range: Range): boolean {
    const visible = this.#getView()?.lastLocation?.range;
    if (!visible || visible.startContainer.ownerDocument !== range.startContainer.ownerDocument) {
      return false;
    }
    try {
      return (
        range.compareBoundaryPoints(Range.START_TO_START, visible) >= 0 &&
        range.compareBoundaryPoints(Range.END_TO_END, visible) <= 0
      );
    } catch {
      return false;
    }
  }
}
