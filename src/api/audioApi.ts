import { apiFetch, apiGet, apiGetBytes } from './client';
import type {
  AudioTrackManifest,
  BookAudioListResponse,
  ServerAudioFormat,
  ServerTtsInfo,
  TtsSynthesizeRequest,
  TtsSynthesizeResponse,
} from '../types/serverTts';

/** Text to speech of the Folio server and the books it read aloud in advance. */
export const audioApi = {
  /** What text to speech offers on the server (voices, formats, limits). */
  getTtsInfo(): Promise<ServerTtsInfo> {
    return apiGet<ServerTtsInfo>('/tts');
  },

  /**
   * Synthesizes a passage (cached on the server) and returns its audio URL with sentence
   * timings. Synthesis can take many seconds: the request has no timeout of its own, abort it
   * with `signal`.
   */
  synthesize(request: TtsSynthesizeRequest, signal: AbortSignal): Promise<TtsSynthesizeResponse> {
    return apiFetch<TtsSynthesizeResponse>('/tts/synthesize', {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    });
  },

  /** Tracks made by `GenerateAudio` jobs (one per chapter or EPUB document). */
  listTracks(
    bookId: string,
    params: { voice?: string | null; format?: ServerAudioFormat | null } = {},
  ): Promise<BookAudioListResponse> {
    const query = new URLSearchParams();
    if (params.voice) query.set('voice', params.voice);
    if (params.format) query.set('format', params.format);
    const suffix = query.toString() ? `?${query}` : '';
    return apiGet<BookAudioListResponse>(`/books/${encodeURIComponent(bookId)}/audio${suffix}`);
  },

  getManifest(bookId: string, trackId: string): Promise<AudioTrackManifest> {
    return apiGet<AudioTrackManifest>(
      `/books/${encodeURIComponent(bookId)}/audio/${encodeURIComponent(trackId)}`,
    );
  },

  /** Audio bytes of a URL the server gave (`audioUrl` of a synthesis or a track). */
  fetchAudio(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    return apiGetBytes(url, { signal });
  },
};
