import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../i18n'
import { Plus, UserPlus, X } from 'lucide-react'
import type { Session, User } from '../types'
import { api } from '../sync'
import { formatBytes } from '../media'
import type { PanelActions } from './types'

type UserEdit = { id: string; username: string; password: string; quota: string; disabled: boolean; admin: boolean }

export function AdminSettings({ session, task, setConfirm, notify, busy, modal }: PanelActions & { session: Session }) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const [users, setUsers] = useState<User[]>([])
  const [edit, setEdit] = useState<UserEdit | null>(null),
    [creating, setCreating] = useState(false),
    [newName, setNewName] = useState(''),
    [newPass, setNewPass] = useState(''),
    [newQuota, setNewQuota] = useState('2')
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const users = await api<User[]>(session, '/api/admin/users', { signal })
    if (!signal?.aborted) setUsers(users)
  }, [session])
  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    void task(() => refresh(controller.signal), controller.signal)
    return () => controller.abort()
  }, [session, task, refresh])
  async function createUser(e: FormEvent) {
    e.preventDefault()
    await task(async () => {
      const quota = Number(newQuota)
      if (!Number.isFinite(quota) || quota <= 0) throw Error(t('settings.adminInvalidQuota'))
      await api(session!, '/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          username: newName.trim(),
          password: newPass,
          quota: Math.round(quota * 1024 ** 3),
        }),
      })
      setNewName('')
      setNewPass('')
      setCreating(false)
      await refresh()
      notify(t('settings.adminUserCreated'))
    })
  }
  async function updateUser(e: FormEvent) {
    e.preventDefault()
    if (!edit) return
    await task(async () => {
      const quota = Number(edit.quota)
      if (!Number.isFinite(quota) || quota <= 0) throw Error(t('settings.adminInvalidQuota'))
      const payload: { quota: number; disabled: boolean; password?: string } = {
        quota: Math.round(quota * 1024 ** 3),
        disabled: edit.disabled,
      }
      if (edit.password) payload.password = edit.password
      await api(session!, '/api/admin/users/' + edit.id, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      })
      setEdit(null)
      await refresh()
      notify(t(payload.password ? 'settings.adminSavedWithPassword' : 'settings.adminSaved'))
    })
  }
  function deleteUser(u: Pick<User, 'id' | 'username'>) {
    setConfirm({
      title: t('settings.adminDeleteTitle'),
      text: t('settings.adminDeleteText', { username: u.username }),
      action: t('settings.adminDeleteAction'),
      danger: true,
      run: () =>
        void task(async () => {
          await api(session!, '/api/admin/users/' + u.id, { method: 'DELETE' })
          if (edit?.id === u.id) {
            modal.current?.captureHeight()
            setEdit(null)
          }
          await refresh()
          notify(t('settings.adminUserDeleted', { username: u.username }))
        }),
    })
  }

  return (
    <div className="settings-section panel-stack">
      {edit ? (
        <form onSubmit={updateUser} className="panel-card form-card">
          <div className="panel-card-head">
            <h4>{t('settings.adminEditHeading', { username: edit.username })}</h4>
            <button
              className="panel-item-action"
              type="button"
              onClick={() => {
                modal.current?.captureHeight()
                setEdit(null)
              }}
            >
              {t('settings.adminBackList')}
            </button>
          </div>
          <div className="form-grid-2">
            <label className="form-field">
              {t('settings.adminQuotaLabel')}
              <input
                required
                type="number"
                min="0.001"
                step="0.001"
                value={edit.quota}
                onChange={(e) => setEdit({ ...edit, quota: e.target.value })}
              />
            </label>
            <label className="form-field">
              {t('settings.adminResetPasswordLabel')}
              <input
                type="password"
                minLength={12}
                maxLength={256}
                value={edit.password}
                onChange={(e) => setEdit({ ...edit, password: e.target.value })}
                autoComplete="new-password"
                placeholder={t('settings.adminResetPasswordPlaceholder')}
              />
            </label>
          </div>
          <div className="panel-divider" />
          <div className="form-footer">
            <label className="panel-switch-inline">
              <input
                className="pill-switch"
                type="checkbox"
                disabled={edit.id === session.user.id}
                checked={edit.disabled}
                onChange={(e) => setEdit({ ...edit, disabled: e.target.checked })}
              />
              <span>{t('settings.adminDisableUser')}</span>
            </label>
            <div className="panel-item-actions">
              {!edit.admin && edit.id !== session.user.id && (
                <button
                  className="secondary text-danger"
                  disabled={busy}
                  type="button"
                  onClick={() => deleteUser(edit)}
                >
                  {t('settings.adminDeleteUser')}
                </button>
              )}
              <button className="primary" disabled={busy} type="submit">
                {t('settings.adminSaveSettings')}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="panel-group">
          <div className="panel-group-head">
            <div className="panel-group-title">
              <h3>{t('settings.adminUsersHeading')}</h3>
              <span className="count-pill">{users.length}</span>
            </div>
            <button
              type="button"
              className={'panel-add-btn ' + (creating ? 'active' : '')}
              onClick={() => {
                modal.current?.captureHeight()
                setCreating((v) => !v)
              }}
            >
              {creating ? <X size={14} /> : <Plus size={15} />}
              <span>{creating ? t('settings.aiCollapse') : t('settings.adminNewUser')}</span>
            </button>
          </div>

          {creating && (
            <form className="panel-card form-card" onSubmit={createUser}>
              <div className="panel-card-head">
                <h4 className="panel-card-title-icon">
                  <UserPlus size={16} />
                  <span>{t('settings.adminCreateHeading')}</span>
                </h4>
              </div>
              <div className="form-grid-2">
                <label className="form-field">
                  {t('settings.adminUsernameLabel')}
                  <input
                    required
                    minLength={2}
                    maxLength={64}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    autoComplete="off"
                    placeholder={t('settings.adminUsernamePlaceholder')}
                  />
                </label>
                <label className="form-field">
                  {t('settings.adminQuotaLabel')}
                  <input
                    required
                    type="number"
                    min="0.001"
                    step="0.001"
                    value={newQuota}
                    onChange={(e) => setNewQuota(e.target.value)}
                  />
                </label>
              </div>
              <label className="form-field">
                {t('settings.adminInitialPasswordLabel')}
                <input
                  required
                  type="password"
                  minLength={12}
                  maxLength={256}
                  value={newPass}
                  onChange={(e) => setNewPass(e.target.value)}
                  autoComplete="new-password"
                  placeholder={t('settings.adminInitialPasswordPlaceholder')}
                />
              </label>
              <div className="form-footer end">
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    modal.current?.captureHeight()
                    setCreating(false)
                  }}
                >
                  {t('common.cancel')}
                </button>
                <button className="primary" disabled={busy} type="submit">
                  {t('settings.adminCreateSubmit')}
                </button>
              </div>
            </form>
          )}

          <div className="panel-card panel-list">
            {users.map((u) => (
              <div className="panel-item" key={u.id}>
                <span className="panel-item-avatar">
                  {u.username.slice(0, 1).toUpperCase()}
                </span>
                <div className="panel-item-copy">
                  <div className="panel-item-title">
                    <strong>{u.username}</strong>
                    {u.admin && <span className="status-pill">{t('settings.adminBadge')}</span>}
                    {u.disabled && (
                      <span className="status-pill danger">
                        {t('settings.adminDisabledBadge')}
                      </span>
                    )}
                  </div>
                  <p className="panel-item-sub">
                    {formatBytes(u.used)} / {formatBytes(u.quota)}
                  </p>
                </div>
                <div className="panel-item-actions">
                  <button
                    type="button"
                    className="panel-item-action"
                    onClick={() => {
                      modal.current?.captureHeight()
                      setCreating(false)
                      setEdit({
                        id: u.id,
                        username: u.username,
                        password: '',
                        quota: String(Number((u.quota / 1024 ** 3).toFixed(3))),
                        disabled: u.disabled,
                        admin: u.admin,
                      })
                    }}
                  >
                    {t('common.edit')}
                  </button>
                  {!u.admin && u.id !== session.user.id && (
                    <button
                      type="button"
                      className="panel-item-action danger"
                      disabled={busy}
                      onClick={() => deleteUser(u)}
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
