import { Capacitor } from '@capacitor/core'
import { EditorContent, useEditorState, type Editor } from '@tiptap/react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNoteDraft } from './use-note-draft'
import { useEditorViewport } from './use-editor-viewport'
import { FluidPopover } from './FluidPopover'
import { FolderPicker } from './ChoiceMenu'
import { hideKeyboard } from './input-motion'
import { useMediaQuery } from './interaction'
import { registerBackHandler } from './native'
import { motionEnabled } from './motion'
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowDownToLine,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Clock3,
  Code2,
  Eye,
  FileDown,
  ImagePlus,
  MoreHorizontal,
  Paperclip,
  Pin,
  Printer,
  Redo2,
  Search,
  Share2,
  Star,
  Table2,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react'
import { searchKey } from './editor-extensions'
import { StylePanel, lineSpacings, PAPER_LABEL_KEYS, type ColorTray, type LineSpacingKey } from './StylePanel'
import { normalizePaperToken, paperOptionFor } from './palette'
import { countChars, type NoteDB } from './store'
import { IconButton, Modal, SearchField, type ModalHandle } from './ui'
import type { LocalRecord, Value } from './types'

function revealMatch(editor: Editor, scroll: HTMLElement | null) {
  const hit = editor.view.dom.querySelector('.search-hit-current')
  if (!hit || !scroll) return
  const bounds = scroll.getBoundingClientRect()
  const rect = hit.getBoundingClientRect()
  if (rect.top < bounds.top + 12 || rect.bottom > bounds.bottom - 62) {
    scroll.scrollTo({
      top: scroll.scrollTop + rect.top - bounds.top - Math.max(12, scroll.clientHeight * 0.28),
      behavior: motionEnabled() ? 'smooth' : 'instant',
    })
  }
}

