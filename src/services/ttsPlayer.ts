import type { TtsAudio, TtsLang, TtsPlaybackState } from '../types/tts';
import { TtsNoVoiceError, ttsService } from './ttsService';
import { ReaderHighlighter } from './ttsHighlight';

/** The part of foliate-js `TTS` (tts.js) the player uses. */
interface FoliateTts {
  doc: Document;
  start(): string | undefined;
  next(): string | undefined;
  from(range: Range): string | undefined;
  setMark(mark: string): void;
}

/** The part of the foliate-js `<foliate-view>` the player uses. */
export interface TtsView {
  tts: FoliateTts | null;
  lastLocation?: { range?: Range | null } | null;
  book?: { sections?: unknown[] };
  renderer: {
    getContents(): { doc: Document; index: number }[];
    scrollToAnchor(anchor: Range, select?: boolean): Promise<void>;
    nextSection(): Promise<void>;
  };
  initTTS(granularity: 'word' | 'sentence', highlight: (range: Range) => void): Promise<void>;
}

/** One piece of text spoken at once. `mark` names the sentence in foliate-js TTS. */
export interface Utterance {
  mark: string | null;
  text: string;
  /** Language the book declares for the text (`xml:lang`), if one of ours */
  lang: TtsLang | null;
}

/** Audio of one utterance: PCM samples (device voices) or an encoded file (MP3 of Edge voices). */
export type SpeechAudio = TtsAudio | Blob;

/** Turns an utterance into audio: the engine behind the player. */
export type Synthesize = (utterance: Utterance, speed: number) => Promise<SpeechAudio>;

export interface TtsPlayerOptions {
  getView: () => TtsView | null;
  /** Speaks one utterance; asked again for every sentence, so it may follow the settings */
  synthesize: Synthesize;
  getSpeed: () => number;
  onStateChange: (state: TtsPlaybackState) => void;
  onError: (error: unknown) => void;
}

export { TtsNoVoiceError };

/**
 * Thrown for English text with the device voices, which read Russian only; the UI points to
 * the Edge and server voices.
 */
export class TtsUnsupportedLanguageError extends Error {
  constructor() {
    super('The device voices read Russian text only');
    this.name = 'TtsUnsupportedLanguageError';
  }
}

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
/** Sentences synthesized ahead of the one playing */
const LOOKAHEAD = 2;
/** Longer text is cut (at punctuation or spaces) so that one synthesis stays short */
const MAX_UTTERANCE_CHARS = 280;

const normalizeLang = (lang: string | null | undefined): TtsLang | null => {
  const base = lang?.trim().toLowerCase().split(/[-_]/)[0];
  return base === 'ru' || base === 'en' ? base : null;
};

/**
 * Language of a piece of text by its letters: Cyrillic is read by the Russian voice, Latin
 * by the English one. Text without letters keeps the language the book declares.
 */
export const detectLang = (text: string, hint: TtsLang | null): TtsLang | null => {
  const cyrillic = text.match(/[Ѐ-ӿ]/g)?.length ?? 0;
  const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
  if (cyrillic === 0 && latin === 0) return hint;
  return cyrillic >= latin ? 'ru' : 'en';
};

const hasSpeakableText = (text: string) => /[\p{L}\p{N}]/u.test(text);

/** Cuts text longer than `max` characters at sentence punctuation, then commas, then spaces. */
export const splitLongText = (text: string, max = MAX_UTTERANCE_CHARS): string[] => {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = -1;
    for (const pattern of [/[.!?…;:](?=\s)/g, /[,—–)](?=\s)/g, /\s/g]) {
      for (const m of window.matchAll(pattern)) cut = (m.index ?? -1) + m[0].length;
      if (cut > max / 3) break;
      cut = -1;
    }
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(hasSpeakableText);
};

/**
 * Splits the SSML foliate-js produces for one block into utterances, one per `<mark>`
 * (with `sentence` granularity, one per sentence).
 */
