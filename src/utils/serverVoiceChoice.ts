import type { ServerTtsEngineInfo as TtsEngineInfo, ServerTtsInfo as TtsInfo } from '../types/serverTts';

/**
 * Copy of `web/src/audio/voiceChoice.ts` of the Folio server repository (without
 * `languageName`: display names come from the translations here): keep the two the same.
 *
 * Choosing a server voice: the engine (asked only when the server has two or more), then a
 * voice of the engine. The book's language picks which voices are listed: those of the
 * language and those not tied to one (multilingual). When no voice of the engine speaks the
 * book's language, or the language is unknown, every voice is listed.
 */

/** Engines of `info`; one nameless engine with every voice for servers that list no engines. */
export function voiceEngines(info: TtsInfo | undefined): TtsEngineInfo[] {
  if (!info) return [];
  if (info.engines && info.engines.length > 0) return info.engines;
  if (info.voices.length === 0) return [];
  return [
    { engine: '', model: info.model ?? '', voices: info.voices, languages: [], voiceLanguages: {}, available: info.available },
  ];
}

/** `ru-RU` → `ru`. */
export const primaryLanguage = (tag: string | null | undefined): string | null =>
  tag?.trim().split(/[-_]/)[0]?.toLowerCase() || null;

const languagesOf = (engine: TtsEngineInfo, voice: string) => engine.voiceLanguages?.[voice] ?? [];

/** Whether `voice` of `engine` reads `language` (a multilingual voice reads every language). */
const speaks = (engine: TtsEngineInfo, voice: string, language: string | null): boolean => {
  const languages = languagesOf(engine, voice);
  return !language || languages.length === 0 || languages.includes(language);
};

/** The book's language when some voice of `engine` is tied to it, else `null` (no filter). */
function filterLanguage(engine: TtsEngineInfo, bookLanguage: string | null): string | null {
  const language = primaryLanguage(bookLanguage);
  return language && (engine.languages ?? []).includes(language) ? language : null;
}

/** Voices of `engine` for `language`: those of the language first, then multilingual ones. */
function voicesFor(engine: TtsEngineInfo, language: string | null) {
  const own: string[] = [];
  const multilingual: string[] = [];
  for (const voice of engine.voices) {
    if (!speaks(engine, voice, language)) continue;
    (languagesOf(engine, voice).length === 0 ? multilingual : own).push(voice);
  }
  return { own, multilingual };
}

export interface VoiceChoice {
  engines: TtsEngineInfo[];
  /** Engine of the chosen voice. */
  engine: TtsEngineInfo | null;
  showEngine: boolean;
  /** Language the voices are listed for (the book's), `null` when every voice is listed. */
  language: string | null;
  /** Voices of the language (or of no language when `language` is `null`). */
  own: string[];
  /** Voices not tied to a language. */
  multilingual: string[];
  /** The chosen voice when it is not among the listed ones (it reads another language). */
  other: string | null;
  /** The voice in effect: the chosen one, else the server's default. */
  voice: string | null;
}

export function resolveVoiceChoice(
  info: TtsInfo | undefined,
  chosenVoice: string | null,
  bookLanguage: string | null,
): VoiceChoice {
  const engines = voiceEngines(info);
  const voice = chosenVoice ?? info?.defaultVoice ?? null;
  const engine =
    (voice ? engines.find((e) => e.voices.includes(voice)) : undefined) ??
    engines.find((e) => e.engine === info?.defaultEngine) ??
    engines[0] ??
    null;
  if (!engine) {
    return { engines, engine: null, showEngine: false, language: null, own: [], multilingual: [], other: null, voice };
  }
  const language = filterLanguage(engine, bookLanguage);
  const { own, multilingual } = voicesFor(engine, language);
  const listed = voice !== null && (own.includes(voice) || multilingual.includes(voice));
  return {
    engines,
    engine,
    showEngine: engines.length > 1,
    language,
    own,
    multilingual,
    other: voice && !listed && engine.voices.includes(voice) ? voice : null,
    voice,
  };
}

/**
 * Voice to switch to when `engine` is chosen: the server's default when it is the engine's and
 * reads the book's language, else the first voice of the language, else the first voice.
 */
export function voiceForEngine(
  info: TtsInfo | undefined,
  engine: TtsEngineInfo,
  bookLanguage: string | null,
): string | null {
  const language = filterLanguage(engine, bookLanguage);
  const fallback = info?.defaultVoice;
  if (fallback && engine.voices.includes(fallback) && speaks(engine, fallback, language)) return fallback;
  const { own, multilingual } = voicesFor(engine, language);
  return own[0] ?? multilingual[0] ?? engine.voices[0] ?? null;
}

const ENGINE_NAMES: Record<string, string> = {
  drama3: 'Drama 3',
  qwen3: 'Qwen3-TTS',
  cosyvoice3: 'CosyVoice3',
  gemini: 'Gemini',
};

/** `Drama 3`, `Gemini`, else the engine's identifier. */
export const engineName = (engine: TtsEngineInfo): string =>
  ENGINE_NAMES[engine.engine] ?? (engine.engine || engine.model || 'Server');

/**
 * `voice` as shown under its engine: without the `{engine}:` prefix the server gives voices of
 * engines that share reference clips (`qwen3:enzo` → `enzo`).
 */
export const voiceLabel = (voice: string, engine: TtsEngineInfo | null | undefined): string =>
  engine?.engine && voice.startsWith(`${engine.engine}:`) ? voice.slice(engine.engine.length + 1) : voice;
