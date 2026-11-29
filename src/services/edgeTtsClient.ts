import { EDGE_VOICES, EdgeNoAudioError, synthesizeEdgeSpeech, type EdgeVoice } from '../libs/edgeTTS';
import type { TtsLang } from '../types/tts';
import { detectLang, type Synthesize } from './ttsPlayer';

/** Voices used for a language until another is chosen. */
export const EDGE_DEFAULT_VOICES: Record<TtsLang, string> = {
  ru: 'ru-RU-SvetlanaNeural',
  en: 'en-US-AriaNeural',
};

/** Edge voices cannot be reached (offline, or the service refused): nothing to read with. */
export class EdgeTtsUnavailableError extends Error {
  /** What went wrong in the connection */
  readonly reason: unknown;

  constructor(reason: unknown) {
    super(`Edge voices cannot be reached: ${reason instanceof Error ? reason.message : String(reason)}`);
    this.name = 'EdgeTtsUnavailableError';
    this.reason = reason;
  }
}

const voiceById = new Map(EDGE_VOICES.map((v) => [v.id, v]));

export interface EdgeTtsClientOptions {
  /** Voice chosen for each language (`EdgeVoice.id`); the defaults fill the gaps */
  getVoices: () => Partial<Record<TtsLang, string>>;
}

/**
 * Online read-aloud with Microsoft Edge voices (`libs/edgeTTS.ts`): the voice of the language
 * of each utterance (Cyrillic → Russian, Latin → English), the speed applied by the service.
 * A sentence Edge answers without audio is skipped; failing to reach Edge stops playback.
 */
export class EdgeTTSClient {
  readonly #options: EdgeTtsClientOptions;

  constructor(options: EdgeTtsClientOptions) {
    this.#options = options;
  }

  /** The voice that reads text of `lang`. */
  voiceFor(lang: TtsLang): EdgeVoice {
    const chosen = this.#options.getVoices()[lang];
    return voiceById.get(chosen ?? '') ?? voiceById.get(EDGE_DEFAULT_VOICES[lang])!;
  }

  readonly synthesize: Synthesize = async (utterance, speed) => {
    const voice = this.voiceFor(detectLang(utterance.text, utterance.lang) ?? 'en');
    try {
      return await synthesizeEdgeSpeech({ voice, text: utterance.text, rate: Math.round(speed * 100) / 100 });
    } catch (err) {
      // Nothing to say for this sentence (e.g. only symbols Edge does not read): skip it
      if (err instanceof EdgeNoAudioError) return new Blob([], { type: 'audio/mpeg' });
      throw new EdgeTtsUnavailableError(err);
    }
  };
}
