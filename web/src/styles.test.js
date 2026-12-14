// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { parse } from 'postcss'
import { expect, it } from 'vitest'

// Read the actual stylesheets. Vitest stubs CSS imports by default.
const styles = (file) => readFileSync('src/styles/' + file, 'utf8')

it('keeps each selector group together within its media query across style modules', () => {
  const seen = new Map()
  const duplicates = []
  for (const file of readdirSync('src/styles').filter((name) => name.endsWith('.css'))) {
    parse(styles(file), { from: file }).walkRules((rule) => {
      const keys = [rule.selectors.join(', ')]
      let parent = rule.parent
      while (parent?.type === 'atrule') {
        keys.unshift('@' + parent.name + ' ' + parent.params)
        parent = parent.parent
      }
      const key = keys.join(' → ')
      const location = file + ':' + rule.source?.start?.line
      if (seen.has(key)) duplicates.push(`${key} in ${seen.get(key)} and ${location}`)
      seen.set(key, location)
    })
  }
  expect(duplicates).toEqual([])
})

it('removes the inactive text editor and hidden toolbar from the layout', () => {
  const style = document.createElement('style')
  style.textContent = styles('editor.css') + '\n' + styles('note-content.css')
  const pane = document.createElement('section')
  pane.className = 'editor-pane'
  pane.innerHTML = '<div class="note-body-wrap"><div></div></div><div class="editor-bottom"></div>'
  document.head.append(style)
  document.body.append(pane)
  try {
    const elements = pane.querySelectorAll('.note-body-wrap > div, .editor-bottom')
    expect(elements.length).toBe(2)
    for (const element of elements) {
      expect(getComputedStyle(element).display).toBe('flex')
      element.hidden = true
      expect(getComputedStyle(element).display).toBe('none')
    }
  } finally {
    pane.remove()
    style.remove()
  }
})
