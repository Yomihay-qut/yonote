import type { JSONContent } from '@tiptap/core'
import { MarkdownManager } from '@tiptap/markdown'
import { Fragment, Node as ProseMirrorNode, Slice, type Schema } from '@tiptap/pm/model'
import { editorExtensions } from './editor-extensions'

let cachedManager: MarkdownManager | null = null

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
// Single-BMP-code-unit East Asian fullwidth/typographic punctuation (excludes U+FF0A fullwidth asterisk).
// Replacing 1-for-1 with 'a' in Marked's emStrongMask preserves exact string offsets while allowing
// patterns like `**5.信息：**内容` and `**（重点）**中文` to close/open cleanly under CommonMark rules.
const CJK_PUNCT_MASK_RE =
  /[\u2014\u2018\u2019\u201C\u201D\u2026\u3001-\u301F\uFE10-\uFE1F\uFE30-\uFE6B\uFF01-\uFF09\uFF0B-\uFF65]/g

export function getMarkdownManager(): MarkdownManager {
  if (!cachedManager) {
    cachedManager = new MarkdownManager({
      extensions: editorExtensions,
      markedOptions: {
        gfm: true,
        breaks: true,
      },
    })
    const markedInst = cachedManager.instance
    const origEmStrong = markedInst.Tokenizer.prototype.emStrong
    const origDel = markedInst.Tokenizer.prototype.del
    markedInst.use({
      hooks: {
        emStrongMask(src: string) {
          return src.replace(CJK_PUNCT_MASK_RE, 'a')
        },
      },
      tokenizer: {
        emStrong(src: string, maskedSrc: string, prevChar = '') {
          if (src[0] === '*' && prevChar && CJK_CHAR_RE.test(prevChar)) {
            return origEmStrong.call(this, src, maskedSrc, '') || false
          }
          return false
        },
        del(src: string, maskedSrc: string, prevChar = '') {
          if (prevChar && CJK_CHAR_RE.test(prevChar)) {
            return origDel.call(this, src, maskedSrc, '') || false
          }
          return false
        },
      },
    })
  }
  return cachedManager
}

const ATTACHMENT_HREF_RE = /^(?:attachments\/|attachment:)([^\s]+)$/
const BLANK_LINE_RE = /^[ \t\u00A0\u200B\u200C\u200D\uFEFF]*$/
const NBSP_PLACEHOLDER_LINE_RE = /^[ \t]*(?:&nbsp;|\u00A0)[ \t]*$/i

const BLOCK_MD_PATTERNS = [
  /^[ \t]{0,3}#{1,6}[ \t]+\S/m,
  /^[ \t]{0,3}[-*+][ \t]+\[[ xX]\](?:[ \t]+|$)/m,
  /^[ \t]{0,3}[-*+][ \t]+\S/m,
  /^[ \t]{0,3}\d+\.[ \t]+\S/m,
  /^[ \t]{0,3}>[ \t]*\S/m,
  /^[ \t]{0,3}(?:`{3,}|~{3,})/m,
  /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/m,
  /^[ \t]*\|?.+\|.+\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/m,
  /^[ \t]*<img\s[^>]+>[ \t]*$/im,
]

const INLINE_MD_PATTERNS = [
  /\*\*[^*\n]+?\*\*/,
  /__[^_\n]+?__/,
  /~~[^~\n]+?~~/,
  /`[^`\n]+?`/,
  /!?\[[^\]\n]+\]\((?:https?:\/\/|mailto:|attachments\/|attachment:|\/)[^)\s]+\)/,
  /(?:^|[\s(（【"'「])\*[^*\s\n][^*\n]*?\*(?=$|[\s.,!?;:)）】"'」，。！？；：])/,
]

export function looksLikeMarkdown(raw: string): boolean {
  const text = raw.replace(/\r\n?/g, '\n')
  if (!text.trim()) return false
  for (const re of BLOCK_MD_PATTERNS) {
    if (re.test(text)) return true
  }
  for (const re of INLINE_MD_PATTERNS) {
    if (re.test(text)) return true
  }
  return false
}

/**
 * Clean serialized Markdown outside fenced code blocks:
 * - normalize CRLF/CR to LF
 * - strip TipTap empty-paragraph &nbsp; placeholder lines
 * - collapse 3+ consecutive newlines down to a single blank line
 */
export function normalizeSerializedMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let consecutiveBlank = 0

  for (const line of lines) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
        consecutiveBlank = 0
        out.push(line)
        continue
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        inFence = false
        consecutiveBlank = 0
        out.push(line)
        continue
      }
    }

    if (inFence) {
      out.push(line)
      continue
    }

    if (BLANK_LINE_RE.test(line) || NBSP_PLACEHOLDER_LINE_RE.test(line)) {
      consecutiveBlank++
      if (consecutiveBlank <= 1 && out.length > 0) {
        out.push('')
      }
      continue
    }

    consecutiveBlank = 0
    out.push(line.replace(/[ \t]+$/, ''))
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  while (out.length > 0 && out[0] === '') out.shift()
  return out.join('\n')
}

