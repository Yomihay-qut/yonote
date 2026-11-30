import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../i18n'
import { dateText } from '../panel-format'
import { Copy, Eye, EyeOff, KeyRound, Plus } from 'lucide-react'
import type { ApiKeyInfo, Session } from '../types'
import { api } from '../sync'
import { IconButton } from '../ui'
import type { PanelActions } from './types'

const maskKeyPrefix = (s: string) => s.slice(0, 6) + '••••'

type AgentKeyProps = PanelActions & {
  session: Session
  keys: ApiKeyInfo[]
  folders: { id: string; name: string }[]
  refresh: () => Promise<void>
  setError: (message: string) => void
}

export function AgentKeys({ session, keys, folders, refresh, setError, task, setConfirm, notify, busy, modal }: AgentKeyProps) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const [creatingKey, setCreatingKey] = useState(false),
    [keyName, setKeyName] = useState(''),
    [keyScopes, setKeyScopes] = useState<string[]>(['read', 'write', 'todo']),
    [keyFolders, setKeyFolders] = useState<string[]>([]),
    [revealedKey, setRevealedKey] = useState<{ name: string; key: string } | null>(null),
    [showFullKey, setShowFullKey] = useState(false)
  async function createApiKey(e: FormEvent) {
    e.preventDefault()
    if (!keyScopes.length) {
      setError(t('settings.keyNeedScope'))
      return
    }
    await task(async () => {
      const res = await api<{ key: string; item: ApiKeyInfo }>(session!, '/api/keys', {
        method: 'POST',
        body: JSON.stringify({
          name: keyName.trim() || t('settings.keyNameDefault'),
          scopes: keyScopes,
          folderIds: keyFolders,
        }),
      })
      setKeyName('')
      setKeyScopes(['read', 'write', 'todo'])
      setKeyFolders([])
      setCreatingKey(false)
      setShowFullKey(false)
      setRevealedKey({ name: res.item.name, key: res.key })
      await refresh()
      notify(t('settings.keyCreatedNotify'))
    })
  }
  function revokeApiKey(k: ApiKeyInfo) {
    setConfirm({
      title: t('settings.keyRevokeTitle'),
      text: t('settings.keyRevokeText', { name: k.name }),
      action: t('settings.keyRevokeAction'),
      danger: true,
      run: () =>
        void task(async () => {
          await api(session!, '/api/keys/' + k.id, { method: 'DELETE' })
          await refresh()
          notify(t('settings.keyRevokedNotify', { name: k.name }))
        }),
    })
  }
  async function copyText(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text)
      notify(msg)
    } catch {
      notify(t('common.manualCopyHint'))
    }
  }
  function toggleScope(scope: string) {
    setKeyScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    )
  }
  function toggleKeyFolder(id: string) {
    setKeyFolders((prev) => (prev.includes(id) ? prev.filter((f) => f !== id) : [...prev, id]))
  }

  const mcpUrl = session ? (session.base || location.origin).replace(/\/$/, '') + '/mcp' : ''
  return (

    <div className="panel-group">
      <div className="panel-group-head">
        <h3>{t('settings.aiHeading')}</h3>
        <button
          type="button"
          className="panel-head-btn"
          disabled={busy}
          onClick={() => {
            modal.current?.captureHeight()
            setCreatingKey((v) => !v)
            setError('')
          }}
        >
          <Plus size={14} />
          <span>{creatingKey ? t('settings.aiCollapse') : t('settings.aiNewKey')}</span>
        </button>
      </div>

      <div className="panel-card mcp-endpoint-card">
        <div className="mcp-endpoint-copy">
          <span className="mcp-endpoint-label">{t('settings.mcpEndpoint')}</span>
          <code className="mcp-endpoint-url">{mcpUrl}</code>
        </div>
        <button
          type="button"
          className="secondary mcp-copy-btn"
          onClick={() => void copyText(mcpUrl, t('settings.mcpCopySuccess'))}
        >
          <Copy size={14} />
          <span>{t('common.copy')}</span>
        </button>
      </div>

      {revealedKey && (
        <div className="panel-card key-reveal-card">
          <div className="key-reveal-head">
            <strong>{t('settings.keyGeneratedBanner', { name: revealedKey.name })}</strong>
            <span className="status-pill">{t('settings.keyShowOnce')}</span>
          </div>
          <div className="key-reveal-row">
            <code className="key-reveal-value">
              {showFullKey ? revealedKey.key : maskKeyPrefix(revealedKey.key) + '••••••••'}
            </code>
            <IconButton
              label={showFullKey ? t('settings.keyHideFull') : t('settings.keyShowFull')}
              onClick={() => setShowFullKey((v) => !v)}
            >
              {showFullKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </IconButton>
          </div>
          <p className="key-reveal-hint">{t('settings.keyGuide')}</p>
          <div className="panel-action-grid">
            <button
              type="button"
              className="primary"
              onClick={() => void copyText(revealedKey.key, t('settings.keyCopySuccess'))}
            >
              <Copy size={15} />
              <span>{t('settings.keyCopy')}</span>
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() =>
                void copyText(
                  JSON.stringify(
                    {
                      mcpServers: {
                        yonote: {
                          url: mcpUrl,
                          headers: { Authorization: 'Bearer ' + revealedKey.key },
                        },
                      },
                    },
                    null,
                    2,
                  ),
                  t('settings.mcpConfigCopySuccess'),
                )
              }
            >
              <Copy size={15} />
              <span>{t('settings.mcpConfigCopy')}</span>
            </button>
          </div>
          <button
            type="button"
            className="key-reveal-dismiss"
            onClick={() => {
              modal.current?.captureHeight()
              setShowFullKey(false)
              setRevealedKey(null)
            }}
          >
            {t('settings.keyAckCollapse')}
          </button>
        </div>
      )}

      {creatingKey && (
        <form className="panel-card form-card" onSubmit={createApiKey}>
          <label className="form-field">
            {t('settings.keyNameLabel')}
            <input
              required
              maxLength={64}
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              placeholder={t('settings.keyNamePlaceholder')}
            />
          </label>
          <div className="form-field">
            <span>{t('settings.keyScopesLabel')}</span>
            <div className="chip-row">
              {([
                ['read', t('settings.scopeReadFull')],
                ['write', t('settings.scopeWriteFull')],
                ['todo', t('settings.scopeTodoFull')],
              ] as const).map(([scope, label]) => (
                <button
                  key={scope}
                  type="button"
                  className={
                    'chip-toggle' + (keyScopes.includes(scope) ? ' selected' : '')
                  }
                  onClick={() => toggleScope(scope)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {folders.length > 0 && (
            <div className="form-field">
              <span>{t('settings.keyFoldersLabel')}</span>
              <div className="chip-row">
                <button
                  type="button"
                  className={
                    'chip-toggle' + (keyFolders.length === 0 ? ' selected' : '')
                  }
                  onClick={() => setKeyFolders([])}
                >
                  {t('settings.allFolders')}
                </button>
                {folders.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={
                      'chip-toggle' + (keyFolders.includes(f.id) ? ' selected' : '')
                    }
                    onClick={() => toggleKeyFolder(f.id)}
                  >
                    {f.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="key-safety-note">{t('settings.keySecurityHint')}</p>
          <div className="panel-action-grid">
            <button
              type="button"
              className="secondary"
              onClick={() => {
                modal.current?.captureHeight()
                setCreatingKey(false)
              }}
            >
              {t('common.cancel')}
            </button>
            <button type="submit" className="primary" disabled={busy}>
              {t('settings.keyCreate')}
            </button>
          </div>
        </form>
      )}

      <div className="panel-card panel-list">
        {keys.length === 0 ? (
          <div className="panel-empty-row">{t('settings.keyEmptyHint')}</div>
        ) : (
          keys.map((k) => {
            const scopeLabels = k.scopes
              .map((s) =>
                s === 'read'
                  ? t('settings.scopeReadShort')
                  : s === 'write'
                    ? t('settings.scopeWriteShort')
                    : t('settings.scopeTodoShort'),
              )
              .join(' / ')
            return (
              <div className="panel-item" key={k.id}>
                <span className="panel-item-icon">
                  <KeyRound size={17} />
                </span>
                <div className="panel-item-copy">
                  <div className="panel-item-title">
                    <strong>{k.name}</strong>
                    <span className="status-pill">{scopeLabels}</span>
                    {k.folderIds?.length > 0 && (
                      <span className="status-pill">
                        {t('settings.keyFolderLimit', { count: k.folderIds.length })}
                      </span>
                    )}
                  </div>
                  <p className="panel-item-sub">
                    {maskKeyPrefix(k.prefix)} ·{' '}
                    {k.lastUsedAt
                      ? t('settings.keyLastUsed', {
                          time: dateText(k.lastUsedAt, activeLocale),
                        })
                      : t('settings.keyNeverUsed')}
                  </p>
                </div>
                <button
                  type="button"
                  className="panel-item-action danger"
                  disabled={busy}
                  onClick={() => revokeApiKey(k)}
                >
                  {t('settings.keyRevoke')}
                </button>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
