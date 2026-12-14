import { useTranslation } from 'react-i18next'
import { version } from '../../package.json'
import { LANGUAGE_NATIVE_NAMES, SUPPORTED_LOCALES, detectSystemLocale, type LanguagePreference } from '../i18n'
import { Monitor, Moon, Sun } from 'lucide-react'
import { ChoiceMenu } from '../ChoiceMenu'
import { ColorDot } from '../ui'
import type { SettingsProps, PanelActions } from './types'

export function AppearanceSettings({ theme, setTheme, accent, setAccent, motion, setMotion, language, setLanguage, modal }:
  Pick<SettingsProps, 'theme' | 'setTheme' | 'accent' | 'setAccent' | 'motion' | 'setMotion' | 'language' | 'setLanguage'> &
  Pick<PanelActions, 'modal'>) {
  const { t } = useTranslation()
  const detectedLocale = detectSystemLocale()
  return (
    <div className="settings-section panel-stack">
      <div className="panel-card">
        <fieldset className="theme-field">
          <legend>{t('settings.themeLegend')}</legend>
          <div className="theme-choices">
            {([
              ['system', t('settings.themeSystem'), Monitor],
              ['light', t('settings.themeLight'), Sun],
              ['dark', t('settings.themeDark'), Moon],
            ] as const).map(([value, label, Icon]) => (
              <label className="theme-choice" key={value}>
                <input
                  type="radio"
                  name="theme"
                  value={value}
                  checked={theme === value}
                  onChange={() => setTheme(value)}
                />
                <span>
                  <Icon size={17} />
                  {label}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="panel-divider" />
        <div className="panel-inline-row">
          <span className="panel-row-label">{t('settings.languageLabel')}</span>
          <ChoiceMenu
            label={t('settings.languageLabel')}
            value={language}
            choices={[
              {
                value: 'system',
                label: t('settings.languageSystem', {
                  name: LANGUAGE_NATIVE_NAMES[detectedLocale],
                }),
              },
              ...SUPPORTED_LOCALES.map((loc) => ({
                value: loc,
                label: LANGUAGE_NATIVE_NAMES[loc],
              })),
            ]}
            onChange={(next) => {
              modal.current?.captureHeight()
              setLanguage(next as LanguagePreference)
            }}
          />
        </div>
        <div className="panel-divider" />
        <div className="panel-inline-row">
          <span className="panel-row-label">{t('settings.accentLabel')}</span>
          <div className="accent-dots">
            {[
              ['#e5bd42', t('settings.accentYellow')],
              ['#79b8d2', t('settings.accentBlue')],
              ['#8bbd9b', t('settings.accentGreen')],
              ['#b3a1df', t('settings.accentPurple')],
            ].map(([color, name]) => (
              <ColorDot
                key={color}
                color={color}
                selected={accent === color}
                label={name}
                onClick={() => setAccent(color)}
              />
            ))}
          </div>
        </div>
        <div className="panel-divider" />
        <label className="panel-switch-row">
          <span className="panel-row-label">{t('settings.motionLabel')}</span>
          <input
            className="pill-switch"
            type="checkbox"
            checked={motion}
            onChange={(e) => setMotion(e.target.checked)}
          />
        </label>
      </div>
      <div className="version-label">{t('app.versionLabel', { version })}</div>
    </div>
  )
}
