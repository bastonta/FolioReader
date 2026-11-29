/**
 * Reading the open book aloud with the voices of the Folio server: section by section (an
 * EPUB document, or a chapter of a book assembled from chapters), highlighting the sentence
 * being read and turning the pages as it goes.
 *
 * Audio of a section comes, in this order of preference, from:
 *
 * 1. a **track kept on the device** (downloaded with `audioDownloads`): works offline;
 * 2. **live synthesis**: every paragraph is sent to `POST /tts/synthesize` a few paragraphs
 *    ahead of playback (the server caches it, and a `GenerateAudio` job warms that cache, so a
 *    book read in advance is answered at once);
 * 3. the section's **track on the server**, when the server has tracks but no synthesizer.
 *
 * Paragraphs of a track's manifest are matched to the reader's text blocks
 * (`utils/textBlocks`, the DOM port of the server's `cfl::epub_text`): EPUB tracks number
 * their paragraphs by block, so the index is used as is; tracks of chapters number them by
 * the chapter's `content`, which the local EPUB renders as `<h2>` + `<p>`s, so they are
 * matched by text, in order.
 *
 * Audio is played from blob URLs (the WebView's CSP allows no remote media, and the server
 * wants the access token in a header), so a clip is fully loaded before it plays.
 */

import { audioApi } from '../api/audioApi';
import { audioDownloads } from './audioDownloads';
import { ReaderHighlighter, type HighlightView } from './ttsHighlight';
import {
  codePointLength,
  documentTextBlocks,
  locatePiece,
  rangeOfText,
  type DomTextBlock,
} from '../utils/textBlocks';
import type { TtsPlaybackState } from '../types/tts';
import type {
  AudioManifestParagraph,
  AudioTrack,
  AudioTrackManifest,
  ServerAudioFormat,
  ServerTtsInfo,
} from '../types/serverTts';

/** The part of the foliate-js `<foliate-view>` the player uses. */
export interface ServerTtsView extends HighlightView {
  book?: { sections?: { id?: string | number }[] };
  renderer: HighlightView['renderer'] & {
    getContents(): { doc: Document; index: number }[];
    nextSection(): Promise<void>;
  };
}

export interface ServerTtsPlayerOptions {
  getView: () => ServerTtsView | null;
  /** The server book the open file is; `null` when it is not on the server (no tracks then). */
  getServerBookId: () => string | null;
  /** The file is an EPUB assembled on the device from the chapters of a `Chapters` book. */
  isChaptersCopy: () => boolean;
  /** Voice chosen among the server's; `null`: the server's default. */
  getVoice: () => string | null;
  getSpeed: () => number;
  /** Language of the book, sent with live synthesis. */
  getLanguage: () => string | null;
  onStateChange: (state: TtsPlaybackState) => void;
  onError: (error: unknown) => void;
}

/** The server cannot read the section: no track on the device and no synthesis. */
export class ServerTtsUnavailableError extends Error {
  constructor() {
    super('Text to speech of the server is not available');
    this.name = 'ServerTtsUnavailableError';
  }
}

type TrackKey = { spineIndex: number } | { chapterId: string };

interface Section {
  index: number;
  doc: Document;
  blocks: DomTextBlock[];
  startBlock: number;
  trackKey: TrackKey | null;
  title: string | null;
}

/** A timed sentence of a clip, mapped to the reader's text. */
interface ClipPiece {
  block: number;
  start: number;
  end: number;
  startMs: number;
}

/** One audio file to play and the sentences in it. */
interface Clip {
  url: string;
  pieces: ClipPiece[];
  /** Where playback starts. */
  startMs: number;
}

interface ClipSource {
  /** Clip `i`; `null` past the end of the section. */
  clip(i: number): Promise<Clip | null>;
  dispose(): void;
}

const LIVE_PREFETCH = 2;
const LIVE_RETRY_DELAY_MS = 3000;
const PIECE_POLL_MS = 100;
/** Blocks searched ahead when a chapter's paragraph is matched by its text. */
const MATCH_WINDOW = 8;