export function serializeDocToMarkdown(doc: JSONContent): string {
  const raw = getMarkdownManager().serialize(doc)
  return normalizeSerializedMarkdown(raw)
}

/**
 * Prepare Markdown input before parsing with @tiptap/markdown so spurious blank lines
 * or &nbsp; spacers do not expand into empty spacer paragraphs.
 */
function prepareMarkdownForParse(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let blankRun = 0

  for (const line of lines) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
        blankRun = 0
        out.push(line)
        continue
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        inFence = false
        blankRun = 0
        out.push(line)
        continue
      }
    }

    if (inFence) {
      out.push(line)
      continue
    }

    if (BLANK_LINE_RE.test(line) || NBSP_PLACEHOLDER_LINE_RE.test(line)) {
      blankRun++
      if (blankRun <= 1 && out.length > 0) {
        out.push('')
      }
      continue
    }

    blankRun = 0
    out.push(line)
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

function isEmptyParagraphJSON(node: JSONContent): boolean {
  if (node.type !== 'paragraph') return false
  const children = node.content
  if (!children || children.length === 0) return true
  return children.every(
    (c) =>
      c.type === 'hardBreak' ||
      (c.type === 'text' && (!c.text || BLANK_LINE_RE.test(c.text) || NBSP_PLACEHOLDER_LINE_RE.test(c.text))),
  )
}

function extractAttachmentFromParagraph(
  node: JSONContent,
  attachmentSizes?: Map<string, number>,
): JSONContent | null {
  if (node.type !== 'paragraph' || !node.content || node.content.length !== 1) return null
  const child = node.content[0]
  if (child.type !== 'text' || !child.marks) return null
  const linkMark = child.marks.find((m) => m.type === 'link')
  const href = String(linkMark?.attrs?.href || '').trim()
  const match = ATTACHMENT_HREF_RE.exec(href)
  if (!match) return null
  const attachmentId = match[1]
  return {
    type: 'attachment',
    attrs: {
      attachmentId,
      name: child.text || '',
      size: attachmentSizes?.get(attachmentId) ?? 0,
    },
  }
}

function hoistBlockImagesFromParagraph(node: JSONContent): JSONContent[] {
  if (node.type !== 'paragraph' || !node.content || !node.content.some((c) => c.type === 'image')) {
    return [node]
  }
  const result: JSONContent[] = []
  let inlineBuf: JSONContent[] = []
  const flushInline = () => {
    if (inlineBuf.length === 0) return
    const p: JSONContent = { type: 'paragraph', content: inlineBuf }
    if (!isEmptyParagraphJSON(p)) result.push(p)
    inlineBuf = []
  }
  for (const child of node.content) {
    if (child.type === 'image') {
      flushInline()
      result.push(child)
    } else {
      inlineBuf.push(child)
    }
  }
  flushInline()
  return result
}

