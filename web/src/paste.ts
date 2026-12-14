import { Extension } from '@tiptap/core'
import { Plugin } from '@tiptap/pm/state'
import { DOMParser as ProseMirrorDOMParser, Fragment, Slice, type Mark, type ParseOptions, type Node as ProseMirrorNode, type Schema } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { looksLikeMarkdown, parseMarkdownToSlice, serializeSliceToMarkdown } from './markdown'

export const LARGE_PASTE_CHARS = 2000
export const LARGE_PASTE_BLOCKS = 30
export const MAX_RICH_HTML_BYTES = 200_000

const BLANK_RE = /^[ \t\r\n\u00A0\u200B\u200C\u200D\uFEFF]*$/
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'PRE',
  'UL',
  'OL',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'MAIN',
  'NAV',
  'TABLE',
  'TR',
  'TD',
  'TH',
])
const PRUNABLE_EMPTY_BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE'])
const VOID_MEDIA_SELECTOR = 'img,hr,input,svg,video,audio,[data-attachment]'
const SEMANTIC_HTML_RE = /<(?:h[1-6]|ul|ol|li|table|thead|tbody|tr|th|td|blockquote|strong|b|em|i|u|s|del|mark|a|img|hr)\b/i

export function isPlainWrapperHTML(html: string): boolean {
  const stripped = preStripPastedHTML(html)
  return !SEMANTIC_HTML_RE.test(stripped)
}

export function isBlankText(s: string): boolean {
  return BLANK_RE.test(s)
}

export function plainTextToSlice(schema: Schema, rawText: string, marks?: readonly Mark[]): Slice {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  if (!normalized) return Slice.empty

  // Preserve intentional inline spaces when pasting a single whitespace-only non-newline snippet.
  if (!normalized.includes('\n') && isBlankText(normalized)) {
    const p = schema.node('paragraph', null, [schema.text(normalized, marks)])
    return new Slice(Fragment.from(p), 1, 1)
  }

  const lines = normalized.split('\n').filter((line) => !isBlankText(line))
  if (lines.length === 0) return Slice.empty

  const nodes = lines.map((line) => schema.node('paragraph', null, [schema.text(line, marks)]))
  return new Slice(Fragment.from(nodes), 1, 1)
}

