import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, Loader2, Trash2, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { Select } from '../common/Select';
import { audioApi } from '../../api/audioApi';
import { getFreshAccessToken, getServerUrl, refreshAccessToken } from '../../api/tokenManager';
import { AUDIO_DOWNLOAD_CANCELLED, audioDownloads } from '../../services/audioDownloads';
import { bestTracks } from '../../services/serverTtsPlayer';
import { formatDuration } from '../../services/timeFormat';
import { engineName, resolveVoiceChoice, voiceForEngine, voiceLabel } from '../../utils/serverVoiceChoice';
import type { TtsPlaybackState } from '../../types/tts';
import type {
  AudioDownloadProgress,
  AudioTrack,
  DownloadedAudioTrack,
  ServerTtsInfo,
} from '../../types/serverTts';

const formatSize = (bytes: number) => {
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};

const sumBytes = (tracks: AudioTrack[]) => tracks.reduce((n, t) => n + (t.fileSize || 0), 0);
const sumSeconds = (tracks: AudioTrack[]) => tracks.reduce((n, t) => n + (t.durationMs || 0), 0) / 1000;

interface ServerTtsSectionProps {
  isOpen: boolean;
  /** The server book the open file is; `null`: not on the server (no audiobook then) */
  serverBookId: string | null;
  /** Whether a track belongs to the open file (a volume holds only some chapters) */
  trackBelongs: (track: AudioTrack) => boolean;
  /** Chosen server voice; absent: the server's default */
  voice?: string;
  onVoiceChange: (voice: string | undefined) => void;
  /** Language of the book (`ru`, `en-US`): only voices that read it are listed */
  bookLanguage?: string | null;
  /** Called after audio was downloaded or removed */
  onAudioChanged: () => void;
  playbackState: TtsPlaybackState;
  onStop: () => void;
}

/**
 * Server voices and the book's audiobook: the tracks a `GenerateAudio` job made on the
 * server, which can be downloaded for listening offline.
 */
