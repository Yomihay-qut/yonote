import { Capacitor } from '@capacitor/core'
import { useEditor, EditorContent, useEditorState, type Editor, type JSONContent } from '@tiptap/react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from './i18n'
import { BufferedSave } from './buffered-save'
import { FluidPopover } from './FluidPopover'
import { FolderPicker } from './ChoiceMenu'
import { bindSelectionSafeInput, hideKeyboard, showKeyboard, useInputDock } from './input-motion'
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
import { editorExtensions, searchKey } from './editor-extensions'
import { StylePanel, lineSpacings, PAPER_LABEL_KEYS, type ColorTray, type LineSpacingKey } from './StylePanel'
import {
  collectAttachmentSizes,
  hasLossyRichFormatting,
  parseMarkdownToDocJSON,
  serializeDocToMarkdown,
} from './markdown'
import { addFile } from './media'
import { normalizePaperToken, paperOptionFor } from './palette'
import { canonicalJSON, countChars, emptyDoc, type NoteDB } from './store'
import { noteClipboard } from './paste'
import { bindSelectionScroll } from './selection-scroll'
import { IconButton, Modal, SearchField, type ModalHandle } from './ui'
import type { Doc, LocalRecord, Value } from './types'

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
  const [styleOpen, setStyle] = useState(false),
    [colorTray, setColorTray] = useState<ColorTray>(null),
    [lineSpacing, setLineSpacing] = useState<LineSpacingKey>(() => {
      const saved = localStorage.getItem('yonote:lineSpacing')
      return lineSpacings.some((s) => s.key === saved) ? (saved as LineSpacingKey) : 'normal'
    }),
    [menu, setMenu] = useState(false),
    [find, setFind] = useState(''),
    [findOpen, setFindOpen] = useState(false),
    [exportOpen, setExport] = useState(false),
    [exportKeepPaper, setExportKeepPaper] = useState(true),
    [original, setOriginal] = useState(false),
    [sourceMode, setSourceMode] = useState(false),
    [sourceText, setSourceText] = useState(''),
    [sourceLossy, setSourceLossy] = useState(false)
  const section = useRef<HTMLElement>(null)
  const editorMenu = useRef<HTMLButtonElement>(null)
  const editorMenuId = useId()
  const findInput = useRef<HTMLInputElement>(null)
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null)
  const modeScroll = useRef<number | null>(null)
  const sourceModeRef = useRef(false)
  sourceModeRef.current = sourceMode
  const sourceTextRef = useRef(sourceText)
  sourceTextRef.current = sourceText
  const sourceDirtyRef = useRef(false)
  const sourceAttachmentSizesRef = useRef<Map<string, number>>(new Map())
  const exportDialog = useRef<ModalHandle>(null)
  const styleMounted = useInputDock(styleOpen, section)
  const restoreKeyboard = useRef(false)
  function closeFind() {
    setFindOpen(false)
    requestAnimationFrame(() => editorMenu.current?.focus({ preventScroll: true }))
  }
  useLayoutEffect(() => {
    if (findOpen) findInput.current?.focus({ preventScroll: true })
  }, [findOpen])
  useEffect(() => {
    setSourceMode(false)
    sourceModeRef.current = false
    sourceDirtyRef.current = false
    setSourceText('')
    setSourceLossy(false)
  }, [record.id])
  useEffect(() => {
    return registerBackHandler('editor', () => {
      if (styleOpen) closeStyle()
      else if (findOpen) closeFind()
      else return false
      return true
    }, section.current ?? undefined)
  }, [findOpen, styleOpen])
  const [title, setTitle] = useState(record.value.title || '')
  const titleRef = useRef(title)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const updateRef = useRef(onUpdate)
  updateRef.current = onUpdate
  const contentRef = useRef<string | null>(null)
  const lastContentObjRef = useRef(record.value.content)
  const lastUpdate = useRef(0)
  const surface = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollPointerDown = useRef<{ x: number; y: number; insideProse: boolean } | null>(null)
  const [scrollJump, setScrollJump] = useState({ top: false, bottom: false })
  const editorRef = useRef<Editor | null>(null)
  const recordRef = useRef(record)
  recordRef.current = record
  const baseVersion = useRef(record.version)
  const writer = useMemo(
    () =>
      new BufferedSave(
        async () => {
          const current = editorRef.current
          if (!current || current.isDestroyed) return
          if (sourceModeRef.current && sourceDirtyRef.current) {
            const parsed = parseMarkdownToDocJSON(sourceTextRef.current, sourceAttachmentSizesRef.current) as Doc
            current.commands.setContent(parsed, { emitUpdate: false })
            sourceDirtyRef.current = false
          }
          const content = current.getJSON() as Doc
          lastUpdate.current = Date.now()
          lastContentObjRef.current = content
          contentRef.current = null
          await updateRef.current({
            title: titleRef.current,
            content,
            plainText: current.getText({ blockSeparator: '\n' }),
          }, baseVersion.current)
        },
        (error) => notify(i18n.t('common.saveFailedKeepPage', { message: error instanceof Error ? error.message : String(error) })),
      ),
    [record.id],
  )
  const scheduleSave = () => {
    if (!writer.hasPending && !composing.current) {
      baseVersion.current = Math.max(baseVersion.current, recordRef.current.version)
    }
    writer.schedule()
  }
  useEffect(
    () => () => {
      if (composing.current) writer.schedule()
      void writer.dispose().catch(() => {})
    },
    [writer],
  )
  const extensions = useMemo(() => [...editorExtensions, noteClipboard(() => scrollRef.current)], [])
  const editor = useEditor(
    {
      extensions,
      content: record.value.content || emptyDoc,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: { class: 'note-body', 'aria-label': i18n.t('editor.bodyAria'), spellcheck: 'false' },
        handleDOMEvents: {
          compositionstart() {
            if (!writer.hasPending) {
              baseVersion.current = Math.max(baseVersion.current, recordRef.current.version)
            }
            composing.current = true
            return false
          },
          compositionend() {
            composing.current = false
            queueMicrotask(() => {
              if (editor && !editor.isDestroyed) writer.schedule()
            })
            return false
          },
          paste(_view, event) {
            const files = Array.from(event.clipboardData?.files || [])
            if (files.length) {
              event.preventDefault()
              void insertFiles(files)
              return true
            }
            return false
          },
          drop(_view, event) {
            const files = Array.from(event.dataTransfer?.files || [])
            if (files.length) {
              event.preventDefault()
              void insertFiles(files)
              return true
            }
            return false
          },
        },
      },
      onUpdate: ({ editor }) => {
        if (!composing.current) scheduleSave()
      },
    },
    [record.id],
  )
  editorRef.current = editor
  useLayoutEffect(() => {
    const el = sourceTextareaRef.current
    const scroll = scrollRef.current
    if (!sourceMode || !el || !scroll) return
    // Measuring an auto-height textarea temporarily collapses the scroll range.
    const top = scroll.scrollTop
    const atEnd = el.selectionStart === el.value.length && top > 0 &&
      scroll.scrollHeight - scroll.clientHeight - top <= 32
    el.style.height = 'auto'
    el.style.height = Math.max(260, el.scrollHeight) + 'px'
    scroll.scrollTop = atEnd ? scroll.scrollHeight : top
  }, [sourceMode, sourceText])
  useLayoutEffect(() => {
    const ratio = modeScroll.current
    const scroll = scrollRef.current
    if (ratio === null || !scroll || !editor || editor.isDestroyed) return
    modeScroll.current = null
    const el = sourceTextareaRef.current
    if (el && ratio === 1) el.setSelectionRange(el.value.length, el.value.length)
    if (!touch) {
      if (el) el.focus({ preventScroll: true })
      else editor.view.focus()
    }
    // The dock, soft keyboard and images can finish resizing after the toggle.
    const restore = () => {
      scroll.scrollTop = ratio * Math.max(0, scroll.scrollHeight - scroll.clientHeight)
    }
    restore()
    const resize = new ResizeObserver(restore)
    resize.observe(scroll)
    if (surface.current) resize.observe(surface.current)
    const pane = section.current!
    const events = ['pointerdown', 'touchstart', 'wheel', 'keydown', 'beforeinput']
    const stop = () => {
      resize.disconnect()
      clearTimeout(timer)
      for (const event of events) pane.removeEventListener(event, stop, true)
    }
    const timer = setTimeout(stop, 500)
    for (const event of events) pane.addEventListener(event, stop, { capture: true, passive: true })
    return stop
  }, [sourceMode, editor, touch])
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.view.dom.setAttribute('aria-label', t('editor.bodyAria'))
    editor.view.dispatch(editor.state.tr.setMeta('i18n', activeLocale))
  }, [editor, activeLocale, t])
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    return bindSelectionSafeInput(editor.view.dom)
  }, [editor])
  useEffect(() => {
    if (!touch || !editor || editor.isDestroyed || sourceMode || !scrollRef.current) return
    return bindSelectionScroll(editor, scrollRef.current)
  }, [editor, sourceMode, touch])
  useEffect(() => {
    const el = titleInputRef.current
    if (!el) return
    return bindSelectionSafeInput(el)
  }, [record.id])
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
  // Keep baseVersion in sync with our own acknowledged sync receipts even while typing/composing,
  // preventing single-tab self-conflicts when an in-flight save returns a newer version.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const prevBase = baseVersion.current
    if (record.ownAckedVersion && record.ownAckedVersion > baseVersion.current) {
      baseVersion.current = record.ownAckedVersion
    }
    if (record.dirty || composing.current || writer.hasPending) return
    const versionAdvanced = record.version > prevBase
    if (record.version > baseVersion.current) {
      baseVersion.current = record.version
    }
    if (
      record.value.content !== lastContentObjRef.current &&
      (versionAdvanced || Date.now() - lastUpdate.current > 500)
    ) {
      const next = canonicalJSON(record.value.content || emptyDoc)
      const prev = contentRef.current ?? canonicalJSON(editor.getJSON())
      contentRef.current = next
      lastContentObjRef.current = record.value.content
      if (next !== prev) {
        const scroller = scrollRef.current
        const savedScroll = scroller?.scrollTop ?? 0
        const { from, to } = editor.state.selection
        editor.commands.setContent(record.value.content || emptyDoc, { emitUpdate: false })
        const maxPos = editor.state.doc.content.size
        try {
          editor.commands.setTextSelection({
            from: Math.min(from, maxPos),
            to: Math.min(to, maxPos),
          })
        } catch {
          // Ignore if previous offset is no longer valid in the remote document.
        }
        if (scroller) scroller.scrollTop = savedScroll
        if (sourceModeRef.current && !sourceDirtyRef.current) {
          const syncedDoc = editor.getJSON()
          sourceAttachmentSizesRef.current = collectAttachmentSizes(syncedDoc)
          setSourceLossy(hasLossyRichFormatting(syncedDoc))
          const md = serializeDocToMarkdown(syncedDoc)
          sourceTextRef.current = md
          setSourceText(md)
        }
      }
    }
    if (record.value.title !== titleRef.current) {
      setTitle(record.value.title || '')
      titleRef.current = record.value.title || ''
    }
  }, [record.rev, record.version, record.ownAckedVersion, record.dirty, editor])
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    let prevHeight = viewport.height
    let raf1 = 0
    let raf2 = 0
    const onResize = () => {
      const nextHeight = viewport.height
      const shrank = prevHeight - nextHeight > 80
      prevHeight = nextHeight
      if (!shrank) return
      if (!editor || editor.isDestroyed || !editor.isFocused || !editor.state.selection.empty) return
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          const scroller = scrollRef.current
          if (!scroller || editor.isDestroyed || !editor.isFocused) return
          try {
            const coords = editor.view.coordsAtPos(editor.state.selection.head)
            const bounds = scroller.getBoundingClientRect()
            if (coords.bottom > bounds.bottom - 20) {
              scroller.scrollTop += coords.bottom - bounds.bottom + 28
            }
          } catch {}
        })
      })
    }
    viewport.addEventListener('resize', onResize)
    return () => {
      viewport.removeEventListener('resize', onResize)
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [editor])
  useEffect(() => {
    const scroller = scrollRef.current
    const paper = surface.current
    if (!scroller) return
    let raf = 0
    const measure = () => {
      raf = 0
      const scrollable = scroller.scrollHeight > scroller.clientHeight + 360
      const top = scrollable && scroller.scrollTop > 180
      const bottom = scrollable && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 180
      setScrollJump((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure)
    }
    measure()
    scroller.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    ro.observe(scroller)
    if (paper) ro.observe(paper)
    return () => {
      cancelAnimationFrame(raf)
      scroller.removeEventListener('scroll', schedule)
      ro.disconnect()
    }
  }, [record.id])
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
  async function insertFiles(files: File[]) {
    if (!editor || editor.isDestroyed) return
    const nodes: JSONContent[] = []
    try {
      for (const file of files) {
        const a = await addFile(db, record.id, file, original)
        nodes.push(
          a.mime.startsWith('image/') && a.mime !== 'image/svg+xml'
            ? { type: 'image', attrs: { attachmentId: a.id, alt: a.name } }
            : { type: 'attachment', attrs: { attachmentId: a.id, name: a.name, size: a.size } },
        )
      }
    } catch (e) {
      notify((e as Error).message)
    }
    if (!nodes.length || editor.isDestroyed) return
    try {
      // Inserting a block can select it, so replace the selection only once for the whole batch.
      editor.chain().focus().insertContent(nodes).run()
      await writer.flush()
    } catch (e) {
      notify((e as Error).message)
    }
  }
  function closeStyle(resumeKeyboard = true) {
    if (!styleOpen) return
    setStyle(false)
    const resume = resumeKeyboard && restoreKeyboard.current
    restoreKeyboard.current = false
    if (resume) {
      editor?.view.dom.removeAttribute('inputmode')
      editor?.commands.focus(undefined, { scrollIntoView: false })
      showKeyboard()
    }
  }
  const toggleStyle = () => {
    if (sourceMode) return
    if (styleOpen) {
      closeStyle()
    } else {
      restoreKeyboard.current = !!editor?.isFocused
      setStyle(true)
      void hideKeyboard()
    }
  }
  const syncSourceToEditor = () => {
    if (!editor || editor.isDestroyed || !sourceDirtyRef.current) return false
    const parsed = parseMarkdownToDocJSON(sourceTextRef.current, sourceAttachmentSizesRef.current) as Doc
    editor.commands.setContent(parsed, { emitUpdate: false })
    sourceDirtyRef.current = false
    scheduleSave()
    return true
  }
  const toggleSourceMode = () => {
    if (!editor || editor.isDestroyed) return
    const scroll = scrollRef.current
    if (scroll) {
      const max = scroll.scrollHeight - scroll.clientHeight
      const top = Math.max(0, scroll.scrollTop)
      modeScroll.current = max <= 0 || top === 0 ? 0 : max - top <= 32 ? 1 : top / max
    }
    closeStyle(false)
    setMenu(false)
    if (!sourceMode) {
      setFindOpen(false)
      const doc = editor.getJSON()
      sourceAttachmentSizesRef.current = collectAttachmentSizes(doc)
      setSourceLossy(hasLossyRichFormatting(doc))
      const md = serializeDocToMarkdown(doc)
      sourceTextRef.current = md
      sourceDirtyRef.current = false
      setSourceText(md)
      setSourceMode(true)
    } else {
      syncSourceToEditor()
      setSourceMode(false)
    }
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
        onPointerDown={(e) => {
          if (e.button !== 0) {
            scrollPointerDown.current = null
            return
          }
          scrollPointerDown.current = {
            x: e.clientX,
            y: e.clientY,
            insideProse: !!(e.target as HTMLElement).closest('.tiptap'),
          }
        }}
        onClick={(e) => {
          const down = scrollPointerDown.current
          scrollPointerDown.current = null
          if (e.target !== e.currentTarget && e.target !== surface.current) return
          if (!down || down.insideProse || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return
          const sel = window.getSelection()
          if (sel && !sel.isCollapsed) return
          if (sourceModeRef.current) {
            sourceTextareaRef.current?.focus({ preventScroll: true })
            return
          }
          if (!editor || editor.isDestroyed) return
          const prose = editor.view.dom
          const proseRect = prose.getBoundingClientRect()
          if (e.clientY < proseRect.top) return
          const contentBottom = prose.lastElementChild?.getBoundingClientRect().bottom ?? proseRect.top
          if (e.clientY >= contentBottom) {
            prose.removeAttribute('inputmode')
            editor.commands.focus('end')
            return
          }
          const clampedX = Math.max(proseRect.left + 2, Math.min(e.clientX, proseRect.right - 2))
          const hit = editor.view.posAtCoords({ left: clampedX, top: e.clientY })
          if (hit) {
            prose.removeAttribute('inputmode')
            editor.commands.focus(hit.pos, { scrollIntoView: false })
          }
        }}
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
            onChange={(e) => {
              setTitle(e.target.value)
              titleRef.current = e.target.value
              scheduleSave()
            }}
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
                {sourceLossy && <div className="source-hint">{t('editor.sourceModeHint')}</div>}
                <textarea
                  ref={sourceTextareaRef}
                  className="source-editor"
                  aria-label={t('editor.sourceMode')}
                  placeholder={t('editor.sourcePlaceholder')}
                  spellCheck={false}
                  value={sourceText}
                  onChange={(e) => {
                    const val = e.target.value
                    setSourceText(val)
                    sourceTextRef.current = val
                    sourceDirtyRef.current = true
                    scheduleSave()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                      e.preventDefault()
                      const el = e.currentTarget
                      const start = el.selectionStart
                      const end = el.selectionEnd
                      const next = el.value.slice(0, start) + '  ' + el.value.slice(end)
                      setSourceText(next)
                      sourceTextRef.current = next
                      sourceDirtyRef.current = true
                      scheduleSave()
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
              syncSourceToEditor()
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