/** Thrown into a running playback to stop it without an error. */
class Cancelled extends Error {}

const hasSpeakableText = (text: string) => /[\p{L}\p{N}]/u.test(text);

/** Collapses whitespace and drops stress marks so that copies of a text compare equal. */
const comparable = (s: string) => s.replace(/́/g, '').replace(/\s+/g, ' ').trim();

/** Whether the WebView can play audio of this MIME type. */
export const canPlay = (mime: string): boolean => {
  const probe = new Audio();
  const type = mime === 'audio/opus' ? 'audio/ogg; codecs=opus' : mime;
  return probe.canPlayType(type) !== '';
};

const formatMime = (f: ServerAudioFormat) =>
  f === 'mp3' ? 'audio/mpeg' : f === 'opus' ? 'audio/ogg; codecs=opus' : 'audio/wav';

const playableFormat = (info: ServerTtsInfo): ServerAudioFormat | null => {
  if (info.defaultFormat && canPlay(formatMime(info.defaultFormat))) return info.defaultFormat;
  return (['mp3', 'opus', 'wav'] as const).find((f) => info.formats.includes(f) && canPlay(formatMime(f))) ?? null;
};

/** What a track reads: its chapter or spine document. */
export const trackSectionKey = (t: AudioTrack) => (t.chapterId ? `ch:${t.chapterId}` : `sp:${t.spineIndex}`);

const FORMAT_RANK: Record<string, number> = { mp3: 0, opus: 1, wav: 2 };

/**
 * One track per section among `tracks` (several formats of one voice may exist): the first
 * playable format of mp3, opus, wav. Keeps the server's order.
 */
export function bestTracks(tracks: AudioTrack[]): AudioTrack[] {
  const best = new Map<string, AudioTrack>();
  for (const t of tracks) {
    if (!canPlay(t.mimeType)) continue;
    const key = trackSectionKey(t);
    const current = best.get(key);
    if (!current || (FORMAT_RANK[t.format] ?? 9) < (FORMAT_RANK[current.format] ?? 9)) best.set(key, t);
  }
  return tracks.filter((t) => best.get(trackSectionKey(t)) === t);
}

const sameTrackKey = (t: AudioTrack, key: TrackKey) =>
  'spineIndex' in key ? t.spineIndex === key.spineIndex : t.chapterId === key.chapterId;

const blobUrl = (bytes: ArrayBuffer, mime: string) => URL.createObjectURL(new Blob([bytes], { type: mime }));

