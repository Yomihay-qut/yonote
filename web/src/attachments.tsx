import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { useTranslation } from 'react-i18next'
import { Download, FileText, LoaderCircle } from 'lucide-react'
import i18n from './i18n'
import { useAttachment, formatBytes } from './media'
function FileView({ node, selected }: NodeViewProps) {
  const { t } = useTranslation()
  const { url, error } = useAttachment(node.attrs.attachmentId)
  const displayName = node.attrs.name || t('media.attachment')
  return (
    <NodeViewWrapper
      className={'file-attachment ' + (selected ? 'selected' : '')}
      contentEditable={false}
    >
      <span className="file-icon">
        <FileText size={22} />
      </span>
      <span>
        <strong>{displayName}</strong>
        <small>{error || formatBytes(Number(node.attrs.size) || 0)}</small>
      </span>
      {url ? (
        <a
          href={url}
          download={node.attrs.name}
          aria-label={t('media.downloadAria', { name: displayName })}
          onClick={async (e) => {
            e.preventDefault()
            try {
              const { downloadBlob } = await import('./export')
              await downloadBlob(await (await fetch(url)).blob(), displayName)
            } catch {}
          }}
        >
          <Download size={19} />
        </a>
      ) : (
        <LoaderCircle className="spin" size={18} />
      )}
    </NodeViewWrapper>
  )
}
export const FileAttachment = Node.create({
  name: 'attachment',
  group: 'block',
  atom: true,
  draggable: true,
  addAttributes() {
    return { attachmentId: { default: null }, name: { default: '' }, size: { default: 0 } }
  },
  parseHTML() {
    return [{ tag: 'div[data-attachment]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-attachment': '' }),
      HTMLAttributes.name || i18n.t('media.attachment'),
    ]
  },
  addNodeView() {
    return ReactNodeViewRenderer(FileView)
  },
  renderMarkdown(node) {
    const name = String(node.attrs?.name || i18n.t('media.attachment')).replace(/[\\[\]]/g, '\\$&')
    return '[' + name + '](attachments/' + node.attrs?.attachmentId + ')'
  },
})
