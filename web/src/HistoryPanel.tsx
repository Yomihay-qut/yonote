import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HardDrive, History, LoaderCircle } from 'lucide-react'
import { computeDiff, type DiffLine, type SplitRow } from './diff'
import { useMediaQuery } from './interaction'
import { dateText, errorText } from './panel-format'
import { docText, save, type NoteDB } from './store'
import { api } from './sync'
import type { HistoryEntry, LocalRecord, Session } from './types'
import { Confirm, Empty, Modal, type ModalHandle } from './ui'

function renderDiffText(line: DiffLine) {
  if (!line.parts) return line.text || ' '
  return line.parts.map((p, idx) =>
    p.changed ? (
      <span key={idx} className={line.type === 'del' ? 'diff-char-del' : 'diff-char-add'}>
        {p.text}
      </span>
    ) : (
      <Fragment key={idx}>{p.text}</Fragment>
    ),
  )
}

function collapseDiffRows(rows: SplitRow[], expanded: Set<number>): (
  | { kind: 'row'; row: SplitRow; idx: number }
  | { kind: 'skip'; count: number; id: number }
)[] {
  const show = new Array<boolean>(rows.length).fill(false)
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind === 'change') {
      const from = Math.max(0, i - 3)
      const to = Math.min(rows.length - 1, i + 3)
      for (let k = from; k <= to; k++) show[k] = true
    }
  }
  const items: (
    | { kind: 'row'; row: SplitRow; idx: number }
    | { kind: 'skip'; count: number; id: number }
  )[] = []
  let i = 0
  while (i < rows.length) {
    if (show[i]) {
      items.push({ kind: 'row', row: rows[i], idx: i })
      i++
      continue
    }
    const start = i
    while (i < rows.length && !show[i]) i++
    const count = i - start
    if (count <= 2 || expanded.has(start)) {
      for (let idx = start; idx < i; idx++) items.push({ kind: 'row', row: rows[idx], idx })
    } else {
      items.push({ kind: 'skip', count, id: start })
    }
  }
  return items
}

