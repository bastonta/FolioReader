/** Language of a text-to-speech voice. */
export type TtsLang = 'ru' | 'en';

/** The model pack FolioReader runs on the device (Silero v5, Russian). */
export const DEVICE_TTS_PACK_ID = 'silero-v5-ru';

/** A voice of the installed pack (`tts_list_voices`). */
export interface TtsVoice {
  id: string;
  lang: TtsLang;
  name: string;
  gender: 'female' | 'male';
}

/** The pack installed on the device (`tts_installed_pack`). */
export interface InstalledTtsPack {
  id: string;
  version: number;
  sizeBytes: number;
  voices: TtsVoice[];
}

/** A file of a model pack, as the server lists it. */
export interface DeviceModelFile {
  name: string;
  size: number;
  sha256: string;
}

/** A model pack the Folio server offers for reading aloud on the device (`GET /tts/device-models`). */
export interface DeviceModelPack {
  id: string;
  /** Grows when the files change: an installed pack of a lower version is outdated */
  version: number;
  language: string;
  license: string;
  voices: { id: string; name: string; gender: 'female' | 'male' }[];
  files: DeviceModelFile[];
}

export interface DeviceModelsResponse {
  packs: DeviceModelPack[];
}

/** Progress of `tts_download_pack_file`, sent over its channel. */
export interface TtsFileProgress {
  received: number;
  total: number;
}

/** Audio returned by `tts_synthesize`: mono samples in [-1, 1]. */
export interface TtsAudio {
  sampleRate: number;
  samples: Float32Array<ArrayBuffer>;
}

export type TtsPlaybackState = 'idle' | 'loading' | 'playing' | 'paused';