export function preStripPastedHTML(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|head|title)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(?:meta|link)\b[^>]*\/?>/gi, '')
    .replace(/\bsrc\s*=\s*(["'])data:image\/[^"']*\1/gi, 'src=""')
}

function isElement(node: Node | null | undefined): node is HTMLElement {
  return !!node && node.nodeType === 1
}

function isText(node: Node | null | undefined): node is Text {
  return !!node && node.nodeType === 3
}

function isBlankNode(node: Node): boolean {
  if (isText(node)) return isBlankText(node.nodeValue || '')
  return isElement(node) && node.nodeName === 'BR'
}

function isBlockElement(node: Node | null | undefined): boolean {
  return isElement(node) && BLOCK_TAGS.has(node.nodeName.toUpperCase())
}

function findNonBlankSibling(node: Node, forward: boolean): Node | null {
  let cur = forward ? node.nextSibling : node.previousSibling
  while (cur && isText(cur) && isBlankText(cur.nodeValue || '')) {
    cur = forward ? cur.nextSibling : cur.previousSibling
  }
  return cur
}

function trimEdgeBreaks(el: HTMLElement): void {
  while (el.lastChild && isBlankNode(el.lastChild)) {
    el.removeChild(el.lastChild)
  }
  while (el.firstChild && isBlankNode(el.firstChild)) {
    el.removeChild(el.firstChild)
  }
}

export function cleanPastedHTMLDOM(root: HTMLElement): void {
  // 1. Remove trailing/leading <br> inside blocks (even when followed by whitespace text nodes).
  const allBlocks = Array.from(root.querySelectorAll<HTMLElement>('p,div,li,blockquote,h1,h2,h3,h4,h5,h6'))
  for (let i = allBlocks.length - 1; i >= 0; i--) {
    trimEdgeBreaks(allBlocks[i])
  }

  // 2. Remove standalone <br> nodes directly adjacent to block siblings or at root boundaries.
  const allBreaks = Array.from(root.querySelectorAll<HTMLElement>('br'))
  for (const br of allBreaks) {
    const prev = findNonBlankSibling(br, false)
    const next = findNonBlankSibling(br, true)
    if (isBlockElement(prev) || isBlockElement(next)) {
      br.remove()
    }
  }

  // 3. Remove empty placeholder blocks from innermost to outermost (e.g. <p><br></p>, <div>&nbsp;</div>).
  for (let i = allBlocks.length - 1; i >= 0; i--) {
    const el = allBlocks[i]
    if (!el.parentNode) continue
    const tag = el.nodeName.toUpperCase()
    if (!PRUNABLE_EMPTY_BLOCK_TAGS.has(tag)) continue
    trimEdgeBreaks(el)
    if (isBlankText(el.textContent || '') && !el.querySelector(VOID_MEDIA_SELECTOR)) {
      el.remove()
    }
  }

  // 4. Clean root-level trailing/leading blank nodes and stray <br>.
  trimEdgeBreaks(root)
}

function splitTextblock(node: ProseMirrorNode, schema: Schema): ProseMirrorNode[] {
  const inlineGroups: ProseMirrorNode[][] = [[]]
  let consecutiveBreaks = 0

  const pushBreakGroup = () => {
    if (inlineGroups[inlineGroups.length - 1].length > 0) {
      inlineGroups.push([])
    }
  }

  node.content.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      consecutiveBreaks++
      if (consecutiveBreaks >= 2) {
        // Two or more consecutive <br> act as a paragraph split without creating an empty spacer paragraph.
        pushBreakGroup()
      } else {
        inlineGroups[inlineGroups.length - 1].push(child)
      }
      return
    }

    if (child.isText) {
      const txt = child.text || ''
      if (isBlankText(txt) && consecutiveBreaks > 0) {
        // Ignore whitespace sandwiched between consecutive <br> tags.
        return
      }
      consecutiveBreaks = 0
      if (!txt.includes('\n') && !txt.includes('\r')) {
        inlineGroups[inlineGroups.length - 1].push(child)
        return
      }
      const parts = txt.replace(/\r\n?/g, '\n').split('\n')
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) pushBreakGroup()
        if (parts[i]) {
          inlineGroups[inlineGroups.length - 1].push(schema.text(parts[i], child.marks))
        }
      }
      return
    }

    consecutiveBreaks = 0
    inlineGroups[inlineGroups.length - 1].push(child)
  })

  const out: ProseMirrorNode[] = []
  for (const group of inlineGroups) {
    // Strip leading/trailing hardBreaks and trailing blank text from each resulting paragraph.
    let start = 0
    let end = group.length
    while (start < end && (group[start].type.name === 'hardBreak' || (group[start].isText && isBlankText(group[start].text || '')))) {
      start++
    }
    while (end > start && (group[end - 1].type.name === 'hardBreak' || (group[end - 1].isText && isBlankText(group[end - 1].text || '')))) {
      end--
    }
    if (start >= end) continue

    const trimmed = group.slice(start, end)
    out.push(node.type.create(node.attrs, Fragment.from(trimmed), node.marks))
  }
  return out
}

function cleanBlockFragment(fragment: Fragment, schema: Schema): ProseMirrorNode[] {
  const out: ProseMirrorNode[] = []
  // parseSlice can return bare inline siblings for HTML such as "甲<br><br>乙".
  let inline: ProseMirrorNode[] = []
  function flushInline() {
    if (!inline.length) return
    if (inline.some((node) => node.type.name === 'hardBreak')) {
      out.push(...splitTextblock(schema.nodes.paragraph.create(null, inline), schema))
    } else {
      for (const node of inline) out.push(node)
    }
    inline = []
  }
  fragment.forEach((child) => {
    if (child.isInline) {
      inline.push(child)
      return
    }
    flushInline()
    const name = child.type.name
    if (name === 'paragraph' || name === 'heading') {
      out.push(...splitTextblock(child, schema))
      return
    }
    if (name === 'blockquote') {
      const inner = cleanBlockFragment(child.content, schema)
      if (inner.length > 0) {
        out.push(child.type.create(child.attrs, Fragment.from(inner), child.marks))
      }
      return
    }
    if (name === 'bulletList' || name === 'orderedList' || name === 'taskList') {
      const items: ProseMirrorNode[] = []
      child.content.forEach((item) => {
        const inner = cleanBlockFragment(item.content, schema)
        if (inner.length > 0) {
          items.push(item.type.create(item.attrs, Fragment.from(inner), item.marks))
        }
      })
      if (items.length > 0) {
        out.push(child.type.create(child.attrs, Fragment.from(items), child.marks))
      }
      return
    }
    if (name === 'listItem' || name === 'taskItem') {
      const inner = cleanBlockFragment(child.content, schema)
      if (inner.length > 0) {
        out.push(child.type.create(child.attrs, Fragment.from(inner), child.marks))
      }
      return
    }
    if (name === 'table') {
      const rows: ProseMirrorNode[] = []
      child.content.forEach((row) => {
        const cells: ProseMirrorNode[] = []
        row.content.forEach((cell) => {
          const inner = cleanBlockFragment(cell.content, schema)
          cells.push(
            cell.type.create(
              cell.attrs,
              Fragment.from(inner.length > 0 ? inner : [schema.node('paragraph')]),
              cell.marks,
            ),
          )
        })
        if (cells.length > 0) {
          rows.push(row.type.create(row.attrs, Fragment.from(cells), row.marks))
        }
      })
      if (rows.length > 0) {
        out.push(child.type.create(child.attrs, Fragment.from(rows), child.marks))
      }
      return
    }
    out.push(child)
  })
  flushInline()
  return out
}

