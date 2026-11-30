import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../i18n'
import { errorText } from '../panel-format'
import { Cloud, Palette, Shield } from 'lucide-react'
import { SegmentedControl } from '../SegmentedControl'
import { useContentMotion } from '../content-motion'
import { Confirm, Modal, type ModalHandle } from '../ui'
import { Activity } from 'react'
import { AccountSettings } from './AccountSettings'
import { AppearanceSettings } from './AppearanceSettings'
import { AdminSettings } from './AdminSettings'
import type { Confirmation, SettingsProps } from './types'

type SettingsTab = 'appearance' | 'account' | 'admin'
export default function Settings(props: SettingsProps) {
  const { session, onClose, notify } = props
  const { t, i18n: i18nInst } = useTranslation()
  const settingsTabs = useMemo(
    () => [
      { value: 'appearance' as const, label: t('settings.tabs.appearance'), icon: <Palette size={16} /> },
      { value: 'account' as const, label: t('settings.tabs.account'), icon: <Cloud size={16} /> },
      { value: 'admin' as const, label: t('settings.tabs.admin'), icon: <Shield size={16} /> },
    ],
    [t],
  )
  const modal = useRef<ModalHandle>(null)
  const content = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<SettingsTab>('appearance')
  const capture = useContentMotion(content, tab)
  const tabs = session?.user.admin ? settingsTabs : settingsTabs.slice(0, 2)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(0)
  const [confirm, setConfirm] = useState<Confirmation | null>(null)
  const task = useCallback(async (fn: () => Promise<void>, signal?: AbortSignal) => {
    setPending((n) => n + 1)
    setError('')
    try {
      await fn()
    } catch (e) {
      if (!signal?.aborted) setError(errorText(e))
    } finally {
      setPending((n) => n - 1)
    }
  }, [])
  const actions = { busy: pending > 0, task, setConfirm, notify, modal }
  return (
    <Modal
      ref={modal}
      title={t('settings.title')}
      onClose={onClose}
      wide
    >
      <SegmentedControl
        label={t('settings.categoriesAria')}
        className="settings-segments"
        options={tabs}
        value={tab}
        onChange={(next) => {
          if (next === tab) return
          modal.current?.captureHeight()
          capture(
            settingsTabs.findIndex((item) => item.value === next) >
              settingsTabs.findIndex((item) => item.value === tab)
              ? 1
              : -1,
          )
          setError('')
          setTab(next)
        }}
      />
      <div className="settings-content-window">
        <div className="settings-content" ref={content}>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {tab === 'appearance' && <AppearanceSettings {...props} modal={modal} />}
          <Activity mode={tab === 'account' ? 'visible' : 'hidden'}>
            <AccountSettings {...props} {...actions} setError={setError} />
          </Activity>
          {session?.user.admin && (
            <Activity mode={tab === 'admin' ? 'visible' : 'hidden'}>
              <AdminSettings session={session} {...actions} />
            </Activity>
          )}
        </div>
      </div>
      {confirm && (
        <Confirm
          title={confirm.title}
          text={confirm.text}
          action={confirm.action}
          onConfirm={confirm.run}
          danger={confirm.danger}
          onClose={() => setConfirm(null)}
        />
      )}
    </Modal>
  )
}