export const parseSsml = (ssml: string): Utterance[] => {
  const doc = new DOMParser().parseFromString(ssml, 'application/xml');
  const root = doc.documentElement;
  const pieces: Utterance[] = [];
  if (!root || doc.getElementsByTagName('parsererror').length > 0) return pieces;

  let current: Utterance = { mark: null, text: '', lang: null };
  const flush = () => {
    const text = current.text.replace(/\s+/g, ' ').trim();
    for (const part of splitLongText(text)) pieces.push({ ...current, text: part });
  };
  const walk = (node: Node, lang: TtsLang | null) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
        if (!current.text.trim()) current.lang = lang;
        current.text += (child as CharacterData).data;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as Element;
        if (el.localName === 'mark') {
          flush();
          current = { mark: el.getAttribute('name'), text: '', lang };
        } else if (el.localName === 'break') {
          current.text += ' ';
        } else {
          walk(el, normalizeLang(el.getAttributeNS(XML_NS, 'lang')) ?? lang);
        }
      }
    }
  };
  walk(root, normalizeLang(root.getAttributeNS(XML_NS, 'lang')));
  flush();
  return pieces;
};

/**
 * Synthesis with the Silero voices of the core (`tts_synthesize`), which read Russian only.
 * English text stops playback with `TtsUnsupportedLanguageError`, unless the book says the
 * passage is Russian (a foreign word or quote in a Russian book is read with what it has).
 */
export const deviceSynthesize =
  (getVoice: () => string | undefined): Synthesize =>
  (utterance, speed) => {
    const voice = getVoice();
    if (!voice) return Promise.reject(new TtsNoVoiceError());
    if (detectLang(utterance.text, utterance.lang) === 'en' && utterance.lang !== 'ru') {
      return Promise.reject(new TtsUnsupportedLanguageError());
    }
    return ttsService.synthesize(voice, utterance.text, speed);
  };

interface QueueItem {
  utterance: Utterance;
  audio?: Promise<AudioBuffer>;
}

/**
 * Reads the open book aloud with the voices of `options.synthesize`, starting at the visible
 * page: sentence by sentence, highlighting the sentence spoken and turning the
 * pages (and sections) as it goes.
 */
export class TtsPlayer {
  readonly #options: TtsPlayerOptions;
  #context: AudioContext | null = null;
  #source: AudioBufferSourceNode | null = null;
  #finishPlayback: (() => void) | null = null;
  /** Bumped by every start and stop: work of an older run sees it and gives up. */
  #run = 0;
  #state: TtsPlaybackState = 'idle';
  #queue: QueueItem[] = [];
  /** The TTS of the current section has no more blocks */
  #sectionEnded = false;
  readonly #highlighter: ReaderHighlighter;

  constructor(options: TtsPlayerOptions) {
    this.#options = options;
    this.#highlighter = new ReaderHighlighter(() => options.getView());
  }

  get state(): TtsPlaybackState {
    return this.#state;
  }