export const ServerTtsSection: React.FC<ServerTtsSectionProps> = ({
  isOpen,
  serverBookId,
  trackBelongs,
  voice,
  onVoiceChange,
  bookLanguage = null,
  onAudioChanged,
  playbackState,
  onStop,
}) => {
  const { t, resolvedLanguage } = useTranslation();
  /** `undefined`: loading; `null`: the server cannot be reached */
  const [info, setInfo] = useState<ServerTtsInfo | null | undefined>(undefined);
  /** `undefined`: loading; `null`: the server cannot be reached */
  const [remote, setRemote] = useState<AudioTrack[] | null | undefined>(undefined);
  const [downloaded, setDownloaded] = useState<DownloadedAudioTrack[]>([]);
  const [progress, setProgress] = useState<AudioDownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveVoice = voice ?? info?.defaultVoice ?? null;

  const refreshDownloaded = useCallback(async () => {
    if (!serverBookId) return setDownloaded([]);
    try {
      setDownloaded(await audioDownloads.list(serverBookId));
    } catch (err) {
      setError(String(err));
    }
  }, [serverBookId]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    audioApi
      .getTtsInfo()
      .then((value) => !cancelled && setInfo(value))
      .catch(() => !cancelled && setInfo(null));
    void refreshDownloaded();
    return () => {
      cancelled = true;
    };
  }, [isOpen, refreshDownloaded]);

  // Tracks of the chosen voice on the server
  useEffect(() => {
    if (!isOpen || !serverBookId || info === undefined) return;
    if (info === null) return setRemote(null);
    let cancelled = false;
    setRemote(undefined);
    audioApi
      .listTracks(serverBookId, { voice: effectiveVoice })
      .then((r) => !cancelled && setRemote(r.tracks))
      .catch(() => !cancelled && setRemote(null));
    return () => {
      cancelled = true;
    };
  }, [isOpen, serverBookId, info, effectiveVoice]);

  const bookTracks = useMemo(
    () => (remote ? bestTracks(remote.filter((tr) => trackBelongs(tr))) : []),
    [remote, trackBelongs],
  );
  const current = bookTracks.filter((tr) => !tr.outdated);
  const outdatedCount = bookTracks.length - current.length;
  const downloadedIds = useMemo(() => new Set(downloaded.map((d) => d.track.id)), [downloaded]);
  const missing = current.filter((tr) => !downloadedIds.has(tr.id));
  const onDevice = downloaded
    .map((d) => d.track)
    .filter((tr) => trackBelongs(tr) && (effectiveVoice === null || tr.voice === effectiveVoice));

  // Engine (only when there is a choice), then a voice that reads the book's language
  const choice = resolveVoiceChoice(info ?? undefined, voice ?? null, bookLanguage);
  /** The server's default voice is kept as absent, so a later change of default applies */
  const chooseVoice = (next: string | null) =>
    onVoiceChange(next && next !== info?.defaultVoice ? next : undefined);
  // Voices of downloaded audiobooks the server does not offer (offline, or a removed voice)
  const offlineVoices = useMemo(() => {
    const offered = new Set(info?.voices ?? []);
    return [...new Set(downloaded.map((d) => d.track.voice))].filter((v) => !offered.has(v));
  }, [info, downloaded]);

  const languageName = (lang: string) => {
    try {
      const name = new Intl.DisplayNames([resolvedLanguage], { type: 'language' }).of(lang) ?? lang;
      return name.charAt(0).toLocaleUpperCase(resolvedLanguage) + name.slice(1);
    } catch {
      return lang;
    }
  };
  const voiceOption = (v: string) => {
    const name = voiceLabel(v, choice.engine);
    return { value: v, label: v === info?.defaultVoice ? t('tts.serverDefaultMark', { name }) : name };
  };
  const voiceGroups = [
    { label: choice.language ? languageName(choice.language) : '', options: choice.own.map(voiceOption) },
    { label: t('tts.serverMultilingual'), options: choice.multilingual.map(voiceOption) },
    { label: t('tts.serverOtherLanguages'), options: choice.other ? [voiceOption(choice.other)] : [] },
    { label: t('tts.serverOfflineVoices'), options: offlineVoices.map((v) => ({ value: v, label: v })) },
  ].filter((g) => g.options.length > 0);

  const handleDownload = async () => {
    if (!serverBookId || missing.length === 0) return;
    const serverUrl = getServerUrl();
    if (!serverUrl) return;
    setError(null);
    setProgress({ done: 0, total: missing.length, receivedBytes: 0, totalBytes: sumBytes(missing) });
    const run = async (token: string | null) =>
      audioDownloads.download({ serverUrl, token, serverBookId, tracks: missing }, setProgress);
    try {
      try {
        await run(await getFreshAccessToken());
      } catch (err) {
        if (typeof err !== 'string' || !err.startsWith('UNAUTHORIZED')) throw err;
        await run(await refreshAccessToken());
      }
    } catch (err) {
      if (err !== AUDIO_DOWNLOAD_CANCELLED) {
        setError(t('tts.audiobookDownloadFailed', { error: String((err as { message?: string })?.message ?? err) }));
      }
    } finally {
      setProgress(null);
      await refreshDownloaded();
      onAudioChanged();
    }
  };

  const handleDelete = async () => {
    if (!serverBookId) return;
    setError(null);
    try {
      if (playbackState !== 'idle') onStop();
      await audioDownloads.remove(serverBookId, effectiveVoice);
    } catch (err) {
      setError(String(err));
    } finally {
      await refreshDownloaded();
      onAudioChanged();
    }
  };

  const percent =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100))
      : 0;

  return (
    <>
      {choice.showEngine && (
        <div className="settings-section">
          <label className="settings-label">{t('tts.serverEngine')}</label>
          <Select<string>
            value={choice.engine?.engine ?? ''}
            onChange={(id) => {
              const engine = choice.engines.find((e) => e.engine === id);
              if (engine) chooseVoice(voiceForEngine(info ?? undefined, engine, bookLanguage));
            }}
            options={choice.engines.map((e) => {
              const name = e.engine === info?.defaultEngine ? t('tts.serverDefaultMark', { name: engineName(e) }) : engineName(e);
              return {
                value: e.engine,
                label: e.available ? name : t('tts.serverEngineUnavailable', { name }),
                subtext: e.model,
              };
            })}
            aria-label={t('tts.serverEngine')}
          />
        </div>
      )}
      <div className="settings-section">
        <label className="settings-label">{t('tts.serverVoice')}</label>
        <Select<string>
          value={choice.voice ?? effectiveVoice ?? ''}
          onChange={(val) => chooseVoice(val || null)}
          disabled={voiceGroups.length === 0}
          placeholder={t('tts.serverDefaultVoicePlain')}
          {...(voiceGroups.length === 1
            ? { options: voiceGroups[0].options }
            : { groups: voiceGroups.map((g) => ({ ...g, label: g.label || t('tts.serverVoices') })) })}
          aria-label={t('tts.serverVoice')}
        />
        {info === undefined && (
          <p className="tts-hint">
            <Loader2 size={12} className="spinner" /> {t('tts.loading')}
          </p>
        )}
        {info === null && <p className="tts-hint">{t('tts.serverUnavailable')}</p>}
        {info && !info.enabled && <p className="tts-hint">{t('tts.serverDisabled')}</p>}
        {info?.enabled && <p className="tts-hint">{t('tts.serverHint')}</p>}
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('tts.audiobook')}</label>
        {!serverBookId ? (
          <p className="tts-hint">{t('tts.audiobookNotOnServer')}</p>
        ) : remote === undefined ? (
          <p className="tts-hint">
            <Loader2 size={12} className="spinner" /> {t('tts.loading')}
          </p>
        ) : (
          <>
            {remote !== null &&
              (current.length === 0 ? (
                <p className="tts-hint">{t('tts.audiobookNone')}</p>
              ) : (
                <p className="tts-hint">
                  {t('tts.audiobookSummary', {
                    count: current.length,
                    duration: formatDuration(sumSeconds(current), t),
                    size: formatSize(sumBytes(current)),
                  })}
                </p>
              ))}
            {outdatedCount > 0 && <p className="tts-hint">{t('tts.audiobookOutdated', { count: outdatedCount })}</p>}
            {onDevice.length > 0 && (
              <p className="tts-hint">
                {remote !== null && current.length > 0
                  ? t('tts.audiobookOnDevice', {
                      count: current.length - missing.length,
                      total: current.length,
                    })
                  : t('tts.audiobookOnDeviceOffline', {
                      count: onDevice.length,
                      duration: formatDuration(sumSeconds(onDevice), t),
                    })}
              </p>
            )}
            {remote !== null && current.length > 0 && missing.length === 0 && (
              <p className="tts-hint">{t('tts.audiobookDownloaded')}</p>
            )}

            <div className="tts-audiobook-actions">
              {progress ? (
                <>
                  <span className="tts-voice-progress">
                    <Loader2 size={14} className="spinner" />
                    {t('tts.audiobookDownloading', {
                      done: progress.done,
                      total: progress.total,
                      percent,
                    })}
                  </span>
                  <button
                    type="button"
                    className="tts-icon-btn"
                    onClick={() => serverBookId && void audioDownloads.cancel(serverBookId)}
                    title={t('tts.audiobookCancel')}
                    aria-label={t('tts.audiobookCancel')}
                  >
                    <X size={15} />
                  </button>
                </>
              ) : (
                <>
                  {missing.length > 0 && (
                    <button type="button" className="tts-download-btn" onClick={handleDownload}>
                      <Download size={14} />
                      <span>
                        {t(missing.length < current.length ? 'tts.audiobookDownloadRest' : 'tts.audiobookDownload', {
                          size: formatSize(sumBytes(missing)),
                        })}
                      </span>
                    </button>
                  )}
                  {onDevice.length > 0 && (
                    <button type="button" className="tts-download-btn" onClick={handleDelete}>
                      <Trash2 size={14} />
                      <span>{t('tts.audiobookDelete')}</span>
                    </button>
                  )}
                </>
              )}
            </div>
            {progress && (
              <div className="tts-progress-bar" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                <div className="tts-progress-fill" style={{ width: `${percent}%` }} />
              </div>
            )}
          </>
        )}
        {error && <p className="tts-error">{error}</p>}
      </div>
    </>
  );
};
