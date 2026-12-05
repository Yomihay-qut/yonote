import { Image } from '@tiptap/extension-image'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { ImageOff, LoaderCircle, Maximize } from 'lucide-react'
import { useRef, useState, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ImageViewer } from './ImageViewer'
import i18n from './i18n'
import { useAttachment } from './media'
import { clamp } from './motion'
import { IconButton } from './ui'

function attachmentIdFrom(src: string) {
  return /^(?:attachments\/|attachment:)([^\s]+)$/.exec(src)?.[1] ?? null
}

function imageWidth(value: unknown) {
  const width = typeof value === 'string' ? Number(value) : value
  return typeof width === 'number' && Number.isSafeInteger(width) && width > 0 ? width : undefined
}

function escapeAttribute(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function ImageView({ node, selected, editor, getPos, updateAttributes }: NodeViewProps) {
  const { t } = useTranslation()
  const { url, error } = useAttachment(node.attrs.attachmentId)
  const [preview, setPreview] = useState(false)
  const [draftWidth, setDraftWidth] = useState<number>()
  const picture = useRef<HTMLImageElement>(null)
  const block = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; startX: number; width: number; max: number } | null>(null)
  const editable = editor.isEditable

  function selectImage() {
    const pos = getPos()
    if (typeof pos === 'number') editor.chain().setNodeSelection(pos).focus(undefined, { scrollIntoView: false }).run()
  }

  function widthWithinBlock(width: number, max: number) {
    return Math.round(clamp(width, Math.min(48, max), max))
  }

  function startResize(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || drag.current || !picture.current?.naturalWidth || !block.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, startX: event.clientX, width: picture.current.offsetWidth, max: block.current.clientWidth }
  }

  function resize(event: PointerEvent<HTMLButtonElement>, finish = false) {
    const active = drag.current
    if (!active || active.id !== event.pointerId) return
    const width = widthWithinBlock(active.width + event.clientX - active.startX, active.max)
    if (finish) {
      drag.current = null
      setDraftWidth(undefined)
      if (width !== active.width) updateAttributes({ width })
    } else setDraftWidth(width)
  }

  function cancelResize(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    setDraftWidth(undefined)
  }

  return (
    <NodeViewWrapper className={`note-image${editable && selected ? ' selected' : ''}`} contentEditable={false}>
      <div ref={block}>
        {url ? (
          <div className="note-image-frame">
            <img
              ref={picture}
              src={url}
              width={draftWidth ?? imageWidth(node.attrs.width)}
              alt={node.attrs.alt || t('media.imageAlt')}
              loading="lazy"
              decoding="async"
              draggable={false}
              data-drag-handle={editable ? '' : undefined}
              role={editable ? undefined : 'button'}
              tabIndex={editable ? undefined : 0}
              aria-label={editable ? undefined : t('media.viewImage')}
              onClick={editable ? selectImage : () => setPreview(true)}
              onDoubleClick={editable ? () => setPreview(true) : undefined}
              onKeyDown={(event) => {
                if (editable || (event.key !== 'Enter' && event.key !== ' ')) return
                event.preventDefault()
                setPreview(true)
              }}
            />
            {editable && selected && (
              <div className="note-image-controls">
                <IconButton className="note-image-preview" label={t('media.viewImage')} onClick={() => setPreview(true)}>
                  <Maximize size={16} />
                </IconButton>
                <button
                  type="button"
                  className="note-image-resize"
                  aria-label={t('media.resizeImage')}
                  title={t('media.resizeImage')}
                  onPointerDown={startResize}
                  onPointerMove={(event) => resize(event)}
                  onPointerUp={(event) => resize(event, true)}
                  onPointerCancel={cancelResize}
                  onLostPointerCapture={cancelResize}
                  onKeyDown={(event) => {
                    if ((event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') || !picture.current || !block.current) return
                    event.preventDefault()
                    const step = event.key === 'ArrowLeft' ? -16 : 16
                    const previous = picture.current.offsetWidth
                    const width = widthWithinBlock(previous + step, block.current.clientWidth)
                    if (width !== previous) updateAttributes({ width })
                  }}
                />
              </div>
            )}
          </div>
        ) : (
          <div className="attachment-loading" onClick={editable ? selectImage : undefined}>
            {error ? <ImageOff size={20} /> : <LoaderCircle className="spin" size={20} />}
            {error || t('media.loadingImage')}
          </div>
        )}
      </div>
      {preview && url && (
        <ImageViewer url={url} name={node.attrs.alt || t('media.imageFileDefault')} onClose={() => setPreview(false)} />
      )}
    </NodeViewWrapper>
  )
}

export const LocalImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (element) => {
          const src = element.getAttribute('src') || ''
          return attachmentIdFrom(src) ? null : src
        },
      },
      attachmentId: {
        default: null,
        rendered: false,
        parseHTML: (element) => attachmentIdFrom(element.getAttribute('src') || '') || element.getAttribute('attachmentid'),
      },
      width: { default: null, parseHTML: (element) => imageWidth(element.getAttribute('width')) ?? null },
    }
  },
  addNodeView() {
    return ReactNodeViewRenderer(ImageView)
  },
  renderHTML({ node, HTMLAttributes }) {
    const src = node.attrs.attachmentId ? `attachments/${node.attrs.attachmentId}` : HTMLAttributes.src
    return this.parent?.({ node, HTMLAttributes: { ...HTMLAttributes, src } }) ?? ['img', HTMLAttributes]
  },
  parseMarkdown(token, helpers) {
    const attachmentId = attachmentIdFrom(String(token.href || '').trim())
    if (attachmentId) return helpers.createNode('image', { attachmentId, alt: token.text || '', src: null })
    return this.parent?.(token, helpers) ?? []
  },
  renderMarkdown(node, helpers, context) {
    const attrs = node.attrs?.attachmentId
      ? { ...node.attrs, alt: node.attrs.alt || i18n.t('media.imageAlt'), src: `attachments/${node.attrs.attachmentId}` }
      : node.attrs
    const width = imageWidth(attrs?.width)
    if (width && attrs?.src) {
      const title = attrs.title ? ` title="${escapeAttribute(attrs.title)}"` : ''
      return `<img src="${escapeAttribute(attrs.src)}" alt="${escapeAttribute(attrs.alt || '')}" width="${width}"${title}>`
    }
    return this.parent?.({ ...node, attrs }, helpers, context) ?? ''
  },
}).configure({ allowBase64: false })