/** Splits a long paragraph into passages of at most `max` code points at sentence ends. */
export function splitPassages(text: string, max: number): { offset: number; text: string }[] {
  const cps = Array.from(text);
  if (cps.length <= max) return [{ offset: 0, text }];
  const out: { offset: number; text: string }[] = [];
  let begin = 0;
  while (begin < cps.length) {
    let end = Math.min(cps.length, begin + max);
    if (end < cps.length) {
      let cut = -1;
      for (let i = end - 1; i > begin + max / 2; i--) {
        if (/[.!?…»"”)]/.test(cps[i]) && /\s/.test(cps[i + 1] ?? ' ')) {
          cut = i + 1;
          break;
        }
      }
      if (cut < 0) {
        for (let i = end - 1; i > begin; i--) {
          if (/\s/.test(cps[i])) {
            cut = i + 1;
            break;
          }
        }
      }
      if (cut > begin) end = cut;
    }
    const piece = cps.slice(begin, end).join('');
    if (piece.trim()) out.push({ offset: begin, text: piece });
    begin = end;
  }
  return out;
}

/**
 * Block of the reader for every paragraph of a manifest (`undefined`: not found).
 * `byIndex`: EPUB tracks, whose paragraph index is the block index. Otherwise (chapters) the
 * paragraphs are matched by text, in order.
 */
export function matchParagraphs(
  blocks: { text: string }[],
  paragraphs: Pick<AudioManifestParagraph, 'index' | 'text'>[],
  byIndex: boolean,
): (number | undefined)[] {
  if (byIndex) {
    return paragraphs.map((p) =>
      typeof p.index === 'number' && p.index >= 0 && p.index < blocks.length ? p.index : undefined,
    );
  }
  const texts = blocks.map((b) => comparable(b.text));
  let cursor = 0;
  return paragraphs.map((p) => {
    const wanted = comparable(p.text);
    if (!wanted) return undefined;
    for (let b = cursor; b < Math.min(texts.length, cursor + MATCH_WINDOW); b++) {
      const have = texts[b];
      if (have && (have === wanted || wanted.startsWith(have) || have.startsWith(wanted))) {
        cursor = b + 1;
        return b;
      }
    }
    return undefined;
  });
}

/** The sentences of a track mapped to the reader's blocks, in playback order. */
export function trackPieces(
  blocks: { text: string }[],
  manifest: Pick<AudioTrackManifest, 'paragraphs'>,
  byIndex: boolean,
  startBlock: number,
): { pieces: ClipPiece[]; startMs: number } {
  const matched = matchParagraphs(blocks, manifest.paragraphs, byIndex);
  const pieces: ClipPiece[] = [];
  let startMs: number | null = null;
  manifest.paragraphs.forEach((paragraph, i) => {
    const first = matched[i];
    if (first === undefined) return;
    if (startMs === null && first >= startBlock) startMs = paragraph.startMs;
    let block = first;
    let cursor = 0;
    for (const p of paragraph.pieces) {
      if (p.end <= p.start) continue;
      // A paragraph of a chapter may be split in several blocks (around an illustration):
      // a sentence not found in its block is looked for in the next ones.
      let at = locatePiece(blocks[block].text, paragraph.text, p, cursor);
      for (let next = block + 1; !at && !byIndex && next <= first + 2 && next < blocks.length; next++) {
        at = locatePiece(blocks[next].text, paragraph.text, p, 0);
        if (at) block = next;
      }
      const span = at ?? { start: 0, end: codePointLength(blocks[block].text) };
      if (at) cursor = at.end;
      pieces.push({ block, start: span.start, end: span.end, startMs: p.startMs });
    }
  });
  pieces.sort((a, b) => a.startMs - b.startMs);
  return { pieces, startMs: startMs ?? 0 };
}

/** A track (one file for the section). */
class TrackSource implements ClipSource {
  private readonly built: Promise<Clip>;
  private url: string | null = null;

  constructor(section: Section, manifest: AudioTrackManifest, load: () => Promise<ArrayBuffer>, byIndex: boolean) {
    const { pieces, startMs } = trackPieces(section.blocks, manifest, byIndex, section.startBlock);
    this.built = load().then((bytes) => {
      this.url = blobUrl(bytes, manifest.track.mimeType);
      return { url: this.url, pieces, startMs };
    });
    this.built.catch(() => {});
  }

  clip(i: number): Promise<Clip | null> {
    return i === 0 ? this.built : Promise.resolve(null);
  }

  dispose() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }
}

/** Live synthesis of a section, a few paragraphs ahead. */
class LiveSource implements ClipSource {
  private readonly units: { block: number; offset: number; text: string }[] = [];
  private readonly requests = new Map<number, Promise<Clip | null>>();
  private readonly urls = new Map<number, string>();
  private readonly controller = new AbortController();

  constructor(
    section: Section,
    private readonly request: { voice: string | null; language: string | null; format: ServerAudioFormat | null },
    maxChars: number,
  ) {
    for (let b = section.startBlock; b < section.blocks.length; b++) {
      const text = section.blocks[b].text;
      if (!hasSpeakableText(text)) continue;
      for (const passage of splitPassages(text, maxChars)) this.units.push({ block: b, ...passage });
    }
  }

  clip(i: number): Promise<Clip | null> {
    for (let k = i; k <= i + LIVE_PREFETCH && k < this.units.length; k++) this.fetch(k);
    // Clips far behind are not needed again.
    for (const [k, url] of this.urls) {
      if (k < i - 1) {
        URL.revokeObjectURL(url);
        this.urls.delete(k);
        this.requests.delete(k);
      }
    }
    return i < this.units.length ? this.fetch(i) : Promise.resolve(null);
  }

