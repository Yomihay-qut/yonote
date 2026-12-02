import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, Trash2 } from 'lucide-react'
import i18n from './i18n'
import { FolderPicker } from './ChoiceMenu'
import { bindSelectionSafeInput } from './input-motion'
import { BufferedSave } from './buffered-save'
import { IconButton } from './ui'
import type { LocalRecord, Value } from './types'

function dateLabel(s: string, locale: string) {
  const d = new Date(s),
    today = new Date()
  if (d.toDateString() === today.toDateString())
    return i18n.t('date.todayTime', {
      lng: locale,
      time: d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
    })
  return d.toLocaleDateString(locale, { month: 'long', day: 'numeric' })
}

export function TodoEditor({
  record,
  folders,
  onBack,
  onUpdate,
  onDelete,
}: {
  record: LocalRecord
  folders: LocalRecord[]
  onBack: () => void
  onUpdate: (p: Partial<Value>, baseVersion?: number) => Promise<void>
  onDelete: () => void
}) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const [draft, setDraft] = useState({
    title: record.value.title || '',
    note: record.value.note || '',
  })
  const latest = useRef(draft)
  latest.current = draft
  const updateRef = useRef(onUpdate)
  updateRef.current = onUpdate
  const base = useRef(record.version)
  const recordRef = useRef(record)
  recordRef.current = record
  const titleEl = useRef<HTMLInputElement>(null)
  const noteEl = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const cleanups: (() => void)[] = []
    if (titleEl.current) cleanups.push(bindSelectionSafeInput(titleEl.current))
    if (noteEl.current) cleanups.push(bindSelectionSafeInput(noteEl.current))
    return () => cleanups.forEach((fn) => fn())
  }, [record.id])
  const writer = useMemo(
    () =>
      new BufferedSave(
        () => updateRef.current(latest.current, base.current),
        () => {},
      ),
    [record.id],
  )
  useEffect(
    () => () => {
      void writer.dispose().catch(() => {})
    },
    [writer],
  )
  useEffect(() => {
    if (record.ownAckedVersion && record.ownAckedVersion > base.current) {
      base.current = record.ownAckedVersion
    }
    if (
      record.version > base.current &&
      (record.value.title || '') === latest.current.title &&
      (record.value.note || '') === latest.current.note
    ) {
      base.current = record.version
    }
    if (!record.dirty && !writer.hasPending) {
      const value = { title: record.value.title || '', note: record.value.note || '' }
      latest.current = value
      base.current = Math.max(base.current, record.version)
      setDraft(value)
    }
  }, [record.version, record.ownAckedVersion, record.dirty])
  function change(patch: Partial<typeof draft>) {
    if (!writer.hasPending) {
      base.current = Math.max(base.current, recordRef.current.version, recordRef.current.ownAckedVersion || 0)
    }
    latest.current = { ...latest.current, ...patch }
    setDraft(latest.current)
    writer.schedule()
  }
  const back = () =>
    void writer
      .flush()
      .then(onBack)
      .catch(() => {})
  return (
    <section className="editor-pane" aria-label={t('todo.editorAria')}>
      <header className="editor-nav">
        <IconButton className="editor-back" label={t('todo.backToList')} onClick={back}>
          <ArrowLeft size={21} />
        </IconButton>
        <span className="editor-breadcrumb">{t('todo.breadcrumb')}</span>
        <div className="editor-actions">
          <IconButton label={t('editor.moveToTrash')} onClick={onDelete}>
            <Trash2 size={19} />
          </IconButton>
          <IconButton className="mobile-done" label={t('editor.doneEditing')} onClick={back}>
            <Check size={21} />
          </IconButton>
        </div>
      </header>
      <div className="editor-scroll todo-scroll" data-motion-scroll="">
        <div className="todo-detail">
          <div className="todo-title-row">
            <button
              type="button"
              className="task-status"
              aria-pressed={!!record.value.done}
              aria-label={t(record.value.done ? 'todo.markIncomplete' : 'todo.markComplete')}
              onClick={() =>
                void onUpdate({
                  done: !record.value.done,
                  doneAt: !record.value.done ? new Date().toISOString() : null,
                }).catch(() => {})
              }
            >
              <span><Check size={15} strokeWidth={2.6} /></span>
            </button>
            <input
              ref={titleEl}
              autoFocus={!record.value.title && !record.value.note && matchMedia('(min-width: 701px)').matches}
              aria-label={t('todo.titleAria')}
              className="note-title"
              placeholder={t('todo.titlePlaceholder')}
              maxLength={500}
              value={draft.title}
              onChange={(e) => change({ title: e.target.value })}
            />
          </div>
          <div className="note-meta">
            <FolderPicker label={t('todo.folderAria')} folders={folders} value={record.value.folderId || ''}
              onChange={(folderId) => void onUpdate({ folderId }).catch(() => {})} />
            <span>
              {record.value.done
                ? t('date.completedAt', {
                    time: dateLabel(record.value.doneAt || record.updatedAt, activeLocale),
                  })
                : t('date.createdAt', {
                    time: dateLabel(record.value.createdAt || record.updatedAt, activeLocale),
                  })}
            </span>
          </div>
          <textarea
            ref={noteEl}
            aria-label={t('todo.noteAria')}
            className="todo-notes"
            placeholder={t('todo.notePlaceholder')}
            value={draft.note}
            onChange={(e) => change({ note: e.target.value })}
          />
        </div>
      </div>
    </section>
  )
}
