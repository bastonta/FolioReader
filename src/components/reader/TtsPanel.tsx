import React, { useEffect, useRef } from 'react';
import { Cloud, Globe, Loader2, Minus, Pause, Play, Plus, Square, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { ServerTtsSection } from './ServerTtsSection';
import { EdgeTtsSection } from './EdgeTtsSection';
import type { AudioTrack, TtsEngine } from '../../types/serverTts';
import type { ReaderSettings } from '../../types/reader';
import type { TtsPlaybackState } from '../../types/tts';

export const TTS_MIN_SPEED = 0.5;
export const TTS_MAX_SPEED = 2;
const SPEED_STEP = 0.1;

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
 * Where read-aloud audio comes from: the chosen engine; without a choice, the server. Edge
 * voices are the only ones without a server (the panel shows them before anything is read:
 * they send the text to Microsoft).
 */
export const resolveTtsEngine = (settings: ReaderSettings, serverConfigured: boolean): TtsEngine => {
  if (settings.ttsEngine === 'edge' || !serverConfigured) return 'edge';
  return 'server';
};

/** Read-aloud controls of the reader: playback, speed, and the voices. */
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

  if (!isOpen) return null;

  const speed = settings.ttsSpeed ?? 1;
  const setSpeed = (value: number) => {
    const rounded = Math.round(value * 10) / 10;
    onUpdateSettings({ ttsSpeed: Math.min(TTS_MAX_SPEED, Math.max(TTS_MIN_SPEED, rounded)) });
  };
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
            <button type="button" className="tts-primary-btn" onClick={onPlay}>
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
        ) : (
          <EdgeTtsSection settings={settings} onUpdateSettings={onUpdateSettings} />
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
