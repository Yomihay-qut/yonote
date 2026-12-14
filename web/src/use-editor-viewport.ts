import type { Editor } from '@tiptap/react'
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from 'react'
import { bindSelectionSafeInput, hideKeyboard, showKeyboard, useInputDock } from './input-motion'
import { bindSelectionScroll, revealCaret } from './selection-scroll'

export function useEditorViewport(
  editor: Editor | null,
  scrollRef: RefObject<HTMLDivElement | null>,
  sourceText: string | undefined,
  touch: boolean,
) {
  const sourceMode = sourceText !== undefined
  const [styleOpen, setStyle] = useState(false)
  const section = useRef<HTMLElement>(null)
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null)
  const modeScroll = useRef<number | null>(null)
  const styleMounted = useInputDock(styleOpen, section)
  const restoreKeyboard = useRef(false)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const scrollPointerDown = useRef<{ x: number; y: number; insideProse: boolean } | null>(null)
  const [scrollJump, setScrollJump] = useState({ top: false, bottom: false })

  function saveScroll() {
    const scroll = scrollRef.current
    if (scroll) {
      const max = scroll.scrollHeight - scroll.clientHeight
      const top = Math.max(0, scroll.scrollTop)
      modeScroll.current = max <= 0 || top === 0 ? 0 : max - top <= 32 ? 1 : top / max
    }
  }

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
  }, [editor])

  // Restore the reader's position until the next interaction. Keyboard reveal
  // only applies to a focused rich-text caret, never to the hidden editor.
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport || sourceMode || !editor) return
    let height = viewport.height
    let frame = 0
    const onResize = () => {
      const shrank = height - viewport.height > 80
      height = viewport.height
      if (!shrank || !editor.isFocused) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (!editor.isDestroyed && editor.isFocused) revealCaret(editor.view, scrollRef.current)
        })
      })
    }
    viewport.addEventListener('resize', onResize)
    return () => {
      viewport.removeEventListener('resize', onResize)
      cancelAnimationFrame(frame)
    }
  }, [editor, sourceMode, scrollRef])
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
  }, [scrollRef])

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

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) {
      scrollPointerDown.current = null
      return
    }
    scrollPointerDown.current = {
      x: e.clientX,
      y: e.clientY,
      insideProse: !!(e.target as HTMLElement).closest('.tiptap'),
    }
  }

  function onClick(e: MouseEvent<HTMLDivElement>) {
    const down = scrollPointerDown.current
    scrollPointerDown.current = null
    if (e.target !== e.currentTarget && e.target !== surface.current) return
    if (!down || down.insideProse || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    if (sourceMode) {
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
  }

  return {
    section, surface, sourceTextareaRef, titleInputRef, scrollJump, saveScroll,
    styleMounted, styleOpen, closeStyle, toggleStyle,
    scrollHandlers: { onPointerDown, onClick },
  }
}