  private fetch(i: number): Promise<Clip | null> {
    let promise = this.requests.get(i);
    if (!promise) {
      promise = this.synthesize(i);
      // A failed request is tried again when the clip is asked for the next time.
      promise.catch(() => this.requests.delete(i));
      this.requests.set(i, promise);
    }
    return promise;
  }

  private async synthesize(i: number): Promise<Clip | null> {
    const unit = this.units[i];
    const signal = this.controller.signal;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await audioApi.synthesize(
          { text: unit.text, voice: this.request.voice, language: this.request.language, format: this.request.format },
          signal,
        );
        const bytes = await audioApi.fetchAudio(res.audioUrl, signal);
        if (signal.aborted) throw new Cancelled();
        const url = blobUrl(bytes, res.mimeType);
        this.urls.set(i, url);
        return {
          url,
          startMs: 0,
          pieces: res.pieces
            .filter((p) => p.end > p.start)
            .map((p) => ({ block: unit.block, start: unit.offset + p.start, end: unit.offset + p.end, startMs: p.startMs })),
        };
      } catch (e) {
        if (signal.aborted) throw new Cancelled();
        lastError = e;
        const status = (e as { status?: number })?.status;
        // A passage the server refuses is skipped; a busy synthesizer is asked again.
        if (status === 400 || status === 422) return { url: '', startMs: 0, pieces: [] };
        if (status !== 502 && status !== 503 && status !== 504) break;
        await new Promise((r) => setTimeout(r, LIVE_RETRY_DELAY_MS));
      }
    }
    throw lastError;
  }

  dispose() {
    this.controller.abort();
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.requests.clear();
  }
}

/** Plays the open book with the server's voices. One per reader; `dispose()` when it closes. */
export class ServerTtsPlayer {
  readonly #options: ServerTtsPlayerOptions;
  readonly #audio: HTMLAudioElement;
  readonly #highlighter: ReaderHighlighter;
  #state: TtsPlaybackState = 'idle';
  /** Bumped by every start / stop: a playback whose generation is old gives up. */
  #generation = 0;
  #info: Promise<ServerTtsInfo | null> | null = null;
  #downloaded: Promise<{ track: AudioTrack }[]> | null = null;
  #remote: { voice: string | null; tracks: Promise<AudioTrack[]> } | null = null;
  #source: ClipSource | null = null;
  #section: Section | null = null;
  #clip: Clip | null = null;
  #pieceIndex = -1;
  #endClip: (() => void) | null = null;
  #failClip: ((e: unknown) => void) | null = null;
  #poll: ReturnType<typeof setInterval> | null = null;
  #userPaused = false;
  #voice: string | null = null;

