import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CheckCheck,
  CheckCircle2,
  Folder,
  MoreHorizontal,
  NotebookPen,
  Plus,
  RefreshCw,
  Settings as SettingsIcon,
  Star,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react'
import { useNavPillMotion } from './navigation-motion'
import { IconButton } from './ui'
import type { SyncState } from './sync'
import type { Module, RecordSummary, Session } from './types'

export type WorkspaceCounts = {
  all: number
  starred: number
  done: number
  trash: number
  byFolder: Map<string, number>
}

export function Sidebar({
  open,
  module,
  filter,
  folders,
  folderKey,
  counts,
  session,
  sync,
  syncLabel,
  onClose,
  onSelectFilter,
  onEditFolder,
  onOpenSettings,
  onSyncNow,
}: {
  open: boolean
  module: Module
  filter: string
  folders: RecordSummary[]
  folderKey: string
  counts: WorkspaceCounts
  session: Session | null
  sync: SyncState
  syncLabel: string
  onClose: () => void
  onSelectFilter: (id: string) => void
  onEditFolder: (folder: RecordSummary | 'new') => void
  onOpenSettings: () => void
  onSyncNow: () => void
}) {
  const { t } = useTranslation()
  const navRef = useRef<HTMLElement>(null)
  useNavPillMotion(navRef, `${module}:${filter}:${folderKey}`)

  return (
    <aside className={'sidebar ' + (open ? 'open' : '')}>
      <div className="brand">
        <span className="brand-icon">
          <StickyNote size={23} />
        </span>
        <span>{t('app.name')}</span>
        <IconButton className="drawer-close" label={t('nav.collapseSidebar')} onClick={onClose}>
          <X size={20} />
        </IconButton>
      </div>

      <nav ref={navRef} aria-label={t('nav.sidebarAria')}>
        <span className="nav-active-pill" aria-hidden="true" />
        <button
          className={'nav-row ' + (filter === 'all' ? 'selected' : '')}
          aria-current={filter === 'all' || undefined}
          onClick={() => onSelectFilter('all')}
        >
          {module === 'note' ? <NotebookPen /> : <CheckCircle2 />}
          <span>{t(module === 'note' ? 'nav.allNotes' : 'nav.allTodos')}</span>
          <small>{counts.all}</small>
        </button>
        {module === 'note' ? (
          <button
            className={'nav-row ' + (filter === 'starred' ? 'selected' : '')}
            aria-current={filter === 'starred' || undefined}
            onClick={() => onSelectFilter('starred')}
          >
            <Star />
            <span>{t('nav.starred')}</span>
            <small>{counts.starred}</small>
          </button>
        ) : (
          <button
            className={'nav-row ' + (filter === 'done' ? 'selected' : '')}
            aria-current={filter === 'done' || undefined}
            onClick={() => onSelectFilter('done')}
          >
            <CheckCheck />
            <span>{t('nav.done')}</span>
            <small>{counts.done}</small>
          </button>
        )}
        <button
          className={'nav-row ' + (filter === 'trash' ? 'selected' : '')}
          aria-current={filter === 'trash' || undefined}
          onClick={() => onSelectFilter('trash')}
        >
          <Trash2 />
          <span>{t('nav.trash')}</span>
          <small>{counts.trash}</small>
        </button>
        <div className="folder-heading">
          <span>{t('nav.folders')}</span>
          <IconButton label={t('nav.newFolder')} onClick={() => onEditFolder('new')}>
            <Plus size={16} />
          </IconButton>
        </div>
        <button
          className={'nav-row ' + (filter === '' ? 'selected' : '')}
          aria-current={filter === '' || undefined}
          onClick={() => onSelectFilter('')}
        >
          <Folder className="accent" />
          <span>{t('common.default')}</span>
          <small>{counts.byFolder.get('') ?? 0}</small>
        </button>
        {folders.map((f) => (
          <div className="folder-row" key={f.id}>
            <button
              className={'nav-row ' + (filter === f.id ? 'selected' : '')}
              aria-current={filter === f.id || undefined}
              onClick={() => onSelectFilter(f.id)}
            >
              <Folder style={{ color: f.value.color }} />
              <span>{f.value.name}</span>
              <small>{counts.byFolder.get(f.id) ?? 0}</small>
            </button>
            <button
              className="folder-edit"
              aria-label={t('nav.editFolderAria', { name: f.value.name })}
              onClick={() => onEditFolder(f)}
            >
              <MoreHorizontal size={16} />
            </button>
          </div>
        ))}
      </nav>

      <div className="sidebar-bottom">
        <button className="account-button" onClick={onOpenSettings}>
          <span className="avatar">
            {session?.user.username.slice(0, 1).toUpperCase() || 'Y'}
          </span>
          <span className="account-copy">
            {session?.user.username || t('common.localSpace')}
            <small>
              {session && <span className={'status-dot ' + sync.status} />}
              {syncLabel}
            </small>
          </span>
          {!session && <SettingsIcon size={18} />}
        </button>
        {session && (
          <IconButton label={t('nav.syncNow')} onClick={onSyncNow}>
            <RefreshCw size={16} className={sync.status === 'syncing' ? 'spin' : ''} />
          </IconButton>
        )}
      </div>
    </aside>
  )
}