function maxOpenDepth(fragment: Fragment, atStart: boolean): number {
  let depth = 0
  let cur: ProseMirrorNode | null = atStart ? fragment.firstChild : fragment.lastChild
  while (cur && !cur.isLeaf && !cur.isAtom) {
    depth++
    cur = atStart ? cur.firstChild : cur.lastChild
  }
  return depth
}

export function normalizePastedSlice(slice: Slice, schema: Schema): Slice {
  if (!slice.size && slice.content.childCount === 0) return Slice.empty
  const cleaned = cleanBlockFragment(slice.content, schema)
  if (cleaned.length === 0) return Slice.empty
  const fragment = Fragment.from(cleaned)
  const openStart = Math.min(slice.openStart, maxOpenDepth(fragment, true))
  const openEnd = Math.min(slice.openEnd, maxOpenDepth(fragment, false))
  return new Slice(fragment, openStart, openEnd)
}

export function measureSlice(slice: Slice): { chars: number; blocks: number } {
  let chars = 0
  let blocks = 0
  slice.content.descendants((node) => {
    if (node.isTextblock) {
      blocks++
      chars += node.textContent.length
      node.forEach((child) => {
        if (child.type.name === 'hardBreak') blocks++
      })
      return false
    }
    if (node.isText) {
      chars += node.text?.length || 0
    }
    return true
  })
  return { chars, blocks }
}

function scheduleRevealCursor(view: EditorView, scroller: HTMLElement | null): void {
  requestAnimationFrame(() => {
    if (view.isDestroyed) return
    if (!scroller) return
    try {
      const coords = view.coordsAtPos(view.state.selection.head)
      const bounds = scroller.getBoundingClientRect()
      if (coords.bottom > bounds.bottom - 24) {
        scroller.scrollTop += coords.bottom - bounds.bottom + 36
      } else if (coords.top < bounds.top + 12) {
        scroller.scrollTop += coords.top - bounds.top - 12
      }
    } catch {
      // Ignore transient coordinate errors while view layout settles.
    }
  })
}


// Clean the detached DOM that ProseMirror already parsed. Internal slices carry their own open depths.
class ExternalHTMLParser extends ProseMirrorDOMParser {
  override parseSlice(dom: Node, options?: ParseOptions) {
    if (!isElement(dom) || dom.closest('[data-pm-slice]') || dom.querySelector('[data-pm-slice]')) {
      return super.parseSlice(dom, options)
    }
    cleanPastedHTMLDOM(dom)
    return normalizePastedSlice(super.parseSlice(dom, options), this.schema)
  }
}

let allowMarkdownInTextPaste = false

function pasteMarkdownOrPlainText(view: EditorView, text: string, event?: ClipboardEvent, forcePlain = false): boolean {
  const prev = allowMarkdownInTextPaste
  const shiftPressed =
    forcePlain ||
    Boolean((view as unknown as { input?: { shiftKey?: boolean } }).input?.shiftKey) ||
    Boolean((event as (ClipboardEvent & { shiftKey?: boolean }) | undefined)?.shiftKey)
  allowMarkdownInTextPaste = !shiftPressed
  try {
    return view.pasteText(text, event)
  } finally {
    allowMarkdownInTextPaste = prev
  }
}