  constructor(options: ServerTtsPlayerOptions) {
    this.#options = options;
    this.#highlighter = new ReaderHighlighter(() => options.getView());
    this.#audio = new Audio();
    this.#audio.preload = 'auto';
    this.#audio.addEventListener('ended', () => this.#endClip?.());
    this.#audio.addEventListener('error', () => {
      if (this.#audio.getAttribute('src')) this.#failClip?.(new Error('The audio could not be played'));
    });
    this.#audio.addEventListener('playing', () => {
      this.#userPaused = false;
      this.#setState('playing');
      this.#startPolling();
    });
    this.#audio.addEventListener('pause', () => {
      this.#stopPolling();
      // Paused while a clip plays (not because it ended): by the user or the system
      // (e.g. headphones unplugged).
      if (this.#endClip && !this.#audio.ended && this.#state === 'playing') {
        this.#userPaused = true;
        this.#setState('paused');
      }
    });
    this.#setupMediaSession();
  }

  get state(): TtsPlaybackState {
    return this.#state;
  }

  /** Forgets the tracks found so far (after a download, a deletion, or a new voice). */
  invalidateTracks() {
    this.#downloaded = null;
    this.#remote = null;
  }

  /** Starts reading at the visible page. Call from a user gesture (audio needs one). */
  async start(): Promise<void> {
    const generation = ++this.#generation;
    this.#stopAudio();
    this.#userPaused = false;
    this.#voice = this.#options.getVoice();
    this.#setState('loading');
    try {
      const section = this.#currentSection();
      if (!section) throw new Error('Nothing to read here');
      await this.#playFrom(section, generation);
    } catch (e) {
      this.#fail(e, generation);
    }
  }

  pause(): void {
    if (this.#state !== 'playing' && this.#state !== 'loading') return;
    this.#userPaused = true;
    this.#audio.pause();
    this.#setState('paused');
  }

  resume(): void {
    if (this.#state !== 'paused') return;
    this.#userPaused = false;
    if (this.#endClip) {
      this.#setState('loading');
      void this.#audio.play().catch((e) => this.#failClip?.(e));
    } else {
      // Between two clips: the next one starts as soon as it is there.
      this.#setState('loading');
    }
  }

  stop(): void {
    this.#generation++;
    this.#stopAudio();
    this.#highlighter.clear();
    this.#setState('idle');
  }

  /** Applies a new speed at once, and a new voice from the sentence being read. */
  refresh(): void {
    const speed = this.#options.getSpeed();
    this.#audio.defaultPlaybackRate = speed;
    this.#audio.playbackRate = speed;
    const voice = this.#options.getVoice();
    if (voice === this.#voice) return;
    this.#voice = voice;
    if (this.#state === 'playing' || this.#state === 'paused' || this.#state === 'loading') {
      void this.#restartFromCurrent();
    }
  }

  dispose(): void {
    this.stop();
    this.#audio.removeAttribute('src');
    this.#audio.load();
    if ('mediaSession' in navigator) {
      for (const action of ['play', 'pause', 'stop'] as MediaSessionAction[]) {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch {
          /* unsupported action */
        }
      }
    }
  }

  /** Text to speech settings of the server; `null` when it cannot be reached. */
  serverInfo(): Promise<ServerTtsInfo | null> {
    if (!this.#info) {
      const info = audioApi.getTtsInfo().catch(() => null);
      this.#info = info;
      // Unreachable now does not mean unreachable at the next start.
      void info.then((value) => {
        if (!value && this.#info === info) this.#info = null;
      });
    }
    return this.#info;
  }

  // ── sections ──

  #makeSection(index: number, doc: Document, startBlock: number): Section {
    const blocks = documentTextBlocks(doc);
    let trackKey: TrackKey | null = { spineIndex: index };
    if (this.#options.isChaptersCopy()) {
      const href = String(this.#options.getView()?.book?.sections?.[index]?.id ?? '');
      const chapterId = /(?:^|\/)ch-([^/]+)\.xhtml$/.exec(href)?.[1];
      trackKey = chapterId ? { chapterId } : null;
    }
    const heading = blocks.find((b) => /^h[1-6]$/.test(b.tag));
    return { index, doc, blocks, startBlock, trackKey, title: heading?.text ?? null };
  }

  /** The section on screen, from the first block visible. */
  #currentSection(): Section | null {
    const view = this.#options.getView();
    const contents = view?.renderer.getContents()[0];
    if (!view || !contents) return null;
    const section = this.#makeSection(contents.index, contents.doc, 0);
    const visible = view.lastLocation?.range;
    if (visible && visible.startContainer.ownerDocument === contents.doc) {
      const found = section.blocks.findIndex((block) => {
        const range = rangeOfText(block, 0, codePointLength(block.text));
        if (!range) return false;
        try {
          // The visible start is before or inside the block
          return range.comparePoint(visible.startContainer, visible.startOffset) <= 0;
        } catch {
          return false;
        }
      });
      if (found >= 0) section.startBlock = found;
    }
    return section;
  }

  /** Moves the reader to the next section; `null` at the end of the book. */
  async #nextSection(): Promise<Section | null> {
    const view = this.#options.getView();
    const before = view?.renderer.getContents()[0]?.index;
    const total = view?.book?.sections?.length ?? 0;
    if (!view || typeof before !== 'number' || before + 1 >= total) return null;
    await view.renderer.nextSection();
    const contents = view.renderer.getContents()[0];
    if (!contents || contents.index <= before) return null;
    return this.#makeSection(contents.index, contents.doc, 0);
  }

  // ── sources ──

  async #sourceFor(section: Section): Promise<ClipSource> {
    const serverBookId = this.#options.getServerBookId();
    const info = await this.serverInfo();
    const voice = this.#voice ?? info?.defaultVoice ?? null;
    const byIndex = !this.#options.isChaptersCopy();

    if (serverBookId && section.trackKey) {
      const local = await this.#downloadedTrack(serverBookId, section.trackKey, voice);
      if (local) {
        try {
          const manifest = await audioDownloads.readManifest(serverBookId, local.id);
          return new TrackSource(section, manifest, () => audioDownloads.readAudio(serverBookId, local.id), byIndex);
        } catch (e) {
          console.warn('Downloaded audio track is unreadable:', e);
        }
      }
    }

    if (info?.enabled) {
      return new LiveSource(
        section,
        { voice: this.#voice, language: this.#options.getLanguage(), format: playableFormat(info) },
        Math.max(200, (info.maxTextChars ?? 5000) - 50),
      );
    }

    if (info && serverBookId && section.trackKey) {
      const remote = await this.#remoteTrack(serverBookId, section.trackKey, voice);
      if (remote) {
        const manifest = await audioApi.getManifest(serverBookId, remote.id);
        return new TrackSource(section, manifest, () => audioApi.fetchAudio(remote.audioUrl), byIndex);
      }
    }
    throw new ServerTtsUnavailableError();
  }

  async #downloadedTrack(serverBookId: string, key: TrackKey, voice: string | null): Promise<AudioTrack | null> {
    this.#downloaded ??= audioDownloads.list(serverBookId).catch(() => []);
    const tracks = (await this.#downloaded)
      .map((d) => d.track)
      .filter((t) => sameTrackKey(t, key) && canPlay(t.mimeType));
    // Offline with no voice chosen, any voice the device has is better than nothing.
    return tracks.find((t) => t.voice === voice) ?? (voice === null || !this.#voice ? tracks[0] ?? null : null);
  }

  async #remoteTrack(serverBookId: string, key: TrackKey, voice: string | null): Promise<AudioTrack | null> {
    if (!this.#remote || this.#remote.voice !== voice) {
      const tracks = audioApi
        .listTracks(serverBookId, { voice })
        .then((r) => r.tracks)
        .catch(() => {
          this.#remote = null;
          return [] as AudioTrack[];
        });
      this.#remote = { voice, tracks };
    }
    const tracks = await this.#remote.tracks;
    return bestTracks(tracks.filter((t) => !t.outdated && sameTrackKey(t, key)))[0] ?? null;
  }

  // ── playback ──

  async #playFrom(first: Section, generation: number) {
    let section: Section | null = first;
    while (section) {
      this.#section = section;
      this.#source?.dispose();
      this.#source = await this.#sourceFor(section);
      this.#check(generation);
      this.#updateMediaMetadata(section);

      for (let i = 0; ; i++) {
        // Waiting for a passage still being synthesized shows as loading.
        const slow = setTimeout(() => {
          if (generation === this.#generation && !this.#userPaused) this.#setState('loading');
        }, 400);
        const clip = await this.#source.clip(i).finally(() => clearTimeout(slow));
        this.#check(generation);
        if (!clip) break;
        if (clip.url && clip.pieces.length > 0) await this.#playClip(clip, generation);
        this.#check(generation);
      }
      this.#highlighter.clear();
      if (!this.#userPaused) this.#setState('loading');
      section = await this.#nextSection();
      this.#check(generation);
    }
    this.stop();
  }

  #playClip(clip: Clip, generation: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.#clip = clip;
      this.#pieceIndex = -1;
      const finish = () => {
        this.#endClip = null;
        this.#failClip = null;
        this.#stopPolling();
      };
      this.#endClip = () => {
        finish();
        resolve();
      };
      this.#failClip = (e) => {
        finish();
        reject(e);
      };
      this.#audio.src = clip.url;
      this.#audio.playbackRate = this.#options.getSpeed();
      this.#seekTo(clip.startMs);
      if (this.#userPaused) {
        this.#setState('paused');
        return;
      }
      this.#audio.play().catch((e) => {
        // Replaced by another clip or stopped meanwhile.
        if (generation !== this.#generation || (e as DOMException)?.name === 'AbortError') return;
        this.#failClip?.(e);
      });
    });
  }

  #seekTo(ms: number) {
    const seconds = Math.max(0, ms / 1000 + 0.001);
    if (this.#audio.readyState >= 1) this.#audio.currentTime = seconds;
    else this.#audio.addEventListener('loadedmetadata', () => (this.#audio.currentTime = seconds), { once: true });
    this.#updatePiece(ms);
  }

  #startPolling() {
    this.#stopPolling();
    this.#poll = setInterval(() => this.#updatePiece(), PIECE_POLL_MS);
  }

  #stopPolling() {
    if (this.#poll !== null) clearInterval(this.#poll);
    this.#poll = null;
  }

  /** Highlights the sentence at the playback time when it changed. */
  #updatePiece(atMs?: number) {
    const clip = this.#clip;
    const section = this.#section;
    if (!clip || !section) return;
    const ms = atMs ?? this.#audio.currentTime * 1000;
    let index = -1;
    for (let i = 0; i < clip.pieces.length; i++) {
      if (clip.pieces[i].startMs <= ms + 1) index = i;
      else break;
    }
    if (index === this.#pieceIndex) return;
    this.#pieceIndex = index;
    const piece = index >= 0 ? clip.pieces[index] : null;
    const block = piece ? section.blocks[piece.block] : null;
    const range = piece && block ? rangeOfText(block, piece.start, piece.end) : null;
    if (range) this.#highlighter.show(range);
    else this.#highlighter.clear();
  }

  async #restartFromCurrent() {
    const section = this.#section;
    if (!section) return;
    const piece = this.#clip && this.#pieceIndex >= 0 ? this.#clip.pieces[this.#pieceIndex] : null;
    const generation = ++this.#generation;
    const wasPaused = this.#userPaused;
    this.#stopAudio();
    this.#userPaused = wasPaused;
    this.#setState(wasPaused ? 'paused' : 'loading');
    try {
      await this.#playFrom({ ...section, startBlock: piece?.block ?? section.startBlock }, generation);
    } catch (e) {
      this.#fail(e, generation);
    }
  }

  #stopAudio() {
    this.#stopPolling();
    // Ends the playback waiting for the current clip.
    this.#failClip?.(new Cancelled());
    this.#endClip = null;
    this.#failClip = null;
    this.#audio.pause();
    this.#audio.removeAttribute('src');
    this.#source?.dispose();
    this.#source = null;
    this.#clip = null;
    this.#pieceIndex = -1;
  }

  #check(generation: number) {
    if (generation !== this.#generation) throw new Cancelled();
  }

  #fail(e: unknown, generation: number) {
    if (e instanceof Cancelled || generation !== this.#generation) return;
    this.stop();
    // API errors are plain objects with a message
    const message = (e as { message?: unknown } | null)?.message;
    this.#options.onError(e instanceof Error ? e : new Error(typeof message === 'string' ? message : String(e)));
  }

  #setState(state: TtsPlaybackState) {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = state === 'playing' ? 'playing' : state === 'paused' ? 'paused' : 'none';
    }
    if (this.#state === state) return;
    this.#state = state;
    this.#options.onStateChange(state);
  }

  // ── operating system media controls ──

  #setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const handlers: [MediaSessionAction, () => void][] = [
      ['play', () => this.resume()],
      ['pause', () => this.pause()],
      ['stop', () => this.stop()],
    ];
    for (const [action, handler] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        /* unsupported action */
      }
    }
  }

  #updateMediaMetadata(section: Section) {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: section.title || 'Folio Reader' });
  }
}
