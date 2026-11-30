import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v7 as uuid } from 'uuid'
import { ColorDot, Modal, type ModalHandle } from './ui'
import type { Module, RecordSummary, Value } from './types'

const FOLDER_COLORS = ['#e5bd42', '#e6839a', '#79b8d2', '#82c7a5', '#bd9cf3']

export function FolderModal({
  folder,
  module,
  onSave,
  onRequestDelete,
  onClose,
}: {
  folder: RecordSummary | 'new'
  module: Module
  onSave: (id: string, patch: Partial<Value>) => Promise<void>
  onRequestDelete: (id: string, dismiss: () => void) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const dialog = useRef<ModalHandle>(null)
  const [name, setName] = useState(() => (folder === 'new' ? '' : folder.value.name || ''))
  const [color, setColor] = useState(() => (folder === 'new' ? '#e5bd42' : folder.value.color || '#e5bd42'))

  return (
    <Modal
      ref={dialog}
      title={t(folder === 'new' ? 'folders.newTitle' : 'folders.editTitle')}
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!name.trim()) return
          const id = folder === 'new' ? uuid() : folder.id
          await onSave(id, {
            name: name.trim(),
            module,
            color,
            sort: folder === 'new' ? Date.now() : folder.value.sort,
          })
          dialog.current?.dismiss()
        }}
      >
        <label className="form-field">
          {t('folders.nameLabel')}
          <input
            autoFocus
            required
            maxLength={50}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('folders.namePlaceholder')}
          />
        </label>
        <div className="color-options">
          {FOLDER_COLORS.map((c) => (
            <ColorDot
              key={c}
              color={c}
              label={t('folders.colorAria', { color: c })}
              selected={color === c}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
        <div className="button-row">
          {folder !== 'new' && (
            <button
              type="button"
              className="text-danger secondary"
              onClick={() => onRequestDelete(folder.id, () => dialog.current?.dismiss())}
            >
              {t('folders.deleteButton')}
            </button>
          )}
          <button className="primary" type="submit">
            {t('common.save')}
          </button>
        </div>
      </form>
    </Modal>
  )
}
