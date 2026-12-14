import type { EditorView } from '@tiptap/pm/view'
import type { Editor } from '@tiptap/core'
import { TextSelection, type Transaction } from '@tiptap/pm/state'

// Velocity in CSS pixels per second, relative to the visible scroll area.
function velocity(y: number, rect: DOMRect) {
  const edge = Math.min(56, rect.height / 4)
  if (!edge) return 0
  const distance = Math.min(y - rect.top, rect.bottom - y)
  if (distance >= edge) return 0
  const direction = y < rect.top + rect.height / 2 ? -1 : 1
  return direction * (90 + 480 * Math.min(1, 1 - distance / edge))
}

type Handle = { id: number; fixed: number; x: number; y: number; moved: boolean }

export function bindSelectionScroll(editor: Editor, scroll: HTMLElement) {
  let handle: Handle | null = null
  let frame = 0
  let last = 0
  let nativeEnd: number | null = null

  function stop() {
    cancelAnimationFrame(frame)
    frame = last = 0
    handle = null
    nativeEnd = null
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(step)
  }
  function step(time: number) {
    frame = 0
    if (editor.isDestroyed || !editor.view.hasFocus() || editor.state.selection.empty) return stop()
    const view = editor.view
    const bounds = scroll.getBoundingClientRect()
    const drag = handle?.moved ? handle : null
    let y: number
    if (drag) y = drag.y
    else if (nativeEnd !== null) {
      // Some Android handles deliver selectionchange without any DOM touch events.
      // Move only until the new endpoint clears the edge, even if touchend never fires.
      const rect = view.coordsAtPos(nativeEnd)
      y = (rect.top + rect.bottom) / 2
      if (y < bounds.top - 32 || y > bounds.bottom + 32) return
    } else return
    const speed = velocity(y, bounds)
    if (!speed) return
    const old = scroll.scrollTop
    scroll.scrollTop += speed * (last ? Math.min(32, time - last) : 16) / 1000
    last = time
    if (scroll.scrollTop === old) return
    if (drag) {
      const body = view.dom.getBoundingClientRect()
      const hit = view.posAtCoords({
        left: Math.max(body.left + 2, Math.min(drag.x, body.right - 2)),
        top: Math.max(body.top + 2, bounds.top + 4, Math.min(y, bounds.bottom - 4, body.bottom - 2)),
      })
      if (hit && hit.pos !== drag.fixed) {
        const { doc, selection, tr } = view.state
        const next = TextSelection.between(doc.resolve(drag.fixed), doc.resolve(hit.pos))
        if (!selection.eq(next)) view.dispatch(tr.setSelection(next))
      }
    }
    if (handle?.moved || nativeEnd !== null) schedule()
  }
  function start(event: TouchEvent) {
    stop()
    const sel = editor.state.selection
    if (event.touches.length !== 1 || !(sel instanceof TextSelection) || sel.empty) return
    const touch = event.touches[0]
    // Short selections can put both handles within a fingertip of each other.
    let nearest = Infinity
    for (const pos of [sel.head, sel.anchor]) {
      const rect = editor.view.coordsAtPos(pos)
      const dx = touch.clientX - rect.left
      const dy = touch.clientY - rect.bottom
      const distance = Math.hypot(dx, dy)
      if (distance < nearest && Math.abs(dx) <= 32 && touch.clientY >= rect.top - 20 && dy <= 36) {
        nearest = distance
        handle = {
          id: touch.identifier,
          fixed: pos === sel.head ? sel.anchor : sel.head,
          x: touch.clientX,
          y: touch.clientY,
          moved: false,
        }
      }
    }
  }
  function move(event: TouchEvent) {
    if (!handle) return
    if (event.touches.length !== 1 || event.touches[0].identifier !== handle.id) return stop()
    const t = event.touches[0]
    if (!handle.moved && Math.hypot(t.clientX - handle.x, t.clientY - handle.y) < 6) return
    handle.moved = true
    handle.x = t.clientX
    handle.y = t.clientY
    schedule()
  }
  let previous = editor.state.selection
  function changed({ transaction }: { transaction: Transaction }) {
    const old = previous
    const sel = editor.state.selection
    previous = sel
    if (transaction.docChanged || !(sel instanceof TextSelection) || sel.empty) return stop()
    if (handle?.moved || sel.eq(old) || !editor.view.hasFocus()) return
    nativeEnd = null
    if (!old.empty && (sel.from === old.from || sel.to === old.to)) {
      nativeEnd = sel.from === old.from ? sel.to : sel.from
      schedule()
    }
  }
  editor.on('transaction', changed)
  scroll.addEventListener('touchstart', start, { passive: true })
  scroll.addEventListener('touchmove', move, { passive: true })
  scroll.addEventListener('touchend', stop)
  scroll.addEventListener('touchcancel', stop)
  const dom = editor.view.dom
  dom.addEventListener('blur', stop)
  return () => {
    stop()
    editor.off('transaction', changed)
    scroll.removeEventListener('touchstart', start)
    scroll.removeEventListener('touchmove', move)
    scroll.removeEventListener('touchend', stop)
    scroll.removeEventListener('touchcancel', stop)
    dom.removeEventListener('blur', stop)
  }
}

// The same padding protects the caret after a large paste and a keyboard resize.
export function revealCaret(view: EditorView, scroller: HTMLElement | null) {
  if (view.isDestroyed || !scroller || !view.state.selection.empty || !view.dom.getClientRects().length) return
  try {
    const coords = view.coordsAtPos(view.state.selection.head)
    const bounds = scroller.getBoundingClientRect()
    if (coords.bottom > bounds.bottom - 24) {
      scroller.scrollTop += coords.bottom - bounds.bottom + 36
    } else if (coords.top < bounds.top + 12) {
      scroller.scrollTop += coords.top - bounds.top - 12
    }
  } catch {
    // The node may be detached while ProseMirror updates the document.
  }
}
