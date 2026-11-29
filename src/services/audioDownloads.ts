import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  AudioDownloadProgress,
  AudioTrack,
  AudioTrackManifest,
  DownloadedAudioTrack,
} from '../types/serverTts';

/** Error string of `audio_download_tracks` when the download was cancelled. */
export const AUDIO_DOWNLOAD_CANCELLED = 'AUDIO_DOWNLOAD_CANCELLED';

/**
 * Tracks of books read aloud on the server, kept on the device for offline listening
 * (`audio_tracks.rs`). Books are identified by their server id: copies of one book (volumes)
 * share its audio.
 */
export const audioDownloads = {
  async download(
    options: {
      serverUrl: string;
      token: string | null;
      serverBookId: string;
      tracks: AudioTrack[];
    },
    onProgress?: (progress: AudioDownloadProgress) => void,
  ): Promise<void> {
    const channel = new Channel<AudioDownloadProgress>();
    if (onProgress) channel.onmessage = onProgress;
    await invoke('audio_download_tracks', {
      serverUrl: options.serverUrl,
      token: options.token,
      serverBookId: options.serverBookId,
      tracks: options.tracks,
      onProgress: channel,
    });
  },

  cancel(serverBookId: string): Promise<void> {
    return invoke('audio_cancel_download', { serverBookId });
  },

  list(serverBookId: string): Promise<DownloadedAudioTrack[]> {
    return invoke<DownloadedAudioTrack[]>('audio_list_downloaded', { serverBookId });
  },

  async readManifest(serverBookId: string, trackId: string): Promise<AudioTrackManifest> {
    const json = await invoke<string>('audio_read_manifest', { serverBookId, trackId });
    return JSON.parse(json) as AudioTrackManifest;
  },

  readAudio(serverBookId: string, trackId: string): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>('audio_read_track', { serverBookId, trackId });
  },

  /** Removes the book's audio of one voice, or all of it. */
  remove(serverBookId: string, voice?: string | null): Promise<void> {
    return invoke('audio_delete_downloaded', { serverBookId, voice: voice ?? null });
  },
};
