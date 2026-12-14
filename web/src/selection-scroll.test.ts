// @vitest-environment happy-dom
import { Editor } from '@tiptap/core'
import { afterEach, expect, it, vi } from 'vitest'
import { editorExtensions } from './editor-extensions'
import { parseMarkdownToDocJSON } from './markdown'
import { bindSelectionScroll } from './selection-scroll'

let editor: Editor
let unbind: (() => void) | undefined
afterEach(() => {
  unbind?.()
  editor?.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps a touch selection from a cell to the first character of the next paragraph', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  editor = new Editor({
    extensions: editorExtensions,
    content: parseMarkdownToDocJSON('| A | B |\n| --- | --- |\n| abc | def |\n\nafter'),
  })
  let from = 0, to = 0
  editor.state.doc.descendants((node, pos) => {
    if (node.text === 'abc') from = pos + 1
    if (node.text === 'after') to = pos
  })
  expect(from).toBeGreaterThan(0)
  expect(to).toBeGreaterThan(from)
  editor.commands.setTextSelection({ from, to })
  expect(editor.state.selection).toMatchObject({ from, to })
  editor.commands.setTextSelection(from)
  expect(editor.commands.addRowAfter()).toBe(true)
  expect(editor.state.doc.firstChild?.childCount).toBe(3)
})

function setupScroll() {
  editor = new Editor({ extensions: editorExtensions, content: '<p>abcdefghijklmnopqrstuvwxyz</p>' })
  editor.commands.setTextSelection({ from: 2, to: 12 })
  const scroll = document.createElement('div')
  scroll.scrollTop = 100
  const view = editor.view
  vi.spyOn(view, 'hasFocus').mockReturnValue(true)
  vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 50, 320, 400))
  vi.spyOn(view.dom, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -50, 320, 1200))
  vi.spyOn(view, 'coordsAtPos').mockImplementation((pos) => {
    const top = (pos === 2 ? 160 : 520) - scroll.scrollTop
    return { top, bottom: top + 20, left: 80, right: 80 }
  })
  vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 18, inside: 0 })
  let next: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { next = cb; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => { next = undefined })
  const tick = (time: number) => {
    const cb = next
    next = undefined
    cb?.(time)
  }
  const touch = (type: string, y: number, x = 80) => {
    const touches = [{ identifier: 1, clientX: x, clientY: y }]
    scroll.dispatchEvent(Object.assign(new Event(type), { touches }))
  }
  unbind = bindSelectionScroll(editor, scroll)
  return { scroll, tick, touch }
}

it('extends the moving endpoint while held at the edge and stops on release', () => {
  const { scroll, tick, touch } = setupScroll()
  touch('touchstart', 425)
  touch('touchmove', 450)
  tick(16)
  const first = scroll.scrollTop
  expect(first).toBeGreaterThan(100)
  expect(editor.state.selection).toMatchObject({ anchor: 2, head: 18 })
  tick(32)
  expect(scroll.scrollTop).toBeGreaterThan(first)
  touch('touchend', 450)
  const end = scroll.scrollTop
  tick(48)
  expect(scroll.scrollTop).toBe(end)
})

it('moves the start handle upwards, keeping the opposite endpoint fixed until cancellation', () => {
  const { scroll, tick, touch } = setupScroll()
  vi.mocked(editor.view.posAtCoords).mockReturnValue({ pos: 1, inside: 0 })
  touch('touchstart', 78)
  touch('touchmove', 52)
  tick(16)
  expect(scroll.scrollTop).toBeLessThan(100)
  expect(editor.state.selection).toMatchObject({ anchor: 12, head: 1 })
  touch('touchcancel', 52)
  const end = scroll.scrollTop
  tick(32)
  expect(scroll.scrollTop).toBe(end)
})

it('leaves normal swipes alone and bounds native handle scrolling without touchend', () => {
  const { scroll, tick, touch } = setupScroll()
  touch('touchstart', 280, 200)
  touch('touchmove', 450)
  tick(16)
  expect(scroll.scrollTop).toBe(100)
  editor.commands.setTextSelection({ from: 2, to: 15 })
  for (let i = 1; i <= 60; i++) tick(i * 16)
  expect(scroll.scrollTop).toBeGreaterThan(130)
  expect(scroll.scrollTop).toBeLessThan(145)
  editor.commands.setTextSelection({ from: 2, to: 16 })
  unbind?.()
  const end = scroll.scrollTop
  tick(1000)
  expect(scroll.scrollTop).toBe(end)
})
