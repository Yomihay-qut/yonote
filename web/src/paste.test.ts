// @vitest-environment happy-dom
import { Editor, getSchema } from '@tiptap/core'
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { afterEach, describe, expect, it } from 'vitest'
import { editorExtensions } from './editor-extensions'
import {
  cleanPastedHTMLDOM,
  isBlankText,
  LARGE_PASTE_BLOCKS,
  LARGE_PASTE_CHARS,
  measureSlice,
  normalizePastedSlice,
  noteClipboard,
  MAX_RICH_HTML_BYTES,
  plainTextToSlice,
  preStripPastedHTML,
} from './paste'
import { canonicalJSON, countChars } from './store'

const schema = getSchema(editorExtensions)

function sliceParagraphTexts(slice: Slice): string[] {
  const texts: string[] = []
  slice.content.forEach((node) => {
    texts.push(node.textContent)
  })
  return texts
}

describe('paste sanitization and performance', () => {
  it('collapses blank and pseudo-blank lines in plain text without extra paragraphs', () => {
    const raw = '第一行\r\n\r\n   \r\n\u00A0\u200B\n第二行\n\n\n第三行\r\n'
    const slice = plainTextToSlice(schema, raw)
    expect(sliceParagraphTexts(slice)).toEqual(['第一行', '第二行', '第三行'])
    expect(slice.openStart).toBe(1)
    expect(slice.openEnd).toBe(1)

    expect(plainTextToSlice(schema, '\n\n   \u00A0\n').size).toBe(0)
    expect(isBlankText(' \t\u00A0\u200B\uFEFF ')).toBe(true)
    expect(isBlankText('药')).toBe(false)
  })

  it('removes empty spacer paragraphs, trailing hardBreaks, and splits embedded newlines', () => {
    const bold = schema.marks.bold.create()
    const rawNodes: ProseMirrorNode[] = [
      schema.node('paragraph', null, [schema.text('1. 丙戊酸钠缓释片'), schema.node('hardBreak'), schema.text('\n')]),
      schema.node('paragraph', null, [schema.node('hardBreak')]),
      schema.node('paragraph', null, [schema.text('\u00A0\u200B')]),
      schema.node('paragraph', null, [
        schema.text('2. 阿立哌唑片\n\n3. 劳拉西泮片', [bold]),
      ]),
      schema.node('paragraph', null, [
        schema.text('上段'),
        schema.node('hardBreak'),
        schema.node('hardBreak'),
        schema.text('下段'),
      ]),
      schema.node('image', { attachmentId: 'att-1' }),
    ]
    const cleaned = normalizePastedSlice(new Slice(Fragment.from(rawNodes), 1, 1), schema)
    const texts: string[] = []
    let boldCount = 0
    let hasImage = false
    cleaned.content.forEach((n) => {
      texts.push(n.type.name === 'image' ? '[image]' : n.textContent)
      if (n.type.name === 'image') hasImage = true
      n.content.forEach((inline) => {
        if (inline.marks.some((m) => m.type.name === 'bold')) boldCount++
      })
    })
    expect(texts).toEqual(['1. 丙戊酸钠缓释片', '2. 阿立哌唑片', '3. 劳拉西泮片', '上段', '下段', '[image]'])
    expect(boldCount).toBe(2)
    expect(hasImage).toBe(true)
  })

  it('cleans empty list items and trailing breaks in headings and blockquotes', () => {
    const nodes: ProseMirrorNode[] = [
      schema.node('heading', { level: 2 }, [schema.text('门诊汇总'), schema.node('hardBreak')]),
      schema.node('bulletList', null, [
        schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('第一项')])]),
        schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('   ')])]),
        schema.node('listItem', null, [schema.node('paragraph', null, [schema.text('第二项')])]),
      ]),
      schema.node('blockquote', null, [
        schema.node('paragraph', null, [schema.text('引用正文')]),
        schema.node('paragraph', null, []),
      ]),
    ]
    const cleaned = normalizePastedSlice(new Slice(Fragment.from(nodes), 0, 0), schema)
    expect(cleaned.content.childCount).toBe(3)
    const list = cleaned.content.child(1)
    expect(list.childCount).toBe(2)
    const quote = cleaned.content.child(2)
    expect(quote.childCount).toBe(1)
  })

  it('pre-strips comments, scripts, styles, and base64 image payloads from HTML', () => {
    const html =
      '<!--StartFragment--><head><meta charset="utf-8"><style>.a{color:red}</style></head>' +
      '<script>alert(1)</script><p>正文</p><img src="data:image/png;base64,AAAA" alt="x"><!--EndFragment-->'
    const stripped = preStripPastedHTML(html)
    expect(stripped).toBe('<p>正文</p><img src="" alt="x">')
  })

  it('strips trailing <br>+whitespace, block-level <br>, and empty placeholder blocks from DOM', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>第一段<br>\n </p><p><br></p><div>&nbsp;</div><div>第二段</div><br><div>第三段</div><p><img></p>'
    cleanPastedHTMLDOM(root)
    expect(root.innerHTML).toBe('<p>第一段</p><div>第二段</div><div>第三段</div><p><img></p>')
  })

  it('processes 50k+ chars / 1200+ lines quickly and detects large paste threshold', () => {
    const sample = Array.from(
      { length: 1200 },
      (_, i) => `${i + 1}. 丙戊酸钠缓释片(I)（泰悦宁）0.50gx90/0.5g bid **复诊医嘱**`,
    ).join('\n\n')
    expect(sample.length).toBeGreaterThan(50_000)

    const t0 = performance.now()
    const slice = plainTextToSlice(schema, sample)
    const metrics = measureSlice(slice)
    const elapsed = performance.now() - t0

    expect(metrics.blocks).toBe(1200)
    expect(metrics.chars).toBeGreaterThan(50_000)
    expect(metrics.chars > LARGE_PASTE_CHARS || metrics.blocks > LARGE_PASTE_BLOCKS).toBe(true)
    expect(elapsed).toBeLessThan(100)
  })
})

