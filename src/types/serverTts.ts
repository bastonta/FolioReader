// Text to speech on the Folio server: live synthesis (`/tts/synthesize`) and the tracks made
// in advance by `GenerateAudio` jobs (`/books/{id}/audio`). Mirrors the server's DTOs.

/** Audio formats of the server's text to speech. */
export type ServerAudioFormat = 'wav' | 'mp3' | 'opus';

/** A synthesis engine of `GET /tts` and its voices. */
export interface ServerTtsEngineInfo {
  /** `drama3`, `gemini`, … */
  engine: string;
  model: string;
  voices: string[];
  /** Languages of the voices (`ru`, `en`), sorted; asked for only when there are two or more. */
  languages: string[];
  /** Languages of each voice; empty for a voice that is not tied to a language (multilingual). */
  voiceLanguages: Record<string, string[]>;
  available: boolean;
}

/** `GET /tts`: what text to speech offers on the server. */
export interface ServerTtsInfo {
  enabled: boolean;
  available: boolean;
  model?: string | null;
  /** The engines and their voices, the default engine first (absent on older servers). */
  engines?: ServerTtsEngineInfo[];
  /** Engine of the default voice. */
  defaultEngine?: string | null;
  voices: string[];
  defaultVoice?: string | null;
  formats: ServerAudioFormat[];
  defaultFormat?: ServerAudioFormat | null;
  maxTextChars?: number | null;
}

/** A piece (sentence) of a synthesized passage: where it is in the text and in the audio. */
export interface TimedPiece {
  /** Start in the text, in Unicode code points (not UTF-16 units). */
  start: number;
  /** End (exclusive), in code points. */
  end: number;
  /** The original text of the piece. */
  text: string;
  /** What the synthesizer read (stress marks, numerals in words). */
  spoken: string;
  startMs: number;
  endMs: number;
}

export interface TtsSynthesizeRequest {
  text: string;
  voice?: string | null;
  language?: string | null;
  format?: ServerAudioFormat | null;
}

export interface TtsSynthesizeResponse {
  id: string;
  /** `/api/tts/audio/{file}` */
  audioUrl: string;
  format: ServerAudioFormat;
  mimeType: string;
  durationMs: number;
  voice: string;
  pieces: TimedPiece[];
}

/** A track made by a `GenerateAudio` job: one chapter (Chapters books) or spine document (EPUB). */
export interface AudioTrack {
  id: string;
  chapterId?: string | null;
  volume?: number | null;
  chapter?: number | null;
  spineIndex?: number | null;
  title?: string | null;
  voice: string;
  /** File extension: `mp3`, `opus`, `wav`. */
  format: string;
  mimeType: string;
  durationMs: number;
  fileSize: number;
  paragraphs: number;
  createdAt: string;
  /** The text of the section changed after the track was made. */
  outdated: boolean;
  audioUrl: string;
  manifestUrl: string;
}

export interface BookAudioListResponse {
  tracks: AudioTrack[];
  totalDurationMs: number;
}

export interface AudioManifestParagraph {
  kind: 'title' | 'heading' | 'paragraph';
  /** Chapters books: index in the chapter's `content` (`null` for the title). EPUB: index of the text block. */
  index?: number | null;
  /** The text that was read; piece offsets are code points into it. */
  text: string;
  startMs: number;
  endMs: number;
  pieces: TimedPiece[];
}

export interface AudioTrackManifest {
  track: AudioTrack;
  language?: string | null;
  paragraphs: AudioManifestParagraph[];
}

/** A track kept on the device (`audio_list_downloaded`). */
export interface DownloadedAudioTrack {
  track: AudioTrack;
  filePath: string;
}

/** Progress of `audio_download_tracks`. */
export interface AudioDownloadProgress {
  done: number;
  total: number;
  receivedBytes: number;
  totalBytes: number;
}

/**
 * Where read-aloud audio comes from: Piper voices on the device, Microsoft Edge voices online
 * (`services/edgeTtsClient.ts`), or the Folio server.
 */
export type TtsEngine = 'device' | 'edge' | 'server';