export function NoteEditor({
  record,
  db,
  connected,
  onBack,
  onUpdate,
  onDelete,
  onHistory,
  onShare,
  folders,
  notify,
}: {
  record: LocalRecord
  db: NoteDB
  connected: boolean
  onBack: () => void
  onUpdate: (p: Partial<Value>, baseVersion?: number) => Promise<void>
  onDelete: () => void
  onHistory: () => void
  onShare: () => void
  folders: LocalRecord[]
  notify: (s: string) => void
}) {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const touch = useMediaQuery('(pointer: coarse)')
  const [colorTray, setColorTray] = useState<ColorTray>(null),
    [lineSpacing, setLineSpacing] = useState<LineSpacingKey>(() => {
      const saved = localStorage.getItem('yonote:lineSpacing')
      return lineSpacings.some((s) => s.key === saved) ? (saved as LineSpacingKey) : 'normal'
    }),
    [menu, setMenu] = useState(false),
    [find, setFind] = useState(''),
    [findOpen, setFindOpen] = useState(false),
    [exportOpen, setExport] = useState(false),
    [exportKeepPaper, setExportKeepPaper] = useState(true),
    [original, setOriginal] = useState(false)
  const editorMenu = useRef<HTMLButtonElement>(null)
  const editorMenuId = useId()
  const findInput = useRef<HTMLInputElement>(null)
  const exportDialog = useRef<ModalHandle>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const { editor, writer, title, changeTitle, source, changeSource, toggleSource, insertFiles } =
    useNoteDraft({ record, db, onUpdate, notify, original, scrollRef })
  const sourceMode = source !== null
  const {
    section, surface, sourceTextareaRef, titleInputRef, scrollJump, saveScroll,
    styleMounted, styleOpen, closeStyle, toggleStyle, scrollHandlers,
  } = useEditorViewport(editor, scrollRef, source?.text, touch)

  function closeFind() {
    setFindOpen(false)
    requestAnimationFrame(() => editorMenu.current?.focus({ preventScroll: true }))
  }
  useLayoutEffect(() => {
    if (findOpen) findInput.current?.focus({ preventScroll: true })
  }, [findOpen])
  useEffect(() => {
    return registerBackHandler('editor', () => {
      if (styleOpen) closeStyle()
      else if (findOpen) closeFind()
      else return false
      return true
    }, section.current ?? undefined)
  }, [findOpen, styleOpen])
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.view.dom.setAttribute('aria-label', t('editor.bodyAria'))
    editor.view.dispatch(editor.state.tr.setMeta('i18n', activeLocale))
  }, [editor, activeLocale, t])
  const state = useEditorState({
    editor,
    selector: (ctx) => {
      const ed = ctx.editor
      if (!ed) return null
      const searchState = searchKey.getState(ed.state)
      const { empty, $from, $to } = ed.state.selection
      const inTable = ed.isActive('table')
      return {
        task: ed.isActive('taskList'),
        inTable,
        showTableBar: inTable && (empty || (!touch && $from.sameParent($to))),
        selecting: touch && !empty,
        undo: ed.can().undo(),
        redo: ed.can().redo(),
        hitCount: searchState?.hits.length ?? 0,
        hitIndex: searchState?.index ?? 0,
      }
    },
  })
  const wordCount = useMemo(() => countChars(record.value.plainText || ''), [record.value.plainText])
  useEffect(() => {
    if (!editor) return
    const query = findOpen ? find.trim() : ''
    if (query === searchKey.getState(editor.state)?.query) return
    editor.view.dispatch(editor.state.tr.setMeta(searchKey, { query, index: 0 }))
    if (query) revealMatch(editor, scrollRef.current)
  }, [find, findOpen, editor])
  function stepMatch(direction: number) {
    if (!editor) return
    const search = searchKey.getState(editor.state)
    if (!search?.hits.length) return
    const count = search.hits.length
    editor.view.dispatch(editor.state.tr.setMeta(searchKey, { index: (search.index + count + direction) % count }))
    revealMatch(editor, scrollRef.current)
  }
  const toggleSourceMode = () => {
    if (!editor || editor.isDestroyed) return
    saveScroll()
    closeStyle(false)
    setMenu(false)
    setFindOpen(false)
    toggleSource()
  }
  const paper = normalizePaperToken(record.value.bgColor)
  const paperMeta = paperOptionFor(paper)
  const finishEditing = () => void writer.flush().then(onBack).catch(() => {})
  return (
    <section
      ref={section}
      className={'editor-pane ' + (styleMounted ? 'style-dock-active' : '')}
      data-paper={paper || undefined}
      aria-label={t('editor.noteEditorAria')}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === '/') {
          event.preventDefault()
          toggleSourceMode()
          return
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          if (sourceMode) return
          event.preventDefault()
          closeStyle(false)
          setMenu(false)
          setFindOpen(true)
          if (findOpen) findInput.current?.focus({ preventScroll: true })
        }
      }}>
      <header className="editor-nav">
        <IconButton className="editor-back" label={t('editor.backToList')} onClick={finishEditing}>
          <ArrowLeft size={21} />
        </IconButton>
        <div className="editor-nav-content" data-find={findOpen ? '' : undefined}>
          <div className="editor-nav-default" inert={findOpen}>
            <span className="saved-label">
              <Check size={15} />
              {connected && !record.dirty ? t('editor.synced') : t('editor.savedLocal')}
            </span>
            <div className="editor-actions">
              <IconButton
                label={sourceMode ? t('editor.previewMode') : t('editor.sourceMode')}
                active={sourceMode}
                onClick={toggleSourceMode}
              >
                {sourceMode ? <Eye size={19} /> : <Code2 size={19} />}
              </IconButton>
              {!sourceMode && (
                <>
                  <IconButton label={t('editor.undo')} disabled={!state?.undo} onClick={() => editor?.commands.undo()}>
                    <Undo2 size={19} />
                  </IconButton>
                  <IconButton label={t('editor.redo')} disabled={!state?.redo} onClick={() => editor?.commands.redo()}>
                    <Redo2 size={19} />
                  </IconButton>
                </>
              )}
              <div className="menu-anchor">
                <IconButton ref={editorMenu} id={editorMenuId + '-trigger'} popup={editorMenuId}
                  label={t('editor.moreActions')} expanded={menu} onClick={() => {
                    setMenu(!menu)
                    if (!menu) {
                      closeStyle(false)
                      void hideKeyboard()
                    }
                  }}>
                  <MoreHorizontal size={23} />
                </IconButton>
                <FluidPopover anchor={editorMenu} id={editorMenuId} open={menu} onClose={() => setMenu(false)}>
                  <button role="menuitem" onClick={() => void onUpdate({ pinned: !record.value.pinned }).catch(() => {})}>
                    <Pin size={17} />
                    {record.value.pinned ? t('context.unpin') : t('context.pin')}
                  </button>
                  <button role="menuitem" onClick={() => void onUpdate({ starred: !record.value.starred }).catch(() => {})}>
                    <Star size={17} />
                    {record.value.starred ? t('context.unstar') : t('context.star')}
                  </button>
                  <button role="menuitem" onClick={toggleSourceMode}>
                    {sourceMode ? <Eye size={17} /> : <Code2 size={17} />}
                    {sourceMode ? t('editor.previewMode') : t('editor.sourceMode')}
                  </button>
                  {!sourceMode && (
                    <button role="menuitem" onClick={() => setFindOpen(true)}>
                      <Search size={17} />
                      {t('editor.findInNote')}
                    </button>
                  )}
                  <button role="menuitem" onClick={onHistory}>
                    <Clock3 size={17} />
                    {t('editor.history')}
                  </button>
                  <hr role="separator" />
                  <button role="menuitem" onClick={onShare}>
                    <Share2 size={17} />
                    {t('editor.share')}
                  </button>
                  <button role="menuitem" onClick={() => setExport(true)}>
                    <FileDown size={17} />
                    {t('editor.export')}
                  </button>
                  <button
                    role="menuitem"
                    onClick={async () => {
                      setMenu(false)
                      if (!surface.current) return
                      try {
                        const { printNote } = await import('./export')
                        await printNote(record, surface.current, { keepPaper: false })
                      } catch (e) {
                        notify(t('editor.printFailed', { message: (e as Error).message }))
                      }
                    }}
                  >
                    <Printer size={17} />
                    {t('editor.printPdf')}
                  </button>
                  <hr role="separator" />
                  <button role="menuitem" className="text-danger"
                    onClick={() => void writer.flush().then(onDelete).catch(() => {})}>
                    <Trash2 size={17} />
                    {t('editor.moveToTrash')}
                  </button>
                </FluidPopover>
              </div>
              <IconButton className="mobile-done" label={t('editor.doneEditing')} onClick={finishEditing}>
                <Check size={23} />
              </IconButton>
            </div>
          </div>
          <div className="editor-find" inert={!findOpen}>
            <SearchField
              ref={findInput}
              label={t('editor.findAria')}
              placeholder={t('editor.findPlaceholder')}
              value={find}
              onChange={setFind}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                event.preventDefault()
                stepMatch(event.shiftKey ? -1 : 1)
              }}
            >
              <span className="find-count" role="status">
                {find.trim() && (state?.hitCount ? `${state.hitIndex + 1}/${state.hitCount}` : t('editor.noMatch'))}
              </span>
              <IconButton label={t('editor.prevMatch')} disabled={!state?.hitCount} onClick={() => stepMatch(-1)}>
                <ChevronUp size={17} />
              </IconButton>
              <IconButton label={t('editor.nextMatch')} disabled={!state?.hitCount} onClick={() => stepMatch(1)}>
                <ChevronDown size={17} />
              </IconButton>
              <IconButton className="find-close" label={t('editor.closeFind')} onClick={closeFind}><X size={17} /></IconButton>
            </SearchField>
          </div>
        </div>
      </header>
      <div
        ref={scrollRef}
        className="editor-scroll"
        data-motion-scroll=""
        {...scrollHandlers}
      >
        <article
          ref={surface}
          className="note-paper"
          style={{
            '--note-lh': (lineSpacings.find((s) => s.key === lineSpacing) || lineSpacings[1]).lh,
            '--note-gap': (lineSpacings.find((s) => s.key === lineSpacing) || lineSpacings[1]).gap,
          } as React.CSSProperties}
        >
          <input
            ref={titleInputRef}
            className="note-title"
            autoFocus={!record.value.title && !record.value.plainText && matchMedia('(min-width: 701px)').matches}
            aria-label={t('editor.titleAria')}
            placeholder={t('editor.titlePlaceholder')}
            value={title}
            maxLength={500}
            onChange={(e) => changeTitle(e.target.value)}
          />
          <div className="note-meta">
            <FolderPicker label={t('editor.folderAria')} folders={folders} value={record.value.folderId || ''}
              onChange={(folderId) => void onUpdate({ folderId }).catch(() => {})} />
            <time>
              {new Date(record.value.createdAt || record.updatedAt).toLocaleString(activeLocale, {
                month: 'long',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </time>
            {record.value.starred && <Star className="accent" size={14} fill="currentColor" />}
            {record.value.pinned && <Pin className="accent" size={14} />}
          </div>
          <div
            className="note-body-wrap"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node))
                void writer.flush().catch(() => {})
            }}
          >
            {sourceMode && (
              <div className="source-editor-wrap">
                {source.lossy && <div className="source-hint">{t('editor.sourceModeHint')}</div>}
                <textarea
                  ref={sourceTextareaRef}
                  className="source-editor"
                  aria-label={t('editor.sourceMode')}
                  placeholder={t('editor.sourcePlaceholder')}
                  spellCheck={false}
                  value={source.text}
                  onChange={(e) => changeSource(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                      e.preventDefault()
                      const el = e.currentTarget
                      const start = el.selectionStart
                      const end = el.selectionEnd
                      const next = el.value.slice(0, start) + '  ' + el.value.slice(end)
                      changeSource(next)
                      requestAnimationFrame(() => {
                        el.selectionStart = el.selectionEnd = start + 2
                      })
                    }
                  }}
                />
              </div>
            )}
            <div hidden={sourceMode} onFocusCapture={() => closeStyle(false)}>
              <EditorContent editor={editor} />
            </div>
          </div>
          {wordCount > 0 && (
            <footer className="word-count">{t('editor.charCount', { count: wordCount })}</footer>
          )}
        </article>
      </div>
      {(sourceMode || !state?.selecting) && (scrollJump.top || scrollJump.bottom) && (
        <div className="editor-scroll-jump glass" aria-label={t('editor.quickJumpAria')}>
          {scrollJump.top && (
            <IconButton
              label={t('editor.scrollTop')}
              onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
            >
              <ArrowUp size={18} />
            </IconButton>
          )}
          {scrollJump.bottom && (
            <IconButton
              label={t('editor.scrollBottom')}
              onClick={() =>
                scrollRef.current?.scrollTo({
                  top: scrollRef.current.scrollHeight,
                  behavior: 'smooth',
                })
              }
            >
              <ArrowDown size={18} />
            </IconButton>
          )}
        </div>
      )}
      <div className="editor-bottom" hidden={sourceMode}>
        {!sourceMode && state?.showTableBar && editor && (
          <div
            className="table-bar glass"
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).closest('button')) e.preventDefault()
            }}
          >
            <button type="button" onClick={() => editor.chain().focus().addRowAfter().run()}>
              {t('editor.tableAddRow')}
            </button>
            <button type="button" onClick={() => editor.chain().focus().deleteRow().run()}>
              {t('editor.tableDeleteRow')}
            </button>
            <span className="toolbar-divider" />
            <button type="button" onClick={() => editor.chain().focus().addColumnAfter().run()}>
              {t('editor.tableAddCol')}
            </button>
            <button type="button" onClick={() => editor.chain().focus().deleteColumn().run()}>
              {t('editor.tableDeleteCol')}
            </button>
            <span className="toolbar-divider" />
            <button type="button" className="text-danger" onClick={() => editor.chain().focus().deleteTable().run()}>
              {t('editor.tableDelete')}
            </button>
          </div>
        )}
        <div
          className="editor-toolbar glass"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('button')) e.preventDefault()
          }}
        >
          <IconButton label={t('editor.styleToolbar')} expanded={styleOpen} onClick={toggleStyle}>
            <Type size={22} />
          </IconButton>
          <IconButton
            label={t('editor.insertTask')}
            active={state?.task}
            onClick={() => {
              const chain = editor?.chain()
              if (chain) (styleOpen ? chain : chain.focus()).toggleTaskList().run()
            }}
          >
            <CheckCheck size={23} />
          </IconButton>
          <IconButton
            label={t('editor.insertTable')}
            active={state?.inTable}
            onClick={() => {
              const chain = editor?.chain()
              if (chain) (styleOpen ? chain : chain.focus()).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
            }}
          >
            <Table2 size={21} />
          </IconButton>
          <span className="toolbar-divider" />
          <IconButton
            label={t('editor.insertImage')}
            onClick={() => {
              if (inputRef.current) {
                inputRef.current.accept = 'image/*'
                inputRef.current.click()
              }
            }}
          >
            <ImagePlus size={22} />
          </IconButton>
          <IconButton
            label={t('editor.insertAttachment')}
            onClick={() => {
              if (inputRef.current) {
                inputRef.current.accept = '*/*'
                inputRef.current.click()
              }
            }}
          >
            <Paperclip size={22} />
          </IconButton>
          <span className="toolbar-divider" />
          <IconButton
            label={t('editor.exportNote')}
            onClick={() => {
              setExport(true)
            }}
          >
            <ArrowDownToLine size={21} />
          </IconButton>
        </div>
        <input
          ref={inputRef}
          className="visually-hidden"
          type="file"
          multiple
          onChange={(e) => {
            void insertFiles(Array.from(e.target.files || []))
            e.target.value = ''
          }}
        />
      </div>
      {styleMounted && editor && (
        <StylePanel editor={editor} styleOpen={styleOpen} onClose={closeStyle} task={!!state?.task}
          colorTray={colorTray} setColorTray={setColorTray} lineSpacing={lineSpacing} setLineSpacing={setLineSpacing}
          paper={paper} onPaperChange={(bgColor) => void onUpdate({ bgColor }).catch(() => {})}
          original={original} setOriginal={setOriginal} />
      )}
      {exportOpen && (
        <Modal ref={exportDialog} title={t('exportModal.title')} onClose={() => setExport(false)}>
          {paper && (
            <label className="export-paper-option">
              <input
                type="checkbox"
                checked={exportKeepPaper}
                onChange={(e) => setExportKeepPaper(e.target.checked)}
              />
              <span className="export-paper-swatch" style={{ background: paperMeta.lightSurface }} aria-hidden="true" />
              <span>{t('exportModal.keepPaper', { paper: t(PAPER_LABEL_KEYS[paperMeta.id]) })}</span>
            </label>
          )}
          <div className="export-options">
            {(['md', 'png', 'pdf'] as const).map((type) => (
              <button
                className="secondary"
                key={type}
                onClick={async () => {
                  try {
                    const keepPaper = !!paper && exportKeepPaper
                    if (type === 'pdf') exportDialog.current?.dismiss()
                    const { exportNote } = await import('./export')
                    await exportNote(type, record, editor!, surface.current!, { keepPaper })
                    if (type === 'pdf') {
                      notify(t('exportModal.pdfOpened'))
                    } else {
                      notify(t('exportModal.exported', { type: type.toUpperCase() }))
                      exportDialog.current?.dismiss()
                    }
                  } catch (e) {
                    notify(t('exportModal.failed', { message: (e as Error).message }))
                  }
                }}
              >
                <FileDown />
                {t(`exportModal.${type}`)}
              </button>
            ))}
          </div>
        </Modal>
      )}
    </section>
  )
}