function sanitizeParsedBlocks(nodes: JSONContent[], attachmentSizes?: Map<string, number>, allowEmptyFallback = false): JSONContent[] {
  const out: JSONContent[] = []
  for (const node of nodes) {
    if (!node || !node.type) continue
    if (node.type === 'paragraph') {
      const att = extractAttachmentFromParagraph(node, attachmentSizes)
      if (att) {
        out.push(att)
        continue
      }
      if (isEmptyParagraphJSON(node)) continue
      out.push(...hoistBlockImagesFromParagraph(node))
      continue
    }
    if (node.type === 'blockquote' && node.content) {
      const inner = sanitizeParsedBlocks(node.content, attachmentSizes)
      if (inner.length > 0) out.push({ ...node, content: inner })
      continue
    }
    if ((node.type === 'bulletList' || node.type === 'orderedList' || node.type === 'taskList') && node.content) {
      const items: JSONContent[] = []
      for (const item of node.content) {
        if (!item.content) continue
        const inner = sanitizeParsedBlocks(item.content, attachmentSizes)
        if (inner.length > 0) items.push({ ...item, content: inner })
      }
      if (items.length > 0) out.push({ ...node, content: items })
      continue
    }
    if (node.type === 'table' && node.content) {
      const rows: JSONContent[] = []
      for (const row of node.content) {
        if (!row.content || row.content.length === 0) continue
        const cells = row.content.map((cell) => {
          const inner = cell.content ? sanitizeParsedBlocks(cell.content, attachmentSizes, true) : []
          return {
            ...cell,
            content: inner.length > 0 ? inner : [{ type: 'paragraph' }],
          }
        })
        rows.push({ ...row, content: cells })
      }
      if (rows.length > 0) out.push({ ...node, content: rows })
      continue
    }
    out.push(node)
  }
  if (out.length === 0 && allowEmptyFallback) {
    return [{ type: 'paragraph' }]
  }
  return out
}

export function collectAttachmentSizes(doc: JSONContent | undefined): Map<string, number> {
  const sizes = new Map<string, number>()
  const walk = (node: JSONContent | undefined) => {
    if (!node) return
    if (node.type === 'attachment' && node.attrs?.attachmentId) {
      const size = Number(node.attrs.size) || 0
      if (size > 0) sizes.set(String(node.attrs.attachmentId), size)
    }
    if (node.content) {
      for (const child of node.content) walk(child)
    }
  }
  walk(doc)
  return sizes
}

export function parseMarkdownToDocJSON(markdown: string, attachmentSizes?: Map<string, number>): JSONContent {
  const prepared = prepareMarkdownForParse(markdown)
  if (!prepared.trim()) {
    return { type: 'doc', content: [{ type: 'paragraph' }] }
  }
  const parsed = getMarkdownManager().parse(prepared)
  const blocks = Array.isArray(parsed?.content) ? sanitizeParsedBlocks(parsed.content, attachmentSizes) : []
  if (blocks.length === 0) {
    return { type: 'doc', content: [{ type: 'paragraph' }] }
  }
  return { type: 'doc', content: blocks }
}

export function parseMarkdownToSlice(schema: Schema, markdown: string): Slice {
  const json = parseMarkdownToDocJSON(markdown)
  let doc: ProseMirrorNode
  try {
    doc = ProseMirrorNode.fromJSON(schema, json)
  } catch {
    return Slice.empty
  }
  if (doc.childCount === 0) return Slice.empty
  if (doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph') {
    if (!doc.firstChild.content.size) return Slice.empty
    return new Slice(doc.content, 1, 1)
  }
  const openStart = doc.firstChild?.type.name === 'paragraph' ? 1 : 0
  const openEnd = doc.lastChild?.type.name === 'paragraph' ? 1 : 0
  return new Slice(doc.content, openStart, openEnd)
}

function wrapTopLevelSliceBlocks(fragment: Fragment): JSONContent[] {
  const blocks: JSONContent[] = []
  let pendingListItems: JSONContent[] = []
  let pendingTaskItems: JSONContent[] = []
  let pendingTableRows: JSONContent[] = []

  const flushPending = () => {
    if (pendingListItems.length > 0) {
      blocks.push({ type: 'bulletList', content: pendingListItems })
      pendingListItems = []
    }
    if (pendingTaskItems.length > 0) {
      blocks.push({ type: 'taskList', content: pendingTaskItems })
      pendingTaskItems = []
    }
    if (pendingTableRows.length > 0) {
      blocks.push({ type: 'table', content: pendingTableRows })
      pendingTableRows = []
    }
  }

  fragment.forEach((child) => {
    const json = child.toJSON() as JSONContent
    if (child.type.name === 'listItem') {
      if (pendingTaskItems.length || pendingTableRows.length) flushPending()
      pendingListItems.push(json)
    } else if (child.type.name === 'taskItem') {
      if (pendingListItems.length || pendingTableRows.length) flushPending()
      pendingTaskItems.push(json)
    } else if (child.type.name === 'tableRow') {
      if (pendingListItems.length || pendingTaskItems.length) flushPending()
      pendingTableRows.push(json)
    } else if (child.isInline) {
      flushPending()
      const last = blocks[blocks.length - 1]
      if (last && last.type === 'paragraph') {
        last.content = [...(last.content || []), json]
      } else {
        blocks.push({ type: 'paragraph', content: [json] })
      }
    } else {
      flushPending()
      blocks.push(json)
    }
  })
  flushPending()
  return blocks
}

