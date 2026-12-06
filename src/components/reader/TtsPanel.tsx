import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Cloud, Download, Globe, Loader2, Minus, Pause, Play, Plus, Smartphone, Square, Trash2, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { Select } from '../common/Select';
import { ttsService } from '../../services/ttsService';
import { ServerTtsSection } from './ServerTtsSection';
import { EdgeTtsSection } from './EdgeTtsSection';
import type { AudioTrack, TtsEngine } from '../../types/serverTts';
import type { ReaderSettings } from '../../types/reader';
import type { DeviceModelPack, InstalledTtsPack, TtsPlaybackState } from '../../types/tts';

export const TTS_MIN_SPEED = 0.5;
export const TTS_MAX_SPEED = 2;
const SPEED_STEP = 0.1;

const formatMegabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

const packBytes = (pack: DeviceModelPack) => pack.files.reduce((sum, f) => sum + f.size, 0);

/** What the server offers: its pack, none, or unknown (offline, no server) */
type ServerPackState = { status: 'loading' } | { status: 'ready'; pack: DeviceModelPack | null } | { status: 'unavailable' };

interface TtsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
  playbackState: TtsPlaybackState;
  onPlay: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  settings: ReaderSettings;
  onUpdateSettings: (newSettings: Partial<ReaderSettings>) => void;
  /** Where the audio comes from now (see `resolveTtsEngine`) */
  engine: TtsEngine;
  /** A Folio server is configured: its voices can be chosen */
  serverConfigured: boolean;
  /** The server book the open file is; `null`: not on the server */
  serverBookId: string | null;
  /** Whether a server track belongs to the open file */
  trackBelongs: (track: AudioTrack) => boolean;
  /** Called after the book's audio was downloaded or removed */
  onAudioChanged: () => void;
  /** Language of the open book, to list server voices of it first */
  bookLanguage?: string | null;
}

/**
 * Where read-aloud audio comes from: the chosen engine; without a choice, the device when a
 * device voice was set up before, the server otherwise. Never the server without one. Edge
 * voices send the text to Microsoft, so they are used only when chosen.
 */
export const resolveTtsEngine = (settings: ReaderSettings, serverConfigured: boolean): TtsEngine => {
  if (settings.ttsEngine === 'edge') return 'edge';
  if (!serverConfigured) return 'device';
  if (settings.ttsEngine) return settings.ttsEngine;
  return settings.ttsVoiceRu ? 'device' : 'server';
};