export default function HistoryPanel({
  db,
  session,
  record,
  onClose,
  notify,
  onRestored,
}: {
  db: NoteDB
  session: Session | null
  record: LocalRecord
  onClose: () => void
  notify: (s: string) => void
  onRestored: () => void
}) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const stacked = useMediaQuery('(max-width: 860px)')
  const modal = useRef<ModalHandle>(null)
  const [entries, setEntries] = useState<HistoryEntry[]>([]),
    [selected, setSelected] = useState<HistoryEntry | null>(null),
    [mode, setMode] = useState<'diff' | 'raw'>('diff'),
    [changesOnly, setChangesOnly] = useState(true),
    [expandedSkips, setExpandedSkips] = useState<Set<number>>(() => new Set()),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(false)
  useEffect(() => {
    if (!session) return
    let live = true
    setBusy(true)
    void api<HistoryEntry[]>(session, '/api/history/' + record.id)
      .then((data) => {
        if (live) {
          setEntries(data)
          // Auto-select the first entry that differs from current text if available, otherwise latest.
          const cur = record.value.plainText || docText(record.value.content || { type: 'doc' })
          const firstDiff = data.find((e) => {
            const t = e.record.value.plainText || docText(e.record.value.content || { type: 'doc' })
            return t !== cur || (e.record.value.title || '') !== (record.value.title || '')
          })
          setSelected(firstDiff || data[0] || null)
        }
      })
      .catch((e) => {
        if (live) setError(errorText(e))
      })
      .finally(() => {
        if (live) setBusy(false)
      })
    return () => {
      live = false
    }
  }, [session, record.id])
  useEffect(() => {
    setExpandedSkips(new Set())
  }, [selected?.id])

  const currentText = useMemo(
    () => record.value.plainText || docText(record.value.content || { type: 'doc' }),
    [record.value.plainText, record.value.content],
  )
  const selectedText = useMemo(() => {
    if (!selected) return ''
    return selected.record.value.plainText || docText(selected.record.value.content || { type: 'doc' })
  }, [selected])
  const diff = useMemo(
    () => (selected ? computeDiff(selectedText, currentText) : null),
    [selected, selectedText, currentText],
  )
  const splitItems = useMemo(() => {
    if (!diff || stacked || mode !== 'diff') return []
    if (!changesOnly || diff.identical) {
      return diff.rows.map((row, idx) => ({ kind: 'row' as const, row, idx }))
    }
    return collapseDiffRows(diff.rows, expandedSkips)
  }, [diff, changesOnly, expandedSkips, stacked, mode])

  async function restore() {
    if (!selected) return
    setBusy(true)
    try {
      const current = await db.records.get(record.id)
      if (current?.dirty) throw Error(t('history.waitSyncBeforeRestore'))
      const v = selected.record.value
      await save(db, record.id, 'note', {
        title: v.title || '',
        content: v.content,
        plainText: v.plainText || docText(v.content || { type: 'doc' }),
      })
      notify(t('history.restoredNotify'))
      onRestored()
      modal.current?.dismiss()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal ref={modal} title={t('history.title')} onClose={onClose} wide className="history-modal">
      {!session ? (
        <Empty
          icon={<HardDrive size={28} />}
          title={t('history.requireAccountTitle')}
          text={t('history.requireAccountText')}
        />
      ) : (
        <div className="history-shell">
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {busy ? (
            <div className="panel-loading">
              <LoaderCircle size={18} className="spin" />
              <span>{t('history.loading')}</span>
            </div>
          ) : !entries.length && !error ? (
            <Empty icon={<History size={28} />} title={t('history.emptyTitle')} text="" />
          ) : (
            <div className="history-layout">
              <aside className="history-sidebar panel-card">
                <div className="history-sidebar-head">
                  <span>{t('history.listHeading')}</span>
                  <span className="count-pill">{entries.length}</span>
                </div>
                <div className="history-list">
                  {entries.map((entry, i) => (
                    <button
                      type="button"
                      key={entry.id}
                      className={selected?.id === entry.id ? 'active' : ''}
                      onClick={() => setSelected(entry)}
                    >
                      <span className="history-item-top">
                        <strong>{dateText(entry.createdAt, activeLocale)}</strong>
                        {i === 0 && <span className="status-pill">{t('history.latestBadge')}</span>}
                      </span>
                      <small>{entry.record.value.title || t('notes.untitledNote')}</small>
                    </button>
                  ))}
                </div>
              </aside>
              {selected && diff && (
                <section className="history-preview panel-card">
                  <div className="history-preview-head">
                    <div className="history-head-left">
                      <h3>{dateText(selected.createdAt, activeLocale)}</h3>
                      <span className="diff-stat">
                        {diff.identical ? (
                          <span className="same">{t('history.sameContent')}</span>
                        ) : (
                          <>
                            <span className="add">+{diff.added}</span>
                            <span className="del">-{diff.removed}</span>
                          </>
                        )}
                      </span>
                    </div>
                    <div className="history-head-actions">
                      <div className="diff-mode-pills" role="tablist" aria-label={t('history.viewModeAria')}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === 'diff'}
                          className={'diff-mode-btn' + (mode === 'diff' ? ' active' : '')}
                          onClick={() => setMode('diff')}
                        >
                          {t('history.diffMode')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === 'raw'}
                          className={'diff-mode-btn' + (mode === 'raw' ? ' active' : '')}
                          onClick={() => setMode('raw')}
                        >
                          {t('history.rawMode')}
                        </button>
                      </div>
                      {mode === 'diff' && !diff.identical && (
                        <button
                          type="button"
                          className={'diff-filter-btn' + (changesOnly ? ' active' : '')}
                          onClick={() => setChangesOnly((v) => !v)}
                        >
                          {changesOnly ? t('history.showAll') : t('history.changesOnly')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => setConfirm(true)}
                      >
                        {t('history.restoreThis')}
                      </button>
                    </div>
                  </div>

                  {(selected.record.value.title || '') !== (record.value.title || '') && (
                    <div className="history-title-diff">
                      <span className="history-title-label">{t('history.titleChanged')}</span>
                      <span className="history-title-old">
                        {selected.record.value.title || t('notes.untitledNote')}
                      </span>
                      <span className="history-title-arrow">→</span>
                      <span className="history-title-new">
                        {record.value.title || t('notes.untitledNote')}
                      </span>
                    </div>
                  )}

                  {mode === 'raw' ? (
                    <div className="history-diff-scroll history-raw-paper">
                      <h4 className="history-raw-title">
                        {selected.record.value.title || t('notes.untitledNote')}
                      </h4>
                      <div className="history-raw-body">{selectedText || t('history.emptyBody')}</div>
                    </div>
                  ) : !stacked ? (
                      <div className="history-diff-scroll history-diff-split">
                        <div className="diff-col-head left">
                          {t('history.versionAt', { time: dateText(selected.createdAt, activeLocale) })}
                        </div>
                        <div className="diff-col-head">{t('history.currentVersion')}</div>
                        {splitItems.map((item) =>
                          item.kind === 'skip' ? (
                            <button
                              key={'skip-' + item.id}
                              type="button"
                              className="diff-skip-row"
                              onClick={() =>
                                setExpandedSkips((prev) => new Set(prev).add(item.id))
                              }
                            >
                              {t('history.expandUnchanged', { count: item.count })}
                            </button>
                          ) : (
                            <Fragment key={item.idx}>
                              <div
                                className={
                                  'diff-cell left ' +
                                  (item.row.left ? item.row.left.type : 'empty')
                                }
                              >
                                <span className="diff-no">{item.row.left?.no ?? ''}</span>
                                <span className="diff-sign">
                                  {item.row.left?.type === 'del' ? '−' : ''}
                                </span>
                                <span className="diff-text">
                                  {item.row.left ? renderDiffText(item.row.left) : ' '}
                                </span>
                              </div>
                              <div
                                className={
                                  'diff-cell ' + (item.row.right ? item.row.right.type : 'empty')
                                }
                              >
                                <span className="diff-no">{item.row.right?.no ?? ''}</span>
                                <span className="diff-sign">
                                  {item.row.right?.type === 'add' ? '+' : ''}
                                </span>
                                <span className="diff-text">
                                  {item.row.right ? renderDiffText(item.row.right) : ' '}
                                </span>
                              </div>
                            </Fragment>
                          ),
                        )}
                      </div>

                  ) : (
                      <div className="history-diff-stacked">
                        <div className="history-diff-pane">
                          <div className="diff-col-head">
                            {t('history.versionAt', { time: dateText(selected.createdAt, activeLocale) })}
                          </div>
                          <div className="history-diff-pane-list">
                            {diff.leftLines
                              .filter((line) => !changesOnly || diff.identical || line.type !== 'same')
                              .map((line, k) => (
                                <div key={'l-' + k} className={'diff-cell ' + line.type}>
                                  <span className="diff-no">{line.no}</span>
                                  <span className="diff-sign">
                                    {line.type === 'del' ? '−' : ''}
                                  </span>
                                  <span className="diff-text">{renderDiffText(line)}</span>
                                </div>
                              ))}
                          </div>
                        </div>
                        <div className="history-diff-pane">
                          <div className="diff-col-head">{t('history.currentVersion')}</div>
                          <div className="history-diff-pane-list">
                            {diff.rightLines
                              .filter((line) => !changesOnly || diff.identical || line.type !== 'same')
                              .map((line, k) => (
                                <div key={'r-' + k} className={'diff-cell ' + line.type}>
                                  <span className="diff-no">{line.no}</span>
                                  <span className="diff-sign">
                                    {line.type === 'add' ? '+' : ''}
                                  </span>
                                  <span className="diff-text">{renderDiffText(line)}</span>
                                </div>
                              ))}
                          </div>
                        </div>
                      </div>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      )}
      {confirm && (
        <Confirm
          title={t('history.confirmTitle')}
          text={t('history.confirmText')}
          action={t('history.confirmAction')}
          onConfirm={() => void restore()}
          onClose={() => setConfirm(false)}
        />
      )}
    </Modal>
  )
}
