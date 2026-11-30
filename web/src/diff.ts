import { diffArrays } from 'diff/lib/diff/array.js'

export type InlinePart = { text: string; changed?: boolean }
export type DiffLine = {
  no: number
  text: string
  type: 'same' | 'add' | 'del'
  parts?: InlinePart[]
}
export type SplitRow = {
  kind: 'same' | 'change'
  left: DiffLine | null
  right: DiffLine | null
}
export type DiffResult = {
  rows: SplitRow[]
  leftLines: DiffLine[]
  rightLines: DiffLine[]
  added: number
  removed: number
  identical: boolean
}

type InlineChange = { value: string[]; added: boolean; removed: boolean }

function inlineParts(changes: InlineChange[], side: 'left' | 'right', prefix: string, suffix: string) {
  const parts: InlinePart[] = []
  function append(text: string, changed: boolean) {
    if (!text) return
    const last = parts.at(-1)
    if (last && Boolean(last.changed) === changed) last.text += text
    else parts.push(changed ? { text, changed: true } : { text })
  }
  append(prefix, false)
  for (const change of changes) {
    if (side === 'left' ? change.added : change.removed) continue
    append(change.value.join(''), change.added || change.removed)
  }
  append(suffix, false)
  return parts
}

function diffInline(oldLine: string, newLine: string) {
  if (!oldLine || !newLine || oldLine === newLine) return
  const a = Array.from(oldLine)
  const b = Array.from(newLine)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length, endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const common = start + a.length - endA
  if (!common && a.length * b.length > 1600) return
  const prefix = a.slice(0, start).join('')
  const suffix = a.slice(endA).join('')
  const left = a.slice(start, endA), right = b.slice(start, endB)
  const coarse = left.length * right.length > 25_000
  const changes = coarse
    ? [{ value: left, removed: true, added: false }, { value: right, added: true, removed: false }]
    : diffArrays(left, right)
  const shared = changes.reduce((n, c) => n + (!c.added && !c.removed ? c.value.length : 0), common)
  if (!coarse && shared < Math.min(a.length, b.length) * 0.2) return
  return {
    left: inlineParts(changes, 'left', prefix, suffix),
    right: inlineParts(changes, 'right', prefix, suffix),
  }
}

// Excluding tokens absent from the other side preserves every possible match
// and keeps large, mostly rewritten notes out of Myers' high-edit-distance case.
// Bounded maxEditLength/timeout prevents main-thread stalls on extreme reorderings (e.g. full reversal).
function lineChanges(a: string[], b: string[]): InlineChange[] {
  if (a.length * b.length <= 250_000) return diffArrays(a, b)
  const oldLines = new Set(a), newLines = new Set(b)
  const fa = a.filter((line) => newLines.has(line))
  const fb = b.filter((line) => oldLines.has(line))
  const fallback = (): InlineChange[] => [
    ...(fa.length ? [{ value: fa, removed: true, added: false }] : []),
    ...(fb.length ? [{ value: fb, added: true, removed: false }] : []),
  ]
  if (!fa.length || !fb.length) return fallback()
  return diffArrays(fa, fb, { maxEditLength: 1000, timeout: 40 }) ?? fallback()
}

export function computeDiff(oldText: string, newText: string): DiffResult {
  const a = oldText === '' ? [] : oldText.replace(/\r\n/g, '\n').split('\n')
  const b = newText === '' ? [] : newText.replace(/\r\n/g, '\n').split('\n')
  const leftLines: DiffLine[] = [], rightLines: DiffLine[] = []
  const rows: SplitRow[] = []
  let added = 0, removed = 0

  function addSame(oldIdx: number, newIdx: number) {
    const left: DiffLine = { no: oldIdx + 1, text: a[oldIdx], type: 'same' }
    const right: DiffLine = { no: newIdx + 1, text: b[newIdx], type: 'same' }
    leftLines.push(left)
    rightLines.push(right)
    rows.push({ kind: 'same', left, right })
  }

  function addReplacements(oldEnd: number, newEnd: number) {
    while (leftLines.length < oldEnd || rightLines.length < newEnd) {
      let left: DiffLine | null = null, right: DiffLine | null = null
      if (leftLines.length < oldEnd) {
        left = { no: leftLines.length + 1, text: a[leftLines.length], type: 'del' }
        leftLines.push(left)
        removed++
      }
      if (rightLines.length < newEnd) {
        right = { no: rightLines.length + 1, text: b[rightLines.length], type: 'add' }
        rightLines.push(right)
        added++
      }
      if (left && right) {
        const parts = diffInline(left.text, right.text)
        if (parts) { left.parts = parts.left; right.parts = parts.right }
      }
      rows.push({ kind: 'change', left, right })
    }
  }

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    addSame(prefix, prefix)
    prefix++
  }
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const endA = a.length - suffix
  const endB = b.length - suffix
  let i = prefix, j = prefix
  for (const change of lineChanges(a.slice(prefix, endA), b.slice(prefix, endB))) {
    for (const line of change.value) {
      // Advance past guaranteed edits omitted from the matching input.
      if (!change.added) while (a[i] !== line) i++
      if (!change.removed) while (b[j] !== line) j++
      if (!change.added && !change.removed) {
        addReplacements(i, j)
        addSame(i, j)
      }
      if (!change.added) i++
      if (!change.removed) j++
    }
  }
  addReplacements(endA, endB)
  for (let k = 0; k < suffix; k++) {
    addSame(endA + k, endB + k)
  }
  return { rows, leftLines, rightLines, added, removed, identical: added === 0 && removed === 0 }
}