function clipboardPlugin(schema: Schema, getScroller: () => HTMLElement | null) {
  return new Plugin({
    props: {
      clipboardParser: new ExternalHTMLParser(schema, ProseMirrorDOMParser.fromSchema(schema).rules),
      clipboardTextSerializer(slice) {
        return serializeSliceToMarkdown(slice)
      },
      clipboardTextParser(text, context, plain, view) {
        const inCode = !!view.state.selection.$from.parent.type.spec.code
        if (inCode) {
          const normalized = text.replace(/\r\n?/g, '\n')
          return normalized ? new Slice(Fragment.from(schema.text(normalized)), 0, 0) : Slice.empty
        }
        const forcePlain = plain && !allowMarkdownInTextPaste
        if (!forcePlain && looksLikeMarkdown(text)) {
          const mdSlice = parseMarkdownToSlice(schema, text)
          if (mdSlice.content.size > 0) return mdSlice
        }
        return plainTextToSlice(schema, text, view.state.storedMarks || context.marks())
      },
      transformPastedHTML(html) {
        return html.includes('data-pm-slice') ? html : preStripPastedHTML(html)
      },
      handleDOMEvents: {
        beforeinput(view, event) {
          const ie = event as InputEvent
          if (ie.isComposing || view.composing) return false
          const type = ie.inputType
          if (type !== 'insertFromPaste' && type !== 'insertText') return false
          const data = ie.data
          if (!data || (type === 'insertText' && data.length < 6 && !data.includes('\n'))) return false
          if (view.state.selection.$from.parent.type.spec.code) return false
          if (!looksLikeMarkdown(data)) return false
          event.preventDefault()
          return pasteMarkdownOrPlainText(view, data)
        },
        paste(view, event) {
          const data = event.clipboardData
          const html = data?.getData('text/html')
          if (!html || html.includes('data-pm-slice')) return false
          const text = data?.getData('text/plain') || data?.getData('Text')
          if (!text) return false
          const shiftPressed =
            Boolean((view as unknown as { input?: { shiftKey?: boolean } }).input?.shiftKey) ||
            Boolean((event as ClipboardEvent & { shiftKey?: boolean }).shiftKey)
          const inCode = !!view.state.selection.$from.parent.type.spec.code
          const oversized = html.length > MAX_RICH_HTML_BYTES
          const wrappedMarkdown = !inCode && isPlainWrapperHTML(html) && looksLikeMarkdown(text)
          if (!oversized && !wrappedMarkdown) return false
          // Skip oversized DOMs or plain HTML wrappers around Markdown source so clipboardTextParser handles it cleanly.
          event.preventDefault()
          return pasteMarkdownOrPlainText(view, text, event, shiftPressed)
        },
      },
      handlePaste(view, event, slice) {
        const data = event.clipboardData
        const text = data?.getData('text/plain') || data?.getData('Text') || ''
        const html = data?.getData('text/html')
        if (html?.includes('data-pm-slice')) return false

        const inCode = view.state.selection.$from.parent.type.spec.code
        if (inCode && !text && html) return true
        if (!inCode && !view.state.selection.empty && /^https?:\/\/\S+$/i.test(text.trim())) return false
        if (!slice.content.size) {
          // HTML may consist entirely of placeholders despite having a useful plain-text alternative.
          if (text && (!isBlankText(text) || !/[\r\n]/.test(text))) return pasteMarkdownOrPlainText(view, text, event)
          return !!data
        }

        const { chars, blocks } = measureSlice(slice)
        const large = chars > LARGE_PASTE_CHARS || blocks > LARGE_PASTE_BLOCKS
        if (!large && !inCode) return false
        // A code paste stays literal. Large pastes skip whole-document paste rules and sync scrolling.
        const tr = view.state.tr.replaceSelection(slice).setMeta('paste', true).setMeta('preventAutolink', true)
        view.dispatch(large ? tr : tr.scrollIntoView())
        if (large) scheduleRevealCursor(view, getScroller())
        return true
      },
    },
  })
}

export function noteClipboard(getScroller: () => HTMLElement | null) {
  return Extension.create({
    name: 'noteClipboard',
    priority: 1100,
    addProseMirrorPlugins() {
      return [clipboardPlugin(this.editor.schema, getScroller)]
    },
  })
}
