// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { NoteEditor } from './editor'
import i18n from './i18n'
import PublicNote from './PublicNote'
import { emptyDoc, NoteDB, save, textDoc } from './store'
import { flushEdits } from './buffered-save'
import type { LocalRecord } from './types'

it('saves photos in order and removes only the selected image with Backspace', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const db = new NoteDB('editor-' + crypto.randomUUID())
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const notify = vi.fn()
  try {
    await save(db, 'test-note', 'note', { content: emptyDoc })
    const record = (await db.records.get('test-note'))!
    await act(async () => {
      root.render(
        <NoteEditor
          record={record}
          db={db}
          connected={false}
          folders={[]}
          onBack={() => {}}
          onUpdate={async (patch, baseVersion) => {
            await save(db, record.id, 'note', patch, undefined, baseVersion)
          }}
          onDelete={() => {}}
          onHistory={() => {}}
          onShare={() => {}}
          notify={notify}
        />,
      )
    })
    const input = container.querySelector<HTMLInputElement>('input[type=file]')!
    const files = Array.from({ length: 7 }, (_, i) =>
      new File([String(i)], `photo-${i + 1}.gif`, { type: 'image/gif' }),
    )
    Object.defineProperty(input, 'files', { value: files })

    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await vi.waitFor(async () => {
        const saved = await db.records.get(record.id)
        const images = saved?.value.content?.content?.filter((node) => node.type === 'image') ?? []
        expect(images.map((node) => node.attrs?.alt)).toEqual(files.map((file) => file.name))
        const ids = images.map((node) => node.attrs?.attachmentId)
        expect(new Set(ids).size).toBe(7)
      })
    })

    expect(await db.attachments.count()).toBe(7)

    const body = container.querySelector<HTMLElement>('.tiptap')!
    const thirdImage = body.querySelectorAll<HTMLElement>('.note-image .attachment-loading')[2]
    await act(async () => {
      thirdImage.click()
      body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
      await vi.waitFor(async () => {
        const saved = await db.records.get(record.id)
        const images = saved?.value.content?.content?.filter((node) => node.type === 'image') ?? []
        expect(images.map((node) => node.attrs?.alt)).toEqual(files.filter((file) => file !== files[2]).map((file) => file.name))
      })
    })
    expect(notify).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await db.delete()
    vi.unstubAllGlobals()
  }
})

it('loads sized images through the public attachment route', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/public/example/attachments/photo') {
      return new Response(new Blob(['photo'], { type: 'image/png' }))
    }
    expect(url).toBe('/api/public/example')
    return Response.json({
      updatedAt: '2026-12-05T00:00:00Z',
      value: {
        content: { type: 'doc', content: [{ type: 'image', attrs: { attachmentId: 'photo', width: 200 } }] },
      },
    })
  })
  vi.stubGlobal('fetch', fetch)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<PublicNote token="example" />))
    await vi.waitFor(() => {
      expect(container.querySelector('.note-image img')?.getAttribute('width')).toBe('200')
      expect(container.querySelector('.note-image-controls')).toBeNull()
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('keeps a single toggle and preserves scroll progress across source and preview layouts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const db = new NoteDB('editor-dock-' + crypto.randomUUID())
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await save(db, 'dock-note', 'note', { title: '测试', content: emptyDoc })
    const record = (await db.records.get('dock-note'))!
    await act(async () => {
      root.render(
        <NoteEditor
          record={record}
          db={db}
          connected={false}
          folders={[]}
          onBack={() => {}}
          onUpdate={async () => {}}
          onDelete={() => {}}
          onHistory={() => {}}
          onShare={() => {}}
          notify={() => {}}
        />,
      )
    })

    const bottom = container.querySelector<HTMLElement>('.editor-bottom')!
    const scroll = container.querySelector<HTMLElement>('.editor-scroll')!
    Object.defineProperties(scroll, {
      clientHeight: { get: () => bottom.hidden ? 600 : 500 },
      scrollHeight: { get: () => bottom.hidden ? 3600 : 1500 },
    })
    scroll.scrollTop = 400
    expect(bottom).toBeTruthy()
    expect(bottom.hidden).toBe(false)

    const sourceLabel = i18n.t('editor.sourceMode')
    const previewLabel = i18n.t('editor.previewMode')
    expect(bottom.querySelector(`[aria-label="${sourceLabel}"]`)).toBeNull()

    const headerSourceBtn = container.querySelector<HTMLButtonElement>(`.editor-nav [aria-label="${sourceLabel}"]`)!
    expect(headerSourceBtn).toBeTruthy()

    await act(async () => {
      headerSourceBtn.click()
    })

    expect(bottom.hidden).toBe(true)
    expect(container.querySelectorAll(`[aria-label="${previewLabel}"]`)).toHaveLength(1)
    expect(scroll.scrollTop).toBe(1200)
    const preview = container.querySelector<HTMLButtonElement>(`.editor-nav [aria-label="${previewLabel}"]`)!
    scroll.scrollTop = 2998
    await act(async () => preview.click())
    expect(scroll.scrollTop).toBe(1000)
    expect(bottom.hidden).toBe(false)
    expect(container.querySelectorAll(`[aria-label="${sourceLabel}"]`)).toHaveLength(1)
    await act(async () => headerSourceBtn.click())
    expect(scroll.scrollTop).toBe(3000)
    scroll.scrollTop = 0
    await act(async () => preview.click())
    expect(scroll.scrollTop).toBe(0)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await db.delete()
    vi.unstubAllGlobals()
  }
})

it('protects a buffered source edit, then displays the authoritative merged body before the next save', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const db = new NoteDB('editor-merge-' + crypto.randomUUID())
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const update = vi.fn(async () => {})
  const render = async (record: LocalRecord) => act(async () => {
    root.render(
      <NoteEditor record={record} db={db} connected folders={[]} onUpdate={update}
        onBack={() => {}} onDelete={() => {}} onHistory={() => {}} onShare={() => {}} notify={() => {}} />
    )
  })
  const snapshot = (version: number, text: string): LocalRecord => ({
    id: 'merge-note', kind: 'note', version, rev: version, dirty: 0,
    updatedAt: new Date().toISOString(), deletedAt: null,
    value: { title: 'Title', plainText: text, content: textDoc(text) },
  })
  try {
    await render(snapshot(3, 'start'))
    const toggle = container.querySelector<HTMLButtonElement>('.editor-actions > button')!
    await act(async () => toggle.click())
    const input = container.querySelector<HTMLTextAreaElement>('.source-editor')!
    const typeSource = async (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await typeSource('phone')
    await render(snapshot(4, 'desktop'))
    expect(input.value).toBe('phone')
    await act(async () => flushEdits())
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ plainText: 'phone' }), 3)

    await render(snapshot(5, 'desktop\nphone'))
    expect(input.value).toContain('desktop')
    expect(input.value).toContain('phone')
    await typeSource('desktop\n\n**phone again**')
    await act(async () => toggle.click())
    await act(async () => flushEdits())
    expect(container.querySelector('.tiptap strong')?.textContent).toBe('phone again')
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ plainText: 'desktop\nphone again' }), 5)
    expect(update).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await db.delete()
    vi.unstubAllGlobals()
  }
})
