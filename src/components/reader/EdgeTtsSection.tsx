import React from 'react';
import { useTranslation } from '../../i18n';
import { Select } from '../common/Select';
import { edgeVoicesFor, type EdgeVoice } from '../../libs/edgeTTS';
import { EDGE_DEFAULT_VOICES } from '../../services/edgeTtsClient';
import type { ReaderSettings } from '../../types/reader';
import type { TtsLang } from '../../types/tts';

interface EdgeTtsSectionProps {
  settings: ReaderSettings;
  onUpdateSettings: (newSettings: Partial<ReaderSettings>) => void;
}

const voiceSettingKey = (lang: TtsLang): 'ttsEdgeVoiceRu' | 'ttsEdgeVoiceEn' =>
  lang === 'ru' ? 'ttsEdgeVoiceRu' : 'ttsEdgeVoiceEn';

const VOICES: Record<TtsLang, EdgeVoice[]> = { ru: edgeVoicesFor('ru'), en: edgeVoicesFor('en') };

/** Edge voices of the read-aloud panel: one per language; nothing to download. */
export const EdgeTtsSection: React.FC<EdgeTtsSectionProps> = ({ settings, onUpdateSettings }) => {
  const { t, resolvedLanguage } = useTranslation();

  // Voices grouped by locale, named in the language of the interface: "English (United Kingdom)"
  const localeName = (lang: string) => {
    try {
      return new Intl.DisplayNames([resolvedLanguage], { type: 'language' }).of(lang) ?? lang;
    } catch {
      return lang;
    }
  };
  const groupsOf = (voices: EdgeVoice[]) => {
    const groups = new Map<string, EdgeVoice[]>();
    for (const voice of voices) groups.set(voice.lang, [...(groups.get(voice.lang) ?? []), voice]);
    return [...groups].map(([lang, list]) => ({
      label: localeName(lang),
      options: list.map((v) => ({
        value: v.id,
        label: v.variant === 'multilingual' ? `${v.name} (${t('tts.edgeMultilingual')})` : v.name,
        subtext: v.gender === 'female' ? t('tts.female') : v.gender === 'male' ? t('tts.male') : undefined,
      })),
    }));
  };

  const voiceSelect = (lang: TtsLang, label: string) => {
    const voices = VOICES[lang];
    const key = voiceSettingKey(lang);
    const selected = voices.some((v) => v.id === settings[key]) ? settings[key]! : EDGE_DEFAULT_VOICES[lang];
    return (
      <div className="settings-section">
        <label className="settings-label">{label}</label>
        <Select<string>
          value={selected}
          onChange={(val) => onUpdateSettings({ [key]: val === EDGE_DEFAULT_VOICES[lang] ? undefined : val })}
          groups={groupsOf(voices)}
          aria-label={label}
        />
      </div>
    );
  };

  return (
    <>
      {voiceSelect('ru', t('tts.voiceRu'))}
      {voiceSelect('en', t('tts.voiceEn'))}
      <div className="settings-section">
        <p className="tts-hint">{t('tts.edgeHint')}</p>
      </div>
    </>
  );
};
