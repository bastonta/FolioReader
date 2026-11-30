import { Channel, invoke } from '@tauri-apps/api/core';
import { apiGet } from '../api/client';
import { getFreshAccessToken, getServerUrl, refreshAccessToken } from '../api/tokenManager';
import {
  DEVICE_TTS_PACK_ID,
  type DeviceModelPack,
  type DeviceModelsResponse,
  type InstalledTtsPack,
  type TtsAudio,
  type TtsFileProgress,
  type TtsVoice,
} from '../types/tts';

/** Thrown when the device voices are not installed or the chosen one is not among them. */
export class TtsNoVoiceError extends Error {
  constructor() {
    super('No text-to-speech voice is installed');
    this.name = 'TtsNoVoiceError';
  }
}

/** Decodes `tts_synthesize` output: `u32` LE sample rate, then mono `f32` LE samples. */
const decodePcm = (buffer: ArrayBuffer): TtsAudio => {
  if (buffer.byteLength < 4) throw new Error('Speech synthesis returned no audio');
  const sampleRate = new DataView(buffer).getUint32(0, true);
  const count = Math.floor((buffer.byteLength - 4) / 4);
  // Copy: the samples start at byte 4, which a Float32Array view of the buffer would
  // need to be aligned to anyway, and the copy is cheap next to synthesis.
  const samples = new Float32Array(count);
  const view = new DataView(buffer, 4);
  for (let i = 0; i < count; i++) samples[i] = view.getFloat32(i * 4, true);
  return { sampleRate, samples };
};

const isUnauthorized = (err: unknown) => typeof err === 'string' && err.startsWith('UNAUTHORIZED');

/**
 * Silero voices on the device (`tts.rs`): one pack of models, downloaded from the Folio server
 * and run offline.
 */
export const ttsService = {
  installedPack(): Promise<InstalledTtsPack | null> {
    return invoke<InstalledTtsPack | null>('tts_installed_pack');
  },

  listVoices(): Promise<TtsVoice[]> {
    return invoke<TtsVoice[]>('tts_list_voices');
  },

  /** The pack the connected server offers; null when it offers none. */
  async serverPack(): Promise<DeviceModelPack | null> {
    const res = await apiGet<DeviceModelsResponse>('/tts/device-models');
    return res.packs.find((p) => p.id === DEVICE_TTS_PACK_ID) ?? null;
  },

  /**
   * Downloads the pack file by file (each request with a fresh token: the whole download can
   * outlast one), then installs it. Files already downloaded intact are kept, so running it
   * again after a failure resumes.
   */
  async downloadPack(
    pack: DeviceModelPack,
    onProgress?: (received: number, total: number) => void,
  ): Promise<InstalledTtsPack> {
    const serverUrl = getServerUrl();
    if (!serverUrl) throw new Error('No Folio server is configured');
    const total = pack.files.reduce((sum, f) => sum + f.size, 0);
    let done = 0;
    for (const file of pack.files) {
      const channel = new Channel<TtsFileProgress>();
      channel.onmessage = (p) => onProgress?.(done + p.received, total);
      const run = (token: string | null) =>
        invoke('tts_download_pack_file', { serverUrl, token, packId: pack.id, file, onProgress: channel });
      try {
        await run(await getFreshAccessToken());
      } catch (err) {
        if (!isUnauthorized(err)) throw err;
        await run(await refreshAccessToken());
      }
      done += file.size;
      onProgress?.(done, total);
    }
    return invoke<InstalledTtsPack>('tts_install_pack', { manifest: pack });
  },

  deletePack(): Promise<void> {
    return invoke('tts_delete_pack');
  },

  async synthesize(voiceId: string, text: string, speed: number): Promise<TtsAudio> {
    try {
      const buffer = await invoke<ArrayBuffer>('tts_synthesize', { voiceId, text, speed });
      return decodePcm(buffer);
    } catch (err) {
      if (typeof err === 'string' && (err.includes('not installed') || err.startsWith('Unknown voice'))) {
        throw new TtsNoVoiceError();
      }
      throw err;
    }
  },
};
