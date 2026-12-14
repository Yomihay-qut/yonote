import StarterKit from '@tiptap/starter-kit'
import { TextStyle, Color, FontSize } from '@tiptap/extension-text-style'
import TextAlign from '@tiptap/extension-text-align'
import Highlight from '@tiptap/extension-highlight'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { Table, TableKit } from '@tiptap/extension-table'
import { tableEditingKey } from '@tiptap/pm/tables'
import Placeholder from '@tiptap/extension-placeholder'
import { Extension, markInputRule, type InputRule } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, NodeSelection, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import i18n from './i18n'
import { FileAttachment } from './attachments'
import { LocalImage } from './image-node'
import { normalizeHighlightToken, normalizeInkToken } from './palette'

type SearchHit = { from: number; to: number }
type NoteSearch = { query: string; index: number; hits: SearchHit[]; decorations: DecorationSet }
export const searchKey = new PluginKey<NoteSearch>('note-search')

function matchingText(doc: ProseMirrorNode, query: string) {
  const hits: SearchHit[] = []
  if (!query) return hits
  const pattern = new RegExp(query.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&'), 'giu')
  doc.descendants((block, pos) => {
    if (!block.isTextblock) return
    for (const match of block.textBetween(0, block.content.size, '', '\ufffc').matchAll(pattern)) {
      const from = pos + 1 + match.index!
      hits.push({ from, to: from + match[0].length })
    }
    return false
  })
  return hits
}

const SearchExtension = Extension.create({
  name: 'noteSearch',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: searchKey,
        state: {
          init: (): NoteSearch => ({ query: '', index: 0, hits: [], decorations: DecorationSet.empty }),
          apply(tr, old) {
            const request = tr.getMeta(searchKey) as { query?: string; index?: number } | undefined
            const query = request?.query ?? old.query
            if (!tr.docChanged && !request) return old
            const hits = tr.docChanged || query !== old.query ? matchingText(tr.doc, query) : old.hits
            const index = Math.max(0, Math.min(request?.index ?? old.index, hits.length - 1))
            const decorations = hits.length ? DecorationSet.create(tr.doc, hits.map(({ from, to }, hit) =>
              Decoration.inline(from, to, { class: hit === index ? 'search-hit search-hit-current' : 'search-hit' }),
            )) : DecorationSet.empty
            return { query, index, hits, decorations }
          },
        },
        props: {
          decorations(state) {
            return searchKey.getState(state)?.decorations
          },
        },
      }),
    ]
  },
})
const SemanticTextStyle = TextStyle.extend({
  parseHTML() {
    return [
      {
        tag: 'span',
        consuming: false,
        getAttrs: (element) => {
          const el = element as HTMLElement
          const hasInk = !!normalizeInkToken(el.getAttribute('data-ink') || el.style.color)
          const hasSize = !!el.style.fontSize
          if (!hasInk && !hasSize) return false
          return {}
        },
      },
    ]
  },
})

const SemanticColor = Color.extend({
  addGlobalAttributes() {
    return [
      {
        types: this.options.types,
        attributes: {
          color: {
            default: null,
            parseHTML: (element) => {
              const token = normalizeInkToken(
                element.getAttribute('data-ink') || element.style.color,
              )
              return token || null
            },
            renderHTML: (attributes) => {
              const token = normalizeInkToken(attributes.color as string | null | undefined)
              if (!token) return {}
              return { 'data-ink': token }
            },
          },
        },
      },
    ]
  },
})

const SemanticHighlight = Highlight.extend({
  addAttributes() {
    return {
      color: {
        default: 'yellow',
        parseHTML: (element) => {
          const explicit =
            element.getAttribute('data-hl') ||
            element.getAttribute('data-color') ||
            element.style.backgroundColor
          if (!explicit) return 'yellow'
          return normalizeHighlightToken(explicit) || 'yellow'
        },
        renderHTML: (attributes) => {
          const token =
            normalizeHighlightToken(attributes.color as string | null | undefined) || 'yellow'
          return { 'data-hl': token }
        },
      },
    }
  },
  parseHTML() {
    return [
      {
        tag: 'mark',
        getAttrs: (element) => {
          const el = element as HTMLElement
          const explicit =
            el.getAttribute('data-hl') ||
            el.getAttribute('data-color') ||
            el.style.backgroundColor
          if (explicit && !normalizeHighlightToken(explicit)) return false
          return {}
        },
      },
    ]
  },
})

type InactiveSelection = { focused: boolean; decorations: DecorationSet }
export const inactiveSelKey = new PluginKey<InactiveSelection>('inactive-selection')