describe('serialization and character counting helpers', () => {
  it('produces deterministic canonical JSON identical to sorted key serialization', () => {
    const sample = { z: 1, a: [true, { d: 'x', b: undefined, c: null }], m: '中文' }
    expect(canonicalJSON(sample)).toBe('{"a":[true,{"c":null,"d":"x"}],"m":"中文","z":1}')
  })

  it('counts Unicode code points accurately without Array.from allocation', () => {
    const s = '门诊病历👨‍⚕️💊123'
    expect(countChars(s)).toBe(Array.from(s).length)
    expect(countChars('')).toBe(0)
  })
})


describe('editor clipboard hooks', () => {
  let editor: Editor
  function mount(content = '<p></p>') {
    editor = new Editor({ extensions: [...editorExtensions, noteClipboard(() => null)], content })
    return editor.view
  }
  function paste(text: string, html = '', shiftKey = false) {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    if (html) data.setData('text/html', html)
    const event = Object.assign(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }), { shiftKey })
    editor.view.dom.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
  afterEach(() => editor?.destroy())

  it('preserves the root inline break in 甲<br>乙 and rich text marks', () => {
    mount()
    paste('甲乙', '<b>甲</b><br>乙')
    expect(editor.getHTML()).toBe('<p><strong>甲</strong><br>乙</p>')
  })

  it('splits consecutive bare breaks without introducing a spacer, retaining the surrounding text', () => {
    mount('<p>左右</p>')
    editor.commands.setTextSelection(2)
    paste('', '甲<br> <br><br>乙')
    expect(editor.getHTML()).toBe('<p>左甲</p><p>乙右</p>')
  })

  it('retains an interior heading break and trims the trailing placeholder', () => {
    mount()
    paste('', '<h2>甲<br>乙<br></h2>')
    expect(editor.getJSON().content?.[0]).toMatchObject({
      type: 'heading', attrs: { level: 2 }, content: [{ text: '甲' }, { type: 'hardBreak' }, { text: '乙' }],
    })
  })

  it('uses the plain parser for unformatted paste and falls back when rich HTML is all placeholders', () => {
    mount()
    paste('甲\n\n  \n乙')
    expect(editor.getHTML()).toBe('<p>甲</p><p>乙</p>')
    paste('丙', '<p><br></p>')
    expect(editor.getHTML()).toBe('<p>甲</p><p>乙丙</p>')
  })

  it('lets ProseMirror restore internal slice structure and intentional empty paragraphs', () => {
    mount()
    paste('甲\n\n乙', '<p data-pm-slice="1 1 []">甲</p><p></p><p>乙</p>')
    expect(editor.getHTML()).toBe('<p>甲</p><p></p><p>乙</p>')
  })

  it('keeps literal blank lines, markup and CRLF normalization in code', () => {
    mount('<pre><code></code></pre>')
    paste('**甲**\r\n\r乙', '<b>甲乙</b>')
    expect(editor.getJSON().content?.[0]).toMatchObject({ type: 'codeBlock', content: [{ type: 'text', text: '**甲**\n\n乙' }] })
  })

  it('keeps selected text when the Link extension handles a URL', () => {
    mount('<p>名称</p>')
    editor.commands.setTextSelection({ from: 1, to: 3 })
    paste('https://example.com/')
    expect(editor.getJSON().content?.[0].content?.[0]).toMatchObject({
      text: '名称', marks: [{ type: 'link', attrs: { href: 'https://example.com/' } }],
    })
  })

  it('downgrades oversized external HTML before parsing and keeps small paste rules', () => {
    mount()
    paste('**正文**', '<p>' + 'x'.repeat(MAX_RICH_HTML_BYTES) + '</p>')
    expect(editor.getHTML()).toBe('<p><strong>正文</strong></p>')
  })

  it.each([['界'.repeat(2001)], [Array(31).fill('行').join('\n')]])('uses fast path and parses Markdown at either large threshold', (body) => {
    mount()
    let meta
    editor.on('transaction', ({ transaction }) => {
      if (transaction.getMeta('paste')) meta = [transaction.getMeta('preventAutolink'), transaction.getMeta('uiEvent')]
    })
    paste('**重点**' + body)
    expect(editor.getHTML()).toContain('<strong>重点</strong>')
    expect(editor.getText({ blockSeparator: '\n' })).toBe('重点' + body)
    expect(meta).toEqual([true, undefined])
  })

  it('parses Markdown from plain HTML wrappers even on large pastes, while Shift+paste keeps plain text', () => {
    mount()
    paste(
      '## 标题\n\n- **5.备注：**正常',
      '<div><span>## 标题\n\n- **5.备注：**正常</span></div>',
    )
    expect(editor.getHTML()).toContain('<h2>标题</h2>')
    expect(editor.getHTML()).toContain('<strong>5.备注：</strong>正常')

    mount()
    const longMd = '**1.信息：**孙硕\n\n' + '甲'.repeat(2050)
    paste(longMd, `<div>${longMd}</div>`)
    expect(editor.getHTML()).toContain('<strong>1.信息：</strong>孙硕')

    mount()
    paste('## 保留井号\n\n- 保留列表', '<div>## 保留井号\n\n- 保留列表</div>', true)
    expect(editor.getHTML()).toBe('<p>## 保留井号</p><p>- 保留列表</p>')
  })

  it('parses Markdown committed via Android IME clipboard beforeinput while ignoring single-char typing', () => {
    mount()
    const mdEvent = Object.assign(new Event('beforeinput', { bubbles: true, cancelable: true }), {
      inputType: 'insertText',
      data: '**5.备注：**孙硕\n\n- 列表项',
      isComposing: false,
    })
    editor.view.dom.dispatchEvent(mdEvent)
    expect(mdEvent.defaultPrevented).toBe(true)
    expect(editor.getHTML()).toContain('<strong>5.备注：</strong>孙硕')
    expect(editor.getHTML()).toContain('<ul><li><p>列表项</p></li></ul>')

    const charEvent = Object.assign(new Event('beforeinput', { bubbles: true, cancelable: true }), {
      inputType: 'insertText',
      data: '字',
      isComposing: false,
    })
    editor.view.dom.dispatchEvent(charEvent)
    expect(charEvent.defaultPrevented).toBe(false)
  })
})