/**
 * Serialize a ProseMirror clipboard selection Slice to clean Typora-style Markdown.
 * - Inline partial selections inside a heading, paragraph, code block, or single list item
 *   copy their inline Markdown (or raw code text) without injecting spurious block prefixes or blank lines.
 * - Multi-block or whole-block selections copy clean GFM Markdown.
 */
export function serializeSliceToMarkdown(slice: Slice): string {
  if (!slice.size && slice.content.childCount === 0) return ''

  // Inline partial selection inside a single textblock (e.g. a few words inside a heading/codeBlock/paragraph)
  if (slice.content.childCount === 1) {
    const only = slice.content.firstChild!
    if (only.type.name === 'codeBlock' && slice.openStart >= 1 && slice.openEnd >= 1) {
      return only.textContent
    }
    if (only.type.name === 'heading' && slice.openStart >= 1 && slice.openEnd >= 1) {
      const json = only.toJSON() as JSONContent
      return serializeDocToMarkdown({ type: 'doc', content: [{ type: 'paragraph', content: json.content }] })
    }
    if (
      (only.type.name === 'bulletList' || only.type.name === 'orderedList' || only.type.name === 'taskList') &&
      only.childCount === 1 &&
      slice.openStart >= 2 &&
      slice.openEnd >= 2
    ) {
      const item = only.firstChild!
      if (item.childCount === 1 && item.firstChild?.type.name === 'paragraph') {
        return serializeDocToMarkdown({ type: 'doc', content: [item.firstChild.toJSON() as JSONContent] })
      }
    }
    if ((only.type.name === 'listItem' || only.type.name === 'taskItem') && slice.openStart >= 2 && slice.openEnd >= 2) {
      if (only.childCount === 1 && only.firstChild?.type.name === 'paragraph') {
        return serializeDocToMarkdown({ type: 'doc', content: [only.firstChild.toJSON() as JSONContent] })
      }
    }
    if (only.type.name === 'table' && slice.openStart >= 3 && slice.openEnd >= 3) {
      const row = only.firstChild
      const cell = row?.childCount === 1 ? row.firstChild : null
      if (row && only.childCount === 1 && cell && cell.childCount === 1 && cell.firstChild?.type.name === 'paragraph') {
        return serializeDocToMarkdown({ type: 'doc', content: [cell.firstChild.toJSON() as JSONContent] })
      }
    }
  }

  const blocks = wrapTopLevelSliceBlocks(slice.content)
  if (blocks.length === 0) return ''
  return serializeDocToMarkdown({ type: 'doc', content: blocks })
}

const LOSSY_MARK_TYPES = new Set(['textStyle', 'highlight', 'underline'])

/**
 * Returns true if the document contains rich-text styling that standard Markdown cannot represent losslessly
 * (custom ink color, font size, multicolor highlight, underline, or text alignment).
 * Local images and file attachments round-trip losslessly and are NOT considered lossy.
 */
export function hasLossyRichFormatting(doc: JSONContent | undefined): boolean {
  let found = false
  const walk = (node: JSONContent | undefined) => {
    if (!node || found) return
    if (node.attrs?.textAlign && node.attrs.textAlign !== 'left') {
      found = true
      return
    }
    if (node.marks) {
      for (const m of node.marks) {
        if (LOSSY_MARK_TYPES.has(m.type)) {
          found = true
          return
        }
      }
    }
    if (node.content) {
      for (const child of node.content) walk(child)
    }
  }
  walk(doc)
  return found
}
