import { useEditor, type Editor, type JSONContent } from '@tiptap/react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { BufferedSave } from './buffered-save'
import { editorExtensions } from './editor-extensions'
import i18n from './i18n'
import { useEvent } from './interaction'
import {
  collectAttachmentSizes,
  hasLossyRichFormatting,
  parseMarkdownToDocJSON,
  serializeDocToMarkdown,
} from './markdown'
import { addFile } from './media'
import { noteClipboard } from './paste'
import { canonicalJSON, emptyDoc, type NoteDB } from './store'
import type { Doc, LocalRecord, Value } from './types'

type Source = { text: string; lossy: boolean; sizes: Map<string, number> }

function sourceFrom(editor: Editor): Source {
  const doc = editor.getJSON()
  return {
    text: serializeDocToMarkdown(doc),
    lossy: hasLossyRichFormatting(doc),
    sizes: collectAttachmentSizes(doc),
  }
}

// The parent keys NoteEditor by record ID. One writer owns both modes, so a
// blur, export or switch sees the very same text as the next scheduled save.
export function useNoteDraft({
  record, db, onUpdate, notify, original, scrollRef,
}: {
  record: LocalRecord
  db: NoteDB
  onUpdate: (patch: Partial<Value>, base?: number) => Promise<void>
  notify: (message: string) => void
  original: boolean
  scrollRef: RefObject<HTMLDivElement | null>
}) {
  const [title, setTitle] = useState(record.value.title || '')
  const titleRef = useRef(title)
  const [source, setSource] = useState<Source | null>(null)
  const pendingSource = useRef<Source | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const composing = useRef(false)
  const baseVersion = useRef(record.version)
  const lastContent = useRef(record.value.content)
  const update = useEvent(onUpdate)

  function applySource(current: Editor) {
    const pending = pendingSource.current
    if (!pending) return
    current.commands.setContent(parseMarkdownToDocJSON(pending.text, pending.sizes), { emitUpdate: false })
    pendingSource.current = null
  }
  const writer = useMemo(
    () => new BufferedSave(
      async () => {
        const current = editorRef.current
        if (!current || current.isDestroyed) return
        applySource(current)
        const content = current.getJSON() as Doc
        lastContent.current = content
        await update({
          title: titleRef.current,
          content,
          plainText: current.getText({ blockSeparator: '\n' }),
        }, baseVersion.current)
      },
      (error) => notify(i18n.t('common.saveFailedKeepPage', {
        message: error instanceof Error ? error.message : String(error),
      })),
    ),
    [record.id],
  )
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
      onUpdate: () => {
        if (!composing.current) writer.schedule()
      },
    },
    [record.id],
  )
  editorRef.current = editor

  // Only advance across versions this editor saw. A server merge arriving
  // during composition or a buffered save has to be reconciled on the server.
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return
    baseVersion.current = Math.max(baseVersion.current, record.ownAckedVersion || 0)
    if (record.dirty || composing.current || writer.hasPending) return
    baseVersion.current = Math.max(baseVersion.current, record.version)
    const incoming = record.value.content
    if (incoming !== lastContent.current) {
      lastContent.current = incoming
      const next = incoming || emptyDoc
      if (canonicalJSON(next) !== canonicalJSON(editor.getJSON())) {
        const scroll = scrollRef.current
        const savedTop = scroll?.scrollTop ?? 0
        const { from, to } = editor.state.selection
        editor.commands.setContent(next, { emitUpdate: false })
        const limit = editor.state.doc.content.size
        editor.commands.setTextSelection({ from: Math.min(from, limit), to: Math.min(to, limit) })
        if (scroll) scroll.scrollTop = savedTop
        if (source && !pendingSource.current) setSource(sourceFrom(editor))
      }
    }
    const incomingTitle = record.value.title || ''
    if (titleRef.current !== incomingTitle) {
      titleRef.current = incomingTitle
      setTitle(incomingTitle)
    }
  }, [record.rev, record.version, record.ownAckedVersion, record.dirty, editor, writer])

  function changeTitle(value: string) {
    titleRef.current = value
    setTitle(value)
    writer.schedule()
  }
  function changeSource(text: string) {
    if (!source) return
    const next = { ...source, text }
    pendingSource.current = next
    setSource(next)
    writer.schedule()
  }
  function toggleSource() {
    if (!editor || editor.isDestroyed) return
    if (source) {
      applySource(editor)
      setSource(null)
    } else {
      setSource(sourceFrom(editor))
    }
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

  return { editor, writer, title, changeTitle, source, changeSource, toggleSource, insertFiles }
}
