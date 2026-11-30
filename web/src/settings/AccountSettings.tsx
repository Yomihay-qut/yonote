import { Capacitor } from '@capacitor/core'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import i18n, { translateServerError } from '../i18n'
import { dateText } from '../panel-format'
import { Import, LoaderCircle, LogOut, Monitor, RefreshCw, Smartphone } from 'lucide-react'
import type { ApiKeyInfo, Device, Session, User } from '../types'
import { migrateLocal, normalizeBase } from '../store'
import { api } from '../sync'
import { formatBytes } from '../media'
import { flushEdits } from '../buffered-save'
import { IconButton } from '../ui'
import type { SettingsProps, PanelActions } from './types'
import { AgentKeys } from './AgentKeys'

const isMobileDevice = (name: string) =>
  /安卓|手机|平板|モバイル|スマホ|タブレット|안드로이드|휴대폰|태블릿|android|iphone|ipad|mobile|tablet/i.test(name)
const isDesktopApp = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const hostLabel = (url: string) => url.replace(/^https?:\/\//i, '').replace(/\/$/, '')

type AccountProps = PanelActions & Pick<SettingsProps, 'session' | 'db' | 'onSession'> & {
  setError: (message: string) => void
}

export function AccountSettings({ session, db, onSession, setError, task, setConfirm, notify, busy, modal }: AccountProps) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const [server, setServer] = useState(
      () =>
        session?.base ||
        (!Capacitor.isNativePlatform() && !isDesktopApp() && location.protocol.startsWith('http')
          ? location.origin
          : ''),
    ),
    [username, setUsername] = useState(''),
    [password, setPassword] = useState(''),
    [device, setDevice] = useState(
      /Android/i.test(navigator.userAgent)
        ? t('settings.deviceDefaultAndroid')
        : isDesktopApp()
          ? t('settings.deviceDefaultWindows')
          : t('settings.deviceDefaultWeb'),
    ),
    [needsSetup, setNeedsSetup] = useState(false)
  const [me, setMe] = useState<User | null>(session?.user || null),
    [devices, setDevices] = useState<Device[]>([]),
    [keys, setKeys] = useState<ApiKeyInfo[]>([]),
    [folders, setFolders] = useState<{ id: string; name: string }[]>([])
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!session) return
    const [account, list, keyList, localFolders] = await Promise.all([
      api<User>(session, '/api/me', { signal }),
      api<Device[]>(session, '/api/devices', { signal }),
      api<ApiKeyInfo[]>(session, '/api/keys', { signal }).catch(() => [] as ApiKeyInfo[]),
      db.summaries
        .where('kind')
        .equals('folder')
        .toArray()
        .catch(() => []),
    ])
    if (signal?.aborted) return
    setMe(account)
    setDevices(list)
    setKeys(keyList)
    setFolders(
      localFolders
        .filter((f) => !f.deletedAt && f.value.module !== 'todo')
        .map((f) => ({ id: f.id, name: f.value.name || i18n.t('nav.unnamedFolder') })),
    )
  }, [session, db])
  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    void task(() => refresh(controller.signal), controller.signal)
    return () => controller.abort()
  }, [session, task, refresh])
  useEffect(() => {
    if (session) {
      setNeedsSetup(false)
      return
    }
    let candidate = ''
    try {
      if (server.trim()) candidate = normalizeBase(server)
      else if (!Capacitor.isNativePlatform() && !isDesktopApp() && location.protocol.startsWith('http'))
        candidate = ''
      else {
        setNeedsSetup(false)
        return
      }
    } catch {
      setNeedsSetup(false)
      return
    }
    const ctrl = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(candidate + '/api/setup', { signal: ctrl.signal })
        if (!res.ok) return
        const data = (await res.json()) as { needsSetup?: boolean }
        if (!ctrl.signal.aborted) setNeedsSetup(!!data.needsSetup)
      } catch {
        if (!ctrl.signal.aborted) setNeedsSetup(false)
      }
    }, 260)
    return () => {
      window.clearTimeout(timer)
      ctrl.abort()
    }
  }, [session, server])
  async function finishConnection(next: Session | null, message: string) {
    await flushEdits()
    const commit = () => {
      onSession(next)
      notify(message)
    }
    if (!modal.current?.dismiss(commit)) commit()
  }
  async function login(e: FormEvent) {
    e.preventDefault()
    await task(async () => {
      const base = normalizeBase(server)
      const endpoint = needsSetup ? '/api/setup' : '/api/login'
      const res = await fetch(base + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password, device }),
        signal: AbortSignal.timeout(30000),
      })
      const result = await res.json()
      if (!res.ok)
        throw Error(
          result.error
            ? translateServerError(result.error)
            : t(needsSetup ? 'settings.setupFailed' : 'settings.connectFailed'),
        )
      const next: Session = { base, token: result.token, user: result.user }
      setPassword('')
      setNeedsSetup(false)
      await finishConnection(
        next,
        t(needsSetup ? 'settings.setupSuccess' : 'settings.connectSuccess', {
          username: result.user.username,
        }),
      )
    })
  }
  function logout() {
    setConfirm({
      title: t('settings.switchLocalTitle'),
      text: t('settings.switchLocalText'),
      action: t('settings.switchLocalAction'),
      run: () => void task(() => finishConnection(null, t('settings.switchedToLocal'))),
    })
  }
  function revoke(d: Device) {
    setConfirm({
      title: t('settings.deviceRevokeTitle'),
      text: t('settings.deviceRevokeText', { name: d.name }),
      action: t('settings.deviceRevokeAction'),
      danger: true,
      run: () =>
        void task(async () => {
          await api(session!, '/api/devices/' + d.id, { method: 'DELETE' })
          if (d.current) {
            await finishConnection(null, t('settings.deviceRevokedSelf'))
          } else {
            await refresh()
            notify(t('settings.deviceRevokedOther', { name: d.name }))
          }
        }),
    })
  }
  const usedRatio = me?.quota ? Math.min(100, Math.max(0, (me.used / me.quota) * 100)) : 0
  return (
    <div className="settings-section panel-stack">
      {session ? (
        <>
          <div className="panel-card account-card">
            <div className="account-header">
              <span className="account-avatar">
                {me?.username.slice(0, 1).toUpperCase() || 'Y'}
              </span>
              <div className="account-meta">
                <div className="account-name-row">
                  <h3>{me?.username}</h3>
                  {me?.admin && <span className="status-pill">{t('settings.adminBadge')}</span>}
                </div>
                <p className="account-host">{hostLabel(session.base || location.origin)}</p>
              </div>
              <IconButton
                className="panel-refresh"
                label={t('settings.refreshAccount')}
                disabled={busy}
                onClick={() => void task(refresh)}
              >
                <RefreshCw className={busy ? 'spin' : ''} size={17} />
              </IconButton>
            </div>

            <div className="panel-divider" />

            <div className="storage-meter">
              <div className="storage-meter-head">
                <span>{t('settings.storageLabel')}</span>
                <span className="storage-value">
                  {formatBytes(me?.used || 0)} / {formatBytes(me?.quota || 0)}
                </span>
              </div>
              <div
                className="meter-track"
                role="progressbar"
                aria-label={t('settings.storageAria')}
                aria-valuenow={Math.round(usedRatio)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="meter-fill" style={{ width: `${usedRatio}%` }} />
              </div>
            </div>

            <div className="panel-action-grid">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() =>
                  setConfirm({
                    title: t('settings.importLocalTitle'),
                    text: t('settings.importLocalText'),
                    action: t('settings.importLocalAction'),
                    run: () =>
                      void task(async () => {
                        const n = await migrateLocal(db)
                        notify(t('settings.importLocalSuccess', { count: n }))
                      }),
                  })
                }
              >
                <Import size={16} />
                <span>{t('settings.importLocalButton')}</span>
              </button>
              <button type="button" className="secondary" onClick={logout}>
                <LogOut size={16} />
                <span>{t('settings.switchLocalButton')}</span>
              </button>
            </div>
          </div>

          <div className="panel-group">
            <div className="panel-group-head">
              <h3>{t('settings.devicesHeading')}</h3>
              <span className="count-pill">{devices.length}</span>
            </div>
            <div className="panel-card panel-list">
              {devices.map((d) => {
                const Mobile = isMobileDevice(d.name)
                return (
                  <div className="panel-item" key={d.id}>
                    <span className="panel-item-icon">
                      {Mobile ? <Smartphone size={17} /> : <Monitor size={17} />}
                    </span>
                    <div className="panel-item-copy">
                      <div className="panel-item-title">
                        <strong>{d.name}</strong>
                        {d.current && <span className="status-pill">{t('settings.deviceCurrent')}</span>}
                      </div>
                      <p className="panel-item-sub">
                        {t('settings.deviceLastSeen', { time: dateText(d.lastSeen, activeLocale) })}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="panel-item-action danger"
                      disabled={busy}
                      onClick={() => revoke(d)}
                    >
                      {t('settings.deviceLogout')}
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
          <AgentKeys session={session} keys={keys} folders={folders} refresh={refresh}
            setError={setError} task={task} setConfirm={setConfirm} notify={notify} busy={busy} modal={modal} />
        </>
      ) : (
        <form className="panel-card form-card" onSubmit={login}>
          {needsSetup && <p className="small muted">{t('settings.setupBanner')}</p>}
          <label className="form-field">
            {t('settings.serverUrlLabel')}
            <input
              type="url"
              value={server}
              onChange={(e) => setServer(e.target.value)}
              placeholder="https://notes.example.com"
              required={Capacitor.isNativePlatform() || isDesktopApp()}
              autoComplete="url"
            />
          </label>
          <div className="form-grid-2">
            <label className="form-field">
              {t('settings.accountLabel')}
              <input
                required
                minLength={2}
                maxLength={64}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                placeholder={
                  needsSetup
                    ? t('settings.setupUsernamePlaceholder')
                    : t('settings.usernamePlaceholder')
                }
              />
            </label>
            <label className="form-field">
              {t('settings.deviceNameLabel')}
              <input
                required
                maxLength={100}
                value={device}
                onChange={(e) => setDevice(e.target.value)}
                placeholder={t('settings.devicePlaceholder')}
              />
            </label>
          </div>
          <label className="form-field">
            {t('settings.passwordLabel')}
            <input
              required
              minLength={needsSetup ? 12 : undefined}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
              placeholder={
                needsSetup
                  ? t('settings.setupPasswordPlaceholder')
                  : t('settings.passwordPlaceholder')
              }
            />
          </label>
          <button className="primary full-width" disabled={busy} type="submit">
            {busy ? (
              <>
                <LoaderCircle size={17} className="spin" />
                {needsSetup ? t('settings.setupBusy') : t('settings.connectBusy')}
              </>
            ) : needsSetup ? (
              t('settings.setupSubmit')
            ) : (
              t('settings.connectSubmit')
            )}
          </button>
        </form>
      )}
    </div>
  )
}
