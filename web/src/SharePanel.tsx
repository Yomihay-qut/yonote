import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from './i18n'
import { dateText, errorText } from './panel-format'
import { Copy, ExternalLink, Link, LoaderCircle, Trash2 } from 'lucide-react'
import type { LocalRecord, Session } from './types'
import { api } from './sync'
import { Confirm, Empty, IconButton, Modal } from './ui'

export default function SharePanel({
  session,
  record,
  onClose,
  notify,
}: {
  session: Session | null
  record: LocalRecord
  onClose: () => void
  notify: (s: string) => void
}) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const [links, setLinks] = useState<{ token: string; createdAt: string }[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [revoke, setRevoke] = useState<string | null>(null)
  const base = session?.base || location.origin
  const refresh = useCallback(async () => {
    if (session)
      setLinks(
        await api<{ token: string; createdAt: string }[]>(session, '/api/shares/' + record.id),
      )
  }, [session, record.id])
  useEffect(() => {
    if (!session) return
    void refresh().catch((e) => setError(errorText(e)))
  }, [session, refresh])
  async function create() {
    if (!session) return
    setBusy(true)
    setError('')
    try {
      await api(session, '/api/shares/' + record.id, { method: 'POST' })
      await refresh()
      notify(t('share.createdNotify'))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  async function remove(token: string) {
    if (!session) return
    setBusy(true)
    setError('')
    try {
      await api(session, '/api/shares/' + token, { method: 'DELETE' })
      await refresh()
      notify(t('share.revokedNotify'))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  async function copy(token: string) {
    const url = base + '/s/' + token
    try {
      await navigator.clipboard.writeText(url)
      notify(t('share.copiedNotify'))
    } catch {
      setError(t('common.copyFailed'))
    }
  }
  return (
    <Modal title={t('share.title')} onClose={onClose}>
      {!session ? (
        <Empty
          icon={<Link size={28} />}
          title={t('share.requireAccountTitle')}
          text={t('share.requireAccountText')}
        />
      ) : (
        <div className="panel-stack">
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="panel-group-head">
            <div className="panel-group-title">
              <h3>{t('share.publicLinksHeading')}</h3>
              <span className="count-pill">{links.length}</span>
            </div>
            <button
              type="button"
              className="primary panel-compact-btn"
              disabled={busy || record.dirty === 1}
              onClick={() => void create()}
            >
              {busy ? <LoaderCircle size={15} className="spin" /> : <Link size={15} />}
              <span>{t('share.createLink')}</span>
            </button>
          </div>
          {record.dirty === 1 && <p className="panel-hint">{t('share.waitSyncHint')}</p>}
          {links.length > 0 ? (
            <div className="panel-card panel-list share-card-list">
              {links.map((item) => (
                <div className="share-card-item" key={item.token}>
                  <div className="share-card-meta">
                    <span>{dateText(item.createdAt, activeLocale)}</span>
                    <button
                      type="button"
                      className="panel-item-action danger"
                      disabled={busy}
                      onClick={() => setRevoke(item.token)}
                    >
                      <Trash2 size={14} />
                      <span>{t('share.revoke')}</span>
                    </button>
                  </div>
                  <div className="share-url-row">
                    <input
                      readOnly
                      value={base + '/s/' + item.token}
                      aria-label={t('share.linkAria')}
                      onFocus={(e) => e.target.select()}
                    />
                    <IconButton label={t('share.copyLink')} onClick={() => void copy(item.token)}>
                      <Copy size={16} />
                    </IconButton>
                    <a
                      className="icon-button"
                      href={base + '/s/' + item.token}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t('share.openSharePage')}
                      title={t('share.openSharePage')}
                    >
                      <ExternalLink size={16} />
                    </a>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="panel-empty-inline">{t('share.noLinks')}</div>
          )}
        </div>
      )}
      {revoke && (
        <Confirm
          title={t('share.revokeConfirmTitle')}
          text={t('share.revokeConfirmText')}
          action={t('share.revokeConfirmAction')}
          danger
          onConfirm={() => void remove(revoke)}
          onClose={() => setRevoke(null)}
        />
      )}
    </Modal>
  )
}