  /** Starts reading at the visible page. Call from a user gesture (audio needs one). */
  async start(): Promise<void> {
    this.stop();
    const run = ++this.#run;
    const view = this.#options.getView();
    if (!view) return;
    this.#setState('loading');
    const context = this.#ensureContext();
    try {
      await context.resume();
      await view.initTTS('sentence', (range) => this.#highlight(range));
      if (run !== this.#run || !view.tts) return;
      this.#queue = [];
      this.#sectionEnded = false;
      this.#enqueue(this.#firstSsml(view, view.tts));
      await this.#loop(run);
    } catch (err) {
      if (run !== this.#run) return;
      this.stop();
      this.#options.onError(err);
    }
  }

  pause(): void {
    if (this.#state !== 'playing' && this.#state !== 'loading') return;
    void this.#context?.suspend();
    this.#setState('paused');
  }

  resume(): void {
    if (this.#state !== 'paused') return;
    void this.#context?.resume();
    this.#setState(this.#source ? 'playing' : 'loading');
  }

  stop(): void {
    this.#run++;
    this.#queue = [];
    this.#sectionEnded = false;
    const source = this.#source;
    this.#source = null;
    if (source) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // never started
      }
    }
    this.#finishPlayback?.();
    this.#finishPlayback = null;
    if (this.#context?.state === 'suspended') void this.#context.resume();
    this.#clearHighlight();
    this.#setState('idle');
  }

  /**
   * Drops audio synthesized ahead, so that a new speed or voice applies from the next
   * sentence on.
   */
  refresh(): void {
    for (const item of this.#queue) item.audio = undefined;
    if (this.#state === 'playing' || this.#state === 'paused') this.#prefetch();
  }

  dispose(): void {
    this.stop();
    void this.#context?.close();
    this.#context = null;
  }

  #setState(state: TtsPlaybackState) {
    if (this.#state === state) return;
    this.#state = state;
    this.#options.onStateChange(state);
  }

  #ensureContext(): AudioContext {
    if (!this.#context || this.#context.state === 'closed') this.#context = new AudioContext();
    return this.#context;
  }

  /** SSML to start with: from the visible page if it is in the TTS document. */
  #firstSsml(view: TtsView, tts: FoliateTts): string | undefined {
    const range = view.lastLocation?.range;
    if (range && range.startContainer.ownerDocument === tts.doc) {
      try {
        const ssml = tts.from(range);
        if (ssml) return ssml;
      } catch {
        // `from` throws when no block is at or after the range
      }
    }
    return tts.start();
  }

  /** Adds the utterances of `ssml`, then of the following blocks until one has text. */
  #enqueue(ssml: string | undefined) {
    const tts = this.#options.getView()?.tts;
    let next = ssml;
    while (next !== undefined) {
      const utterances = parseSsml(next);
      if (utterances.length > 0) {
        this.#queue.push(...utterances.map((utterance) => ({ utterance })));
        return;
      }
      next = tts?.next();
    }
    this.#sectionEnded = true;
  }

  async #loop(run: number) {
    while (run === this.#run) {
      if (this.#queue.length === 0) {
        if (!(await this.#nextSection(run))) {
          if (run === this.#run) this.stop();
          return;
        }
        continue;
      }

      this.#prefetch();
      const item = this.#queue[0];
      const audio = await item.audio!;
      if (run !== this.#run) return;
      this.#queue.shift();

      const tts = this.#options.getView()?.tts;
      if (item.utterance.mark && tts) tts.setMark(item.utterance.mark);
      // The next block is read only now: foliate-js TTS knows the sentences of one block
      // at a time, and `setMark` above had to find this one.
      if (this.#queue.length === 0 && !this.#sectionEnded && tts) {
        this.#enqueue(tts.next());
        this.#prefetch();
      }
      await this.#play(audio, run);
    }
  }

  #prefetch() {
    const speed = this.#options.getSpeed();
    for (const item of this.#queue.slice(0, LOOKAHEAD)) {
      if (item.audio) continue;
      item.audio = this.#options.synthesize(item.utterance, speed).then((audio) => this.#toBuffer(audio));
      // Awaited in the loop; this keeps a rejection of audio never awaited from being reported
      item.audio.catch(() => {});
    }
  }

  /** Decoded ahead of playback, so that the next sentence starts right away. */
  async #toBuffer(audio: SpeechAudio): Promise<AudioBuffer> {
    const context = this.#ensureContext();
    if (audio instanceof Blob) {
      // An empty file: nothing to say for this utterance
      if (audio.size === 0) return context.createBuffer(1, 1, context.sampleRate);
      return context.decodeAudioData(await audio.arrayBuffer());
    }
    const buffer = context.createBuffer(1, Math.max(1, audio.samples.length), audio.sampleRate);
    buffer.copyToChannel(audio.samples, 0);
    return buffer;
  }

  /** Opens the next section and queues its text. False at the end of the book. */
  async #nextSection(run: number): Promise<boolean> {
    const view = this.#options.getView();
    if (!view) return false;
    const before = view.renderer.getContents()[0]?.index;
    const total = view.book?.sections?.length ?? 0;
    if (typeof before !== 'number' || before + 1 >= total) return false;

    await view.renderer.nextSection();
    if (run !== this.#run) return false;
    const after = view.renderer.getContents()[0]?.index;
    if (typeof after !== 'number' || after <= before) return false;

    await view.initTTS('sentence', (range) => this.#highlight(range));
    if (run !== this.#run || !view.tts) return false;
    this.#sectionEnded = false;
    this.#enqueue(view.tts.start());
    return true;
  }

  #play(buffer: AudioBuffer, run: number): Promise<void> {
    const context = this.#context;
    if (!context || run !== this.#run) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const finish = () => {
        if (this.#source === source) this.#source = null;
        if (this.#finishPlayback === finish) this.#finishPlayback = null;
        resolve();
      };
      source.onended = finish;
      this.#source = source;
      this.#finishPlayback = finish;
      source.start();
      if (this.#state === 'loading') this.#setState('playing');
    });
  }

  #highlight(range: Range) {
    this.#highlighter.show(range);
  }

  #clearHighlight() {
    this.#highlighter.clear();
  }
}
