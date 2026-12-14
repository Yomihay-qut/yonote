// @vitest-environment happy-dom
import { Editor, getSchema } from '@tiptap/core'
import { MarkdownManager } from '@tiptap/markdown'
import { afterEach, describe, expect, it } from 'vitest'
import { editorExtensions } from './editor-extensions'
import {
  collectAttachmentSizes,
  hasLossyRichFormatting,
  looksLikeMarkdown,
  parseMarkdownToDocJSON,
  parseMarkdownToSlice,
  serializeDocToMarkdown,
  serializeSliceToMarkdown,
} from './markdown'
import { isPlainWrapperHTML, noteClipboard } from './paste'

const schema = getSchema(editorExtensions)
const activeEditors: Editor[] = []

afterEach(() => {
  while (activeEditors.length) activeEditors.pop()?.destroy()
})

it('exports legacy note formatting and preserves app attachment paths', () => {
  const markdown = new MarkdownManager({ extensions: editorExtensions })
  const result = markdown.serialize({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '出发计划' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '路线', marks: [{ type: 'bold' }] }] },
      {
        type: 'taskList',
        content: [{
          type: 'taskItem',
          attrs: { checked: true },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: '带上相机' }] }],
        }],
      },
      { type: 'image', attrs: { attachmentId: 'image-1', alt: '地图' } },
      { type: 'attachment', attrs: { attachmentId: 'file-1', name: '路线.pdf' } },
    ],
  })
  expect(result).toContain('## 出发计划')
  expect(result).toContain('**路线**')
  expect(result).toContain('- [x] 带上相机')
  expect(result).toContain('![地图](attachments/image-1)')
  expect(result).toContain('[路线.pdf](attachments/file-1)')
})

