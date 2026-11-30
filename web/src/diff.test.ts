import { describe, expect, it } from 'vitest'
import { computeDiff } from './diff'

describe('computeDiff', () => {
  it('handles identical and empty inputs', () => {
    expect(computeDiff('a\nb', 'a\nb')).toMatchObject({ identical: true, added: 0, removed: 0 })
    expect(computeDiff('', '')).toMatchObject({ identical: true, added: 0, removed: 0, rows: [] })
    expect(computeDiff('', 'x\ny')).toMatchObject({ identical: false, added: 2, removed: 0 })
  })

  it('normalizes CRLF and produces inline character highlights on modified lines', () => {
    const res = computeDiff('alpha\r\nbeta foo\r\ngamma', 'alpha\nbeta bar\ngamma')
    expect(res.identical).toBe(false)
    expect(res.added).toBe(1)
    expect(res.removed).toBe(1)
    expect(res.rows.map((r) => r.kind)).toEqual(['same', 'change', 'same'])
    const changeRow = res.rows[1]
    expect(changeRow.left?.parts?.some((p) => p.changed && p.text === 'foo')).toBe(true)
    expect(changeRow.right?.parts?.some((p) => p.changed && p.text === 'bar')).toBe(true)
  })

  it('matches shifted alternating lines cleanly (1 add, 1 del instead of full rewrite)', () => {
    const a = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? 'A' : 'B'))
    const b = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? 'B' : 'A'))
    const res = computeDiff(a.join('\n'), b.join('\n'))
    expect(res.added).toBe(1)
    expect(res.removed).toBe(1)
    expect(res.identical).toBe(false)
  })

  it('handles large 2000-line single edit and repeated template edits accurately', () => {
    const a = Array.from({ length: 2000 }, (_, i) => `line-${i}`)
    const b = [...a]
    b[1000] = 'line-1000-edited'
    const single = computeDiff(a.join('\n'), b.join('\n'))
    expect(single.added).toBe(1)
    expect(single.removed).toBe(1)

    const tmplA = Array.from({ length: 2000 }, (_, i) => `row-${i % 4}`)
    const tmplB = [...tmplA]
    tmplB[100] += '-x'
    tmplB[1800] += '-x'
    const tmpl = computeDiff(tmplA.join('\n'), tmplB.join('\n'))
    expect(tmpl.added).toBe(2)
    expect(tmpl.removed).toBe(2)
  })

  it('bounds latency on extreme 2000-line full reversal without stalling the main thread', () => {
    const a = Array.from({ length: 2000 }, (_, i) => `unique-line-${i}`)
    const b = [...a].reverse()
    const t0 = performance.now()
    const res = computeDiff(a.join('\n'), b.join('\n'))
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(150)
    expect(res.identical).toBe(false)
    expect(res.leftLines.length).toBe(2000)
    expect(res.rightLines.length).toBe(2000)
    expect(res.added).toBeGreaterThanOrEqual(1998)
    expect(res.removed).toBeGreaterThanOrEqual(1998)
  })
})
