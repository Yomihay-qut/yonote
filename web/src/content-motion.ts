import { useLayoutEffect, useRef, type RefObject } from 'react'
import { animateMotion, inertClone, motionEnabled, motionTiming } from './motion'

type Scene = { layer: HTMLElement; scroll: number[]; direction: number }

function scrollContainers(root: HTMLElement) {
  return [root, ...root.querySelectorAll<HTMLElement>('[data-motion-scroll]')]
}

function cloneVisibleListLayer(node: HTMLElement): { layer: HTMLElement; scroll: number[] } | null {
  const cardsRoot = node.querySelector<HTMLElement>('.cards')
  if (!cardsRoot) return null
  const liveCards = cardsRoot.querySelectorAll<HTMLElement>('.note-card')
  if (liveCards.length <= 14) return null

  const box = node.getBoundingClientRect()
  const viewTop = box.top - 120
  const viewBottom = box.bottom + 120
  const layer = node.cloneNode(false) as HTMLElement
  layer.removeAttribute('id')
  layer.inert = true
  layer.setAttribute('aria-hidden', 'true')

  const clonedCardsRoot = cardsRoot.cloneNode(false) as HTMLElement
  clonedCardsRoot.removeAttribute('id')

  const groups = cardsRoot.querySelectorAll<HTMLElement>(':scope > .record-group')
  let firstVisibleOffset: number | null = null
  for (const group of groups) {
    const groupRect = group.getBoundingClientRect()
    if (groupRect.bottom < viewTop) continue
    if (groupRect.top > viewBottom) break
    const groupClone = group.cloneNode(false) as HTMLElement
    const heading = group.querySelector<HTMLElement>(':scope > .date-group-label')
    if (heading) {
      const hRect = heading.getBoundingClientRect()
      if (hRect.bottom >= viewTop && hRect.top <= viewBottom) {
        if (firstVisibleOffset === null) firstVisibleOffset = hRect.top - box.top
        groupClone.append(inertClone(heading))
      }
    }
    const groupCards = group.querySelector<HTMLElement>(':scope > .group-cards')
    if (groupCards) {
      const gcClone = groupCards.cloneNode(false) as HTMLElement
      for (const card of groupCards.querySelectorAll<HTMLElement>(':scope > .note-card')) {
        const cRect = card.getBoundingClientRect()
        if (cRect.bottom < viewTop) continue
        if (cRect.top > viewBottom) break
        if (firstVisibleOffset === null) firstVisibleOffset = cRect.top - box.top
        gcClone.append(inertClone(card))
      }
      if (gcClone.childElementCount > 0) groupClone.append(gcClone)
    }
    if (groupClone.childElementCount > 0) clonedCardsRoot.append(groupClone)
  }

  if (firstVisibleOffset !== null && firstVisibleOffset > 0 && node.scrollTop > 0) {
    clonedCardsRoot.style.paddingTop = Math.round(firstVisibleOffset) + 'px'
  }
  layer.append(clonedCardsRoot)
  return { layer, scroll: [0] }
}

// Capture the displayed content at the point a navigation commits. The old layer
// stays inert, so editing and scrolling always belong to the live view.
export function useContentMotion(ref: RefObject<HTMLElement | null>, view: string) {
  const scene = useRef<Scene | null>(null)
  const running = useRef<{ layer: HTMLElement; animations: Animation[] } | null>(null)

  function stop() {
    running.current?.animations.forEach((animation) => animation.cancel())
    running.current?.layer.remove()
    running.current = null
  }

  function capture(direction = 1) {
    const node = ref.current
    if (!node || !motionEnabled() || typeof node.animate !== 'function') return
    const partial = cloneVisibleListLayer(node)
    const layer = partial ? partial.layer : inertClone(node)
    const scroll = partial
      ? partial.scroll
      : scrollContainers(node).map((container) => container.scrollTop)
    layer.classList.add('outgoing-content')
    Object.assign(layer.style, {
      width: node.offsetWidth + 'px',
      height: node.offsetHeight + 'px',
      top: node.offsetTop + 'px',
      left: node.offsetLeft + 'px',
    })
    scene.current = { layer, scroll, direction }
  }

  useLayoutEffect(() => {
    const old = scene.current
    const node = ref.current
    scene.current = null
    if (!old || !node?.parentElement) return
    const opacity = running.current ? Number(getComputedStyle(node).opacity) : 0
    stop()
    node.parentElement.append(old.layer)
    scrollContainers(old.layer).forEach((container, i) => { container.scrollTop = old.scroll[i] ?? 0 })
    const enter = animateMotion(node, [
      { opacity: Math.min(opacity, 0.15), transform: `translate3d(${old.direction * 18}px,0,0) scale(0.988)` },
      { opacity: 1, transform: 'none' },
    ], motionTiming.enter)
    const exit = animateMotion(old.layer, [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: `translate3d(${-old.direction * 14}px,0,0) scale(0.985)` },
    ], { ...motionTiming.exit, fill: 'forwards' })
    if (!exit) old.layer.remove()
    const animations = [enter, exit].filter((animation): animation is Animation => !!animation)
    const active = { layer: old.layer, animations }
    running.current = active
    void exit?.finished.catch(() => {}).finally(() => {
      if (running.current === active) old.layer.remove()
    })
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (running.current === active) stop()
    })
  }, [view])

  useLayoutEffect(() => () => {
    stop()
    scene.current = null
  }, [])
  return capture
}