describe('Typora-style Markdown clipboard, tables, and source round-trip', () => {
  it('detects Markdown syntax without false positives on plain text', () => {
    expect(looksLikeMarkdown('## 二级标题\n正文')).toBe(true)
    expect(looksLikeMarkdown('- **12.2**｜嗜睡5分')).toBe(true)
    expect(looksLikeMarkdown('| 药物 | 剂量 |\n| --- | --- |\n| 丙戊酸钠 | 500mg |')).toBe(true)
    expect(looksLikeMarkdown('普通一句中文，包含 2026-12-03 和 foo_bar_baz 变量名')).toBe(false)
  })

  it('parses GFM tables and strips excess blank lines without spacer paragraphs', () => {
    const raw = [
      '#### 四级标题',
      '',
      '',
      '&nbsp;',
      '',
      '| 药物 | 剂量 | 备注 |',
      '| --- | --- | --- |',
      '| **丙戊酸钠** | `500mg` | 晚服 |',
      '| 阿立哌唑 | 2.5mg |  |',
      '',
      '',
      '- 第一项',
      '- 第二项',
    ].join('\n')

    const doc = parseMarkdownToDocJSON(raw)
    const types = (doc.content || []).map((n) => n.type)
    expect(types).toEqual(['heading', 'table', 'bulletList'])
    expect(doc.content?.[0].attrs?.level).toBe(4)

    const back = serializeDocToMarkdown(doc)
    expect(back).not.toContain('&nbsp;')
    expect(back).not.toMatch(/\n{3,}/)
    expect(back).toContain('#### 四级标题')
    expect(back).toMatch(/\|\s*\*\*丙戊酸钠\*\*\s*\|\s*`500mg`\s*\|\s*晚服\s*\|/)
    expect(back).toContain('- 第一项\n- 第二项')
  })

  it('round-trips local images and file attachments losslessly in source mode', () => {
    const originalDoc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '复诊资料' }] },
        { type: 'image', attrs: { attachmentId: 'img-42', alt: '化验单' } },
        { type: 'attachment', attrs: { attachmentId: 'att-99', name: '报告.pdf', size: 24576 } },
      ],
    }
    expect(hasLossyRichFormatting(originalDoc)).toBe(false)
    const sizes = collectAttachmentSizes(originalDoc)
    const md = serializeDocToMarkdown(originalDoc)
    const restored = parseMarkdownToDocJSON(md, sizes)
    expect(restored.content?.[1]).toMatchObject({ type: 'image', attrs: { attachmentId: 'img-42', alt: '化验单' } })
    expect(restored.content?.[2]).toMatchObject({ type: 'attachment', attrs: { attachmentId: 'att-99', name: '报告.pdf', size: 24576 } })

    expect(
      hasLossyRichFormatting({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '高亮', marks: [{ type: 'highlight', attrs: { color: 'yellow' } }] }] }],
      }),
    ).toBe(true)
  })

  it('preserves individually resized copies of the same image in Markdown', () => {
    const doc = {
      type: 'doc',
      content: [240, 360].map((width) => ({
        type: 'image',
        attrs: { attachmentId: 'img-42', alt: '报告 "A" & "B"', width },
      })),
    }
    const markdown = serializeDocToMarkdown(doc)
    expect(looksLikeMarkdown(markdown)).toBe(true)
    expect(parseMarkdownToDocJSON(markdown).content).toMatchObject(doc.content)
    expect(parseMarkdownToSlice(schema, markdown).content.child(1).attrs.width).toBe(360)
  })

  it('copies selection as clean Markdown via clipboardTextSerializer and pastes Markdown as rich nodes', () => {
    const editor = new Editor({
      extensions: [...editorExtensions, noteClipboard(() => null)],
      content: parseMarkdownToDocJSON('## 病历记录\n\n- **12.1**｜状态平稳\n- **12.2**｜略有疲惫'),
    })
    activeEditors.push(editor)

    // Full document copy produces clean Markdown (not stripped plain text, no double blank lines between list items)
    editor.commands.selectAll()
    const fullSlice = editor.state.selection.content()
    const copiedAll = serializeSliceToMarkdown(fullSlice)
    expect(copiedAll).toBe('## 病历记录\n\n- **12.1**｜状态平稳\n- **12.2**｜略有疲惫')

    // Partial selection inside heading copies inline text without forcing "## " prefix
    editor.commands.setTextSelection({ from: 1, to: 3 })
    const partialHeading = serializeSliceToMarkdown(editor.state.selection.content())
    expect(partialHeading).toBe('病历')

    // Pasting Markdown via clipboardTextParser renders rich nodes instead of literal "#" / "**" text
    const pasteSlice = parseMarkdownToSlice(schema, '### 新增小节\n\n- [x] **已完成**\n\n| 列A | 列B |\n| --- | --- |\n| 1 | 2 |')
    expect(pasteSlice.content.child(0).type.name).toBe('heading')
    expect(pasteSlice.content.child(1).type.name).toBe('taskList')
    expect(pasteSlice.content.child(2).type.name).toBe('table')

    // Plain wrapper HTML detection catches copy-from-web-code/AI wrappers while preserving real rich HTML
    expect(isPlainWrapperHTML('<div><p>## 标题</p><p>- 列表</p></div>')).toBe(true)
    expect(isPlainWrapperHTML('<h2>标题</h2><ul><li>列表</li></ul>')).toBe(false)
  })

  it('preserves single-newline soft breaks cleanly without extra blank lines on round-trip', () => {
    const src = '第一行**重点**\n第二行\n\n第三段'
    const doc = parseMarkdownToDocJSON(src)
    expect(doc.content).toHaveLength(2)
    expect(doc.content?.[0].content?.some((n) => n.type === 'hardBreak')).toBe(true)

    const back = serializeDocToMarkdown(doc)
    expect(back).toBe(src)
  })

  it('parses CJK bold and strikethrough adjacent to punctuation or CJK characters without false positives', () => {
    const cases = [
      '**5.xxxx：**xxxx',
      '**1.信息：**孙硕 **2.年龄：**21岁',
      '中文**（重点）**说明',
      '中文**“重点”**说明',
      '中文~~（删除）~~说明',
    ]
    for (const src of cases) {
      const doc = parseMarkdownToDocJSON(src)
      const nodes = doc.content?.[0].content || []
      const hasMark = nodes.some((n) => n.marks?.some((m) => m.type === 'bold' || m.type === 'strike'))
      expect(hasMark, src).toBe(true)
      expect(serializeDocToMarkdown(doc)).toBe(src)
    }

    // Inline code, escaped asterisks, math expressions, and snake_case words must remain untouched.
    const untouched = [
      '`code **5.xxxx：**xxxx`',
      '\\*\\*5.xxxx：\\*\\*xxxx',
      '2 * 3 * 4',
      '中文_not_italic_中文',
    ]
    for (const src of untouched) {
      const doc = parseMarkdownToDocJSON(src)
      const nodes = doc.content?.[0].content || []
      expect(nodes.some((n) => n.marks?.some((m) => m.type === 'bold' || m.type === 'italic'))).toBe(false)
    }
  })
})