const InactiveSelectionExtension = Extension.create({
  name: 'inactiveSelection',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: inactiveSelKey,
        state: {
          init: (): InactiveSelection => ({ focused: true, decorations: DecorationSet.empty }),
          apply(tr, prev) {
            const meta = tr.getMeta(inactiveSelKey) as boolean | undefined
            const focused = meta !== undefined ? meta : prev.focused
            if (!focused && !tr.selection.empty && !(tr.selection instanceof NodeSelection)) {
              return {
                focused,
                decorations: DecorationSet.create(tr.doc, [
                  Decoration.inline(tr.selection.from, tr.selection.to, {
                    class: 'editor-inactive-selection',
                  }),
                ]),
              }
            }
            return { focused, decorations: DecorationSet.empty }
          },
        },
        props: {
          decorations(state) {
            return inactiveSelKey.getState(state)?.decorations
          },
          handleDOMEvents: {
            focus(view) {
              if (!view.isDestroyed && !inactiveSelKey.getState(view.state)?.focused) {
                view.dispatch(view.state.tr.setMeta(inactiveSelKey, true))
              }
              return false
            },
            blur(view) {
              if (!view.isDestroyed && view.dom.isConnected && inactiveSelKey.getState(view.state)?.focused) {
                view.dispatch(view.state.tr.setMeta(inactiveSelKey, false))
              }
              return false
            },
          },
        },
        view(editorView) {
          queueMicrotask(() => {
            if (!editorView.isDestroyed && editorView.dom.isConnected) {
              const hasFocus = editorView.hasFocus()
              if (inactiveSelKey.getState(editorView.state)?.focused !== hasFocus) {
                editorView.dispatch(editorView.state.tr.setMeta(inactiveSelKey, hasFocus))
              }
            }
          })
          return {}
        },
      }),
    ]
  },
})

const CJK_BOLD_INPUT_RE =
  /(?<=^|[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2014\u2018-\u201D\u2026\u3000-\u303F\uFE10-\uFE6B\uFF01-\uFF65])(\*\*(?!\s+\*\*)((?:[^*]+))\*\*(?!\s+\*\*))$/u
const CJK_STRIKE_INPUT_RE =
  /(?<=^|[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2014\u2018-\u201D\u2026\u3000-\u303F\uFE10-\uFE6B\uFF01-\uFF65])(~~(?!\s+~~)((?:[^~]+))~~(?!\s+~~))$/u

const CJKInlineInputRules = Extension.create({
  name: 'cjkInlineInputRules',
  addInputRules() {
    const rules: InputRule[] = []
    if (this.editor.schema.marks.bold) {
      rules.push(markInputRule({ find: CJK_BOLD_INPUT_RE, type: this.editor.schema.marks.bold }))
    }
    if (this.editor.schema.marks.strike) {
      rules.push(markInputRule({ find: CJK_STRIKE_INPUT_RE, type: this.editor.schema.marks.strike }))
    }
    return rules
  },
})

// prosemirror-tables truncates ranges ending at offset 0 across a cell boundary.
// Native handles pass through that position repeatedly. Keep text-only gestures
// intact, while still running the table repair plugin for all document edits.
const NoteTable = Table.extend({
  addProseMirrorPlugins() {
    return (this.parent?.() ?? []).map((plugin) => {
      const append = plugin.spec.appendTransaction
      if (plugin.spec.key !== tableEditingKey || !append) return plugin
      return new Plugin({
        ...plugin.spec,
        appendTransaction(transactions, before, after) {
          const sel = after.selection
          if (sel instanceof TextSelection && !sel.empty && !sel.$from.sameParent(sel.$to) &&
              transactions.every((tr) => !tr.docChanged) && matchMedia('(pointer: coarse)').matches) return null
          return append.call(this, transactions, before, after)
        },
      })
    })
  },
})

export const editorExtensions = [
  StarterKit.configure({ heading: { levels: [1, 2, 3, 4, 5, 6] }, link: { openOnClick: false } }),
  SemanticTextStyle,
  SemanticColor,
  FontSize,
  TextAlign.configure({ types: ['heading', 'paragraph'] }),
  SemanticHighlight.configure({ multicolor: true }),
  TaskList,
  TaskItem.configure({ nested: true }),
  NoteTable.configure({ resizable: false, renderWrapper: true }),
  TableKit.configure({ table: false }),
  LocalImage,
  FileAttachment,
  Placeholder.configure({ placeholder: () => i18n.t('editor.bodyPlaceholder') }),
  SearchExtension,
  InactiveSelectionExtension,
  CJKInlineInputRules,
]