/** Read-aloud controls of the reader: playback, speed, and the voices to download. */
export const TtsPanel: React.FC<TtsPanelProps> = ({
  isOpen,
  onClose,
  triggerRef,
  playbackState,
  onPlay,
  onPause,
  onResume,
  onStop,
  settings,
  onUpdateSettings,
  engine,
  serverConfigured,
  serverBookId,
  trackBelongs,
  onAudioChanged,
  bookLanguage = null,
}) => {
  const { t } = useTranslation();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [installed, setInstalled] = useState<InstalledTtsPack | null | undefined>(undefined);
  const [serverPack, setServerPack] = useState<ServerPackState>({ status: 'loading' });
  /** Percent while the voices download, null while they are installed */
  const [download, setDownload] = useState<{ percent: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const updateSettingsRef = useRef(onUpdateSettings);
  updateSettingsRef.current = onUpdateSettings;

  const refreshInstalled = useCallback(async () => {
    try {
      const pack = await ttsService.installedPack();
      setInstalled(pack);
      // A voice of an earlier engine (Piper) or none yet: take the first one of the pack.
      const current = settingsRef.current.ttsVoiceRu;
      if (pack && pack.voices.length > 0 && !pack.voices.some((v) => v.id === current)) {
        updateSettingsRef.current({ ttsVoiceRu: pack.voices[0].id });
      }
    } catch (err) {
      setError(String(err));
    }
  }, []);

  useEffect(() => {
    if (!isOpen || engine !== 'device') return;
    void refreshInstalled();
    if (!serverConfigured) {
      setServerPack({ status: 'unavailable' });
      return;
    }
    let cancelled = false;
    setServerPack({ status: 'loading' });
    ttsService
      .serverPack()
      .then((pack) => !cancelled && setServerPack({ status: 'ready', pack }))
      .catch(() => !cancelled && setServerPack({ status: 'unavailable' }));
    return () => {
      cancelled = true;
    };
  }, [isOpen, engine, serverConfigured, refreshInstalled]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const handlePointerDown = (e: PointerEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        (!triggerRef?.current || !triggerRef.current.contains(e.target as Node))
      ) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('pointerdown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [isOpen, onClose, triggerRef]);

  const handleDownload = async (pack: DeviceModelPack) => {
    setError(null);
    setDownload({ percent: 0 });
    try {
      if (playbackState !== 'idle' && installed) onStop();
      await ttsService.downloadPack(pack, (received, total) => {
        setDownload({ percent: received >= total ? null : Math.min(99, Math.floor((received / Math.max(1, total)) * 100)) });
      });
    } catch (err) {
      setError(t('tts.voiceDownloadFailed', { error: String((err as { message?: string })?.message ?? err) }));
    } finally {
      setDownload(null);
      await refreshInstalled();
    }
  };

  const handleDelete = async () => {
    setError(null);
    try {
      if (playbackState !== 'idle') onStop();
      await ttsService.deletePack();
      onUpdateSettings({ ttsVoiceRu: undefined });
    } catch (err) {
      setError(String(err));
    } finally {
      await refreshInstalled();
    }
  };

  if (!isOpen) return null;

  const speed = settings.ttsSpeed ?? 1;
  const setSpeed = (value: number) => {
    const rounded = Math.round(value * 10) / 10;
    onUpdateSettings({ ttsSpeed: Math.min(TTS_MAX_SPEED, Math.max(TTS_MIN_SPEED, rounded)) });
  };
  const voices = installed?.voices ?? [];
  const hasVoice = engine !== 'device' || voices.some((v) => v.id === settings.ttsVoiceRu);
  const offered = serverPack.status === 'ready' ? serverPack.pack : null;
  const update = installed && offered && offered.version > installed.version ? offered : null;
  const setEngine = (next: TtsEngine) => {
    if (next === engine) return;
    if (playbackState !== 'idle') onStop();
    onUpdateSettings({ ttsEngine: next });
  };

  return (
    <>
      <div className="settings-popover-backdrop" onClick={onClose} aria-hidden="true" />
      <div
        className="settings-popover tts-popover"
        ref={popoverRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('tts.readAloud')}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="settings-header-bar">
          <div className="settings-drag-handle" />
          <div className="settings-header-title-row">
            <h3 className="settings-title">{t('tts.readAloud')}</h3>
            <button
              type="button"
              className="settings-close-btn"
              onClick={onClose}
              title={t('common.close')}
              aria-label={t('common.close')}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="settings-section">
          <label className="settings-label">{t('tts.engine')}</label>
          <div className="segmented-control">
            <button
              type="button"
              className={`segmented-btn ${engine === 'device' ? 'active' : ''}`}
              onClick={() => setEngine('device')}
            >
              <Smartphone size={16} />
              <span>{t('tts.engineDevice')}</span>
            </button>
            <button
              type="button"
              className={`segmented-btn ${engine === 'edge' ? 'active' : ''}`}
              onClick={() => setEngine('edge')}
            >
              <Globe size={16} />
              <span>{t('tts.engineEdge')}</span>
            </button>
            {serverConfigured && (
              <button
                type="button"
                className={`segmented-btn ${engine === 'server' ? 'active' : ''}`}
                onClick={() => setEngine('server')}
              >
                <Cloud size={16} />
                <span>{t('tts.engineServer')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Playback */}
        <div className="tts-controls">
          {playbackState === 'idle' ? (
            <button type="button" className="tts-primary-btn" onClick={onPlay} disabled={!hasVoice}>
              <Play size={16} />
              <span>{t('tts.play')}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                className="tts-primary-btn"
                onClick={playbackState === 'paused' ? onResume : onPause}
              >
                {playbackState === 'loading' ? (
                  <Loader2 size={16} className="spinner" />
                ) : playbackState === 'paused' ? (
                  <Play size={16} />
                ) : (
                  <Pause size={16} />
                )}
                <span>
                  {playbackState === 'loading'
                    ? t('tts.loading')
                    : playbackState === 'paused'
                      ? t('tts.resume')
                      : t('tts.pause')}
                </span>
              </button>
              <button
                type="button"
                className="tts-icon-btn"
                onClick={onStop}
                title={t('tts.stop')}
                aria-label={t('tts.stop')}
              >
                <Square size={16} />
              </button>
            </>
          )}
        </div>
        {engine === 'device' && installed === null && !download && <p className="tts-hint">{t('tts.noVoice')}</p>}

        {/* Speed */}
        <div className="settings-section">
          <div className="settings-row-between">
            <label className="settings-label">{t('tts.speed')}</label>
            <span className="settings-val-text">{speed.toFixed(1)}×</span>
          </div>
          <div className="stepper-control">
            <button
              type="button"
              className="stepper-btn"
              onClick={() => setSpeed(speed - SPEED_STEP)}
              aria-label={t('tts.speed')}
            >
              <Minus size={16} />
            </button>
            <input
              type="range"
              min={TTS_MIN_SPEED}
              max={TTS_MAX_SPEED}
              step={SPEED_STEP}
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              className="settings-slider"
              aria-label={t('tts.speed')}
            />
            <button
              type="button"
              className="stepper-btn"
              onClick={() => setSpeed(speed + SPEED_STEP)}
              aria-label={t('tts.speed')}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>

        {engine === 'server' ? (
          <ServerTtsSection
            isOpen={isOpen}
            serverBookId={serverBookId}
            trackBelongs={trackBelongs}
            voice={settings.ttsServerVoice}
            onVoiceChange={(voice) => onUpdateSettings({ ttsServerVoice: voice })}
            bookLanguage={bookLanguage}
            onAudioChanged={onAudioChanged}
            playbackState={playbackState}
            onStop={onStop}
          />
        ) : engine === 'edge' ? (
          <EdgeTtsSection settings={settings} onUpdateSettings={onUpdateSettings} />
        ) : (
          <>
        {installed && (
          <div className="settings-section">
            <label className="settings-label">{t('tts.deviceVoice')}</label>
            <Select<string>
              value={hasVoice ? settings.ttsVoiceRu! : (voices[0]?.id ?? '')}
              onChange={(val) => onUpdateSettings({ ttsVoiceRu: val || undefined })}
              options={voices.map((v) => ({
                value: v.id,
                label: `${v.name} · ${v.gender === 'female' ? t('tts.female') : t('tts.male')}`,
              }))}
              aria-label={t('tts.deviceVoice')}
            />
          </div>
        )}

        {/* The voice pack */}
        <div className="settings-section">
          <label className="settings-label">{t('tts.voices')}</label>
          <p className="tts-hint">{t('tts.deviceHint')}</p>
          {error && <p className="tts-error">{error}</p>}
          {download ? (
            <span className="tts-voice-progress">
              <Loader2 size={14} className="spinner" />
              {download.percent === null
                ? t('tts.installingVoice')
                : t('tts.downloadingVoice', { percent: download.percent })}
            </span>
          ) : installed ? (
            <div className="tts-voice-item">
              <div className="tts-voice-info">
                <span className="tts-voice-name">Silero · {t('tts.langRu')}</span>
                <span className="tts-voice-meta">
                  {t('tts.deviceInstalled', { count: voices.length, size: formatMegabytes(installed.sizeBytes) })}
                </span>
              </div>
              {update && (
                <button type="button" className="tts-download-btn" onClick={() => handleDownload(update)}>
                  <Download size={14} />
                  <span>{t('tts.deviceUpdate', { size: formatMegabytes(packBytes(update)) })}</span>
                </button>
              )}
              <button
                type="button"
                className="tts-icon-btn"
                onClick={handleDelete}
                title={t('tts.deleteVoice')}
                aria-label={t('tts.deleteVoice')}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ) : installed === undefined || serverPack.status === 'loading' ? (
            <span className="tts-voice-progress">
              <Loader2 size={14} className="spinner" />
            </span>
          ) : offered ? (
            <button type="button" className="tts-download-btn" onClick={() => handleDownload(offered)}>
              <Download size={14} />
              <span>{t('tts.downloadVoice', { size: formatMegabytes(packBytes(offered)) })}</span>
            </button>
          ) : (
            <p className="tts-hint">
              {!serverConfigured
                ? t('tts.deviceNoServer')
                : serverPack.status === 'unavailable'
                  ? t('tts.deviceServerUnavailable')
                  : t('tts.deviceNotOnServer')}
            </p>
          )}
          <p className="tts-hint">{t('tts.deviceLicense')}</p>
        </div>
          </>
        )}
      </div>
    </>
  );
};

interface TtsMiniPlayerProps {
  playbackState: TtsPlaybackState;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onOpenPanel: () => void;
}

/** Playback controls kept on screen while the book is read aloud and the panel is closed. */
export const TtsMiniPlayer: React.FC<TtsMiniPlayerProps> = ({
  playbackState,
  onPause,
  onResume,
  onStop,
  onOpenPanel,
}) => {
  const { t } = useTranslation();
  if (playbackState === 'idle') return null;
  const paused = playbackState === 'paused';
  return (
    <div
      className="tts-mini-player"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="tts-icon-btn"
        onClick={paused ? onResume : onPause}
        title={paused ? t('tts.resume') : t('tts.pause')}
        aria-label={paused ? t('tts.resume') : t('tts.pause')}
      >
        {playbackState === 'loading' ? (
          <Loader2 size={16} className="spinner" />
        ) : paused ? (
          <Play size={16} />
        ) : (
          <Pause size={16} />
        )}
      </button>
      <button type="button" className="tts-mini-label" onClick={onOpenPanel}>
        {t('tts.readAloud')}
      </button>
      <button
        type="button"
        className="tts-icon-btn"
        onClick={onStop}
        title={t('tts.stop')}
        aria-label={t('tts.stop')}
      >
        <Square size={14} />
      </button>
    </div>
  );
};
