import { lazy, Suspense, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  applyLanguagePreference,
  readLanguagePreference,
  type LanguagePreference,
} from './i18n'
import {
  Check,
  CheckCheck,
  CheckCircle2,
  LayoutList,
  Menu,
  MoreHorizontal,
  NotebookPen,
  Plus,
  Search,
  Settings as SettingsIcon,
  StickyNote,
  Trash2,
  X,
  ArchiveRestore,
  LayoutGrid,
  CalendarDays,
} from 'lucide-react'
const loadEditor = () => import('./editor')
const NoteEditor = lazy(() => loadEditor().then((m) => ({ default: m.NoteEditor })))
import { AttachmentContext } from './media'
import {
  createRecord,
  dbName,
  deleteFolder,
  initialize,
  NoteDB,
  purgeLocalRecord,
  searchRecordIds,
  save,
  sessionRead,
} from './store'
import { api, SyncEngine, type SyncState } from './sync'
const Settings = lazy(() => import('./settings/Settings'))
const HistoryPanel = lazy(() => import('./HistoryPanel'))
const SharePanel = lazy(() => import('./SharePanel'))
import { TodoEditor } from './TodoEditor'
import { Sidebar } from './Sidebar'
import { FolderModal } from './FolderModal'
import { persisted, useAppearancePreferences, useWebBackGuard } from './workspace-hooks'
import { RecordList } from './RecordList'
import { ContextSheet } from './ContextSheet'
import { useChromeSelectionGuard, useEvent, useGlassContact, useMediaQuery, usePreventSelection } from './interaction'
import { SegmentedControl } from './SegmentedControl'
import { FluidPopover } from './FluidPopover'
import { FolderPicker } from './ChoiceMenu'
import { useDrawerMotion, useNoteMotion } from './navigation-motion'
import { hideKeyboard, useAppViewport } from './input-motion'
import { measureCard, recordElement, type CardOrigin } from './motion'
import { sortRecords, moveRecord, type Placement, type SortOrder } from './list-model'
import { flushEdits } from './buffered-save'
import { Capacitor } from '@capacitor/core'
import { registerBackHandler, installNativeNavigation } from './native'
import { Confirm, Empty, IconButton, SearchField } from './ui'
import { useContentMotion } from './content-motion'
import type { LocalRecord, Module, Session, Value, RecordSummary } from './types'

const emptySummaries: RecordSummary[] = []
export default function App() {
  const { t, i18n: i18nInst } = useTranslation()
  const activeLocale = i18nInst.resolvedLanguage || i18nInst.language
  const modules = useMemo(
    () => [
      { value: 'note' as const, label: t('modules.note') },
      { value: 'todo' as const, label: t('modules.todo') },
    ],
    [t],
  )
  const [session, setSession] = useState<Session | null>(sessionRead)
  const { theme, setTheme, accent, setAccent, motion, setMotion } = useAppearancePreferences()
  const [language, setLanguageState] = useState<LanguagePreference>(() => readLanguagePreference())
  const setLanguage = useEvent((next: LanguagePreference) => {
    setLanguageState(next)
    applyLanguagePreference(next)
  })
  const [module, setModule] = useState<Module>('note'),
    [filter, setFilter] = useState('all'),
    [search, setSearch] = useState(''),
    [selected, setSelected] = useState<string | null>(null),
    [openingId, setOpeningId] = useState<string | null>(null),
    [mobileOpen, setMobileOpen] = useState(false),
    [drawer, setDrawer] = useState(false),
    [settings, setSettings] = useState(false),
    [history, setHistory] = useState(false),
    [share, setShare] = useState(false),
    [folderModal, setFolderModal] = useState<RecordSummary | 'new' | null>(null),
    [toast, setToast] = useState(''),
    [confirm, setConfirm] = useState<{
      title: string
      text: string
      action: string
      run: () => void
    } | null>(null),
    [sort, setSort] = useState<string>(() => persisted('sort', 'updated')),
    [selecting, setSelecting] = useState(false),
    [checked, setChecked] = useState<Set<string>>(new Set()),
    [menu, setMenu] = useState(false),
    [view, setView] = useState<'list' | 'grid'>(() => persisted('view', 'list')),
    [grouped, setGrouped] = useState<boolean>(() => persisted('grouped', false)),
    [contextId, setContextId] = useState<string | null>(null),
    [sync, setSync] = useState<SyncState>({
      status: session ? 'syncing' : 'local',
      message: t('common.opening'),
    }),
    [ready, setReady] = useState(false),
    [initialSyncSettled, setInitialSyncSettled] = useState(!session),
    [showLoading, setShowLoading] = useState(false)
  const db = useMemo(() => new NoteDB(dbName(session)), [session?.user.id, session?.base])
  const engine = useRef<SyncEngine | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useChromeSelectionGuard()
  usePreventSelection(listRef)
  const detailRef = useRef<HTMLDivElement>(null)
  const listMenuId = useId()
  const listMenuAnchor = useRef<HTMLButtonElement>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  useAppViewport(shellRef)
  const compact = useMediaQuery('(max-width: 1150px)')
  const narrow = useMediaQuery('(max-width: 700px)')
  const captureList = useContentMotion(listRef, `${db.name}\0${module}\0${filter}`)
  const captureDetail = useContentMotion(detailRef, `${db.name}\0${module}\0${selected ?? ''}`)
  const editorOrigin = useRef<CardOrigin | null>(null)
  const contextOrigin = useRef<CardOrigin | null>(null)
  const navigationRequest = useRef(0)
  const loadedSelection = useRef<{ space: string; record: LocalRecord } | null>(null)
  const closeEditor = useEvent(async () => {
    const request = ++navigationRequest.current
    try {
      await flushEdits()
      engine.current?.schedule(100)
      if (request !== navigationRequest.current) return false
      await hideKeyboard()
      if (request !== navigationRequest.current) return false
      setOpeningId(null)
      setMobileOpen(false)
      return true
    } catch {
      return false
    }
  })
  const drawerActive = useDrawerMotion(drawer, setDrawer, shellRef)
  const editorActive = useNoteMotion(mobileOpen, selected, shellRef, editorOrigin, closeEditor)
  const displayed = useRef<{ space: string; record: LocalRecord } | null>(null)
  const overview = useLiveQuery(
    async () => ({ space: db.name, rows: await db.summaries.toArray() }),
    [db],
  )
  const listLoaded = overview?.space === db.name
  const rows = listLoaded ? overview.rows : emptySummaries
  const waitingInitialSync =
    !!session && !initialSyncSettled && listLoaded && rows.length === 0 && sync.status === 'syncing'
  const listPending = !ready || !listLoaded || waitingInitialSync
  useEffect(() => {
    if (!listPending) {
      setShowLoading(false)
      return
    }
    const timer = setTimeout(() => setShowLoading(true), 180)
    return () => clearTimeout(timer)
  }, [listPending])
  const query = useDeferredValue(search.trim().toLocaleLowerCase())
  const found = useLiveQuery(
    async () => ({
      space: db.name,
      module,
      query,
      ids: new Set(query ? await searchRecordIds(db, module, query) : []),
    }),
    [db, module, query],
  )
  const selectedRecord = useLiveQuery(
    async () => ({ space: db.name, id: selected, record: selected ? await db.records.get(selected) : undefined }),
    [db, selected],
  )
  const activeRecord = selectedRecord?.space === db.name && selectedRecord.id === selected
    ? selectedRecord.record
    : loadedSelection.current?.space === db.name ? loadedSelection.current.record : undefined
  const current =
    activeRecord?.id === selected &&
    activeRecord?.kind === module &&
    !activeRecord.deletedAt &&
    !activeRecord.value.purged
      ? activeRecord
      : undefined
  if (current) displayed.current = { space: db.name, record: current }
  const displayRecord = current || (editorActive && displayed.current?.space === db.name &&
    displayed.current.record.kind === module && displayed.current.record.id === selected
    ? displayed.current.record : undefined)
  useLayoutEffect(() => {
    if (current && openingId === current.id) {
      setMobileOpen(true)
      setOpeningId(null)
    }
  }, [current?.id, openingId])
  const loadedContext = useLiveQuery(
    async () => ({
      space: db.name,
      record: contextId ? await db.records.get(contextId) : undefined,
    }),
    [db, contextId],
  )
  const contextValue = loadedContext?.space === db.name ? loadedContext.record : undefined
  const contextRecord =
    contextValue?.id === contextId && contextValue?.kind === module ? contextValue : undefined
  const folderKey = rows
    .filter((r) => r.kind === 'folder')
    .map((r) => r.id + ':' + r.rev + ':' + r.version)
    .join('|')
  useGlassContact(motion)
  const nativeBack = useEvent(() => {
    if (drawer && compact) {
      setDrawer(false)
      return true
    } else if (mobileOpen && narrow) {
      void closeEditor()
      return true
    } else if (selecting) {
      setSelecting(false)
      setChecked(new Set())
      return true
    }
    return false
  })
  useEffect(() => {
    const remove = installNativeNavigation()
    const removeBack = registerBackHandler('page', nativeBack)
    return () => {
      remove()
      removeBack()
    }
  }, [])

  const touchBrowser = useMediaQuery('(pointer: coarse)')
  const webBackGuarded =
    !Capacitor.isNativePlatform() &&
    (narrow || touchBrowser) &&
    ((mobileOpen && narrow) ||
      (drawer && compact) ||
      settings ||
      history ||
      share ||
      !!folderModal ||
      !!contextId ||
      selecting)
  useWebBackGuard(webBackGuarded)

  useEffect(() => {
    const flush = () => {
      void flushEdits()
        .then(() => engine.current?.schedule(100))
        .catch(() => {})
    }
    const hidden = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', hidden)
    const idle = window.requestIdleCallback
      ? window.requestIdleCallback(() => void loadEditor(), { timeout: 4000 })
      : setTimeout(() => void loadEditor(), 2000)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', hidden)
      if (window.cancelIdleCallback) window.cancelIdleCallback(idle)
      else clearTimeout(idle)
    }
  }, [])
  useEffect(() => {
    localStorage.setItem('view', JSON.stringify(view))
    localStorage.setItem('grouped', JSON.stringify(grouped))
  }, [view, grouped])
  const folders = useMemo(
    () =>
      rows
        .filter((r) => r.kind === 'folder' && !r.deletedAt && r.value.module === module)
        .sort((a, b) => (a.value.sort || 0) - (b.value.sort || 0)),
    [db, folderKey, module],
  )
  const folderNames = useMemo(
    () => new Map(folders.map((f) => [f.id, f.value.name || ''])),
    [folders],
  )
  const items = useMemo(() => rows.filter((r) => r.kind === module && !r.value.purged), [rows, module])
  const counts = useMemo(() => {
    const byFolder = new Map<string, number>()
    let all = 0, starred = 0, done = 0, trash = 0
    for (const record of items) {
      if (record.deletedAt) { trash++; continue }
      if (module === 'todo' && record.value.done) { done++; continue }
      all++
      if (record.value.starred) starred++
      const folder = record.value.folderId || ''
      byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1)
    }
    return { all, starred, done, trash, byFolder }
  }, [items, module])
  const notify = useEvent((s: string) => setToast(s))
  useEffect(() => {
    let live = true
    setReady(false)
    setInitialSyncSettled(!session)
    initialize(db, !session)
      .then(() => {
        if (live) {
          setReady(true)
          const se = new SyncEngine(db, session, (s) => {
            if (live) {
              setSync(s)
              if (s.status !== 'syncing') setInitialSyncSettled(true)
            }
          })
          engine.current = se
          se.start()
        }
      })
      .catch((e) => notify(t('common.openFailed', { message: e.message })))
    return () => {
      live = false
      engine.current?.stop()
      db.close()
    }
  }, [db])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(''), 2100)
    return () => clearTimeout(t)
  }, [toast])
  useEffect(() => {
    localStorage.setItem('sort', JSON.stringify(sort))
  }, [sort])
  function resetWorkspace() {
    setFilter('all')
    setSelected(null)
    setOpeningId(null)
    setMobileOpen(false)
    setHistory(false)
    setShare(false)
    setChecked(new Set())
    setSelecting(false)
    setContextId(null)
  }
  useEffect(() => { resetWorkspace() }, [db])
  useEffect(() => { if (!compact) setDrawer(false) }, [compact])

  async function switchModule(next: Module) {
    const request = ++navigationRequest.current
    if (next === module) return true
    await flushEdits()
    if (request !== navigationRequest.current) return false
    const direction = next === 'todo' ? 1 : -1
    captureList(direction)
    if (!narrow) captureDetail(direction)
    if (listRef.current) listRef.current.scrollTop = 0
    resetWorkspace()
    setModule(next)
    return true
  }
  const visible = useMemo(() => sortRecords(
    items.filter((r) => {
      if (query && (found?.space !== db.name || found.module !== module || found.query !== query || !found.ids.has(r.id))) return false
      if (r.kind !== module) return false
      if (filter === 'trash') return !!r.deletedAt
      if (r.deletedAt) return false
      if (filter === 'starred' && !r.value.starred) return false
      if (filter === 'done' && !r.value.done) return false
      if (module === 'todo' && filter !== 'done' && r.value.done) return false
      if (
        filter !== 'all' &&
        filter !== 'starred' &&
        filter !== 'done' &&
        filter !== 'trash' &&
        (r.value.folderId || '') !== filter
      )
        return false
      return true
    }),
    sort as SortOrder,
    activeLocale,
  ), [query, found, db.name, items, filter, module, sort, activeLocale])
  const label =
    filter === 'all'
      ? t(module === 'note' ? 'nav.allNotes' : 'nav.allTodos')
      : filter === 'starred'
        ? t('nav.starred')
        : filter === 'trash'
          ? t('nav.trash')
          : filter === 'done'
            ? t('nav.done')
            : filter === ''
              ? t('common.default')
              : folders.find((f) => f.id === filter)?.value.name || t('nav.allNotes')
  const update = useEvent(async function update(
    id: string,
    kind: LocalRecord['kind'],
    patch: Partial<Value>,
    deletedAt?: string | null,
    baseVersion?: number,
  ) {
    try {
      await save(db, id, kind, patch, deletedAt, baseVersion)
      const isTextEdit =
        deletedAt === undefined &&
        (patch.content !== undefined ||
          patch.plainText !== undefined ||
          patch.title !== undefined ||
          patch.note !== undefined)
      // Keep local IndexedDB saves instant, but wait for 10s of typing idle before pushing full note payloads to cloud.
      // Explicit actions (back/done/switch/background/pin/delete) sync immediately.
      engine.current?.schedule(isTextEdit ? 10000 : 650)
    } catch (e) {
      notify(t('common.saveFailedKeepPage', { message: (e as Error).message }))
      throw e
    }
  })
  async function add() {
    try {
      setHistory(false)
      setShare(false)
      setContextId(null)
      const request = ++navigationRequest.current
      if (module === 'note') await loadEditor()
      if (listRef.current) listRef.current.scrollTop = 0
      await flushEdits()
      const id = await createRecord(db, module, folders.some((f) => f.id === filter) ? filter : '')
      const record = await db.records.get(id)
      if (request !== navigationRequest.current) return
      if (record) loadedSelection.current = { space: db.name, record }
      const trigger = shellRef.current?.querySelector<HTMLElement>('.add-button')
      editorOrigin.current = trigger ? measureCard(trigger) : null
      if (!narrow) captureDetail()
      setSelected(id)
      setOpeningId(id)
      engine.current?.schedule()
    } catch (e) {
      notify((e as Error).message)
    }
  }
  const choose = useEvent(async function choose(id: string, customOrigin?: CardOrigin) {
    if (selecting) {
      setChecked((old) => {
        const n = new Set(old)
        n.has(id) ? n.delete(id) : n.add(id)
        return n
      })
      return
    }
    const request = ++navigationRequest.current
    let record: LocalRecord | undefined
    try {
      if (module === 'note') await loadEditor()
      record = await db.records.get(id)
    } catch (error) {
      notify(t('common.openFailed', { message: (error as Error).message }))
      return
    }
    if (request !== navigationRequest.current || !record || record.deletedAt || record.value.purged) return
    try {
      await flushEdits()
    } catch (error) {
      notify(t('common.saveFailedKeepPage', { message: (error as Error).message }))
      return
    }
    if (request !== navigationRequest.current) return
    loadedSelection.current = { space: db.name, record }
    if (id !== selected) engine.current?.schedule(150)
    setHistory(false)
    setShare(false)
    setContextId(null)
    const source = recordElement(id)
    editorOrigin.current = customOrigin || (source ? measureCard(source) : null)
    if (!narrow && id !== selected) captureDetail()
    setSelected(id)
    if (filter !== 'trash') setOpeningId(id)
  })
  async function nav(id: string) {
    const request = ++navigationRequest.current
    try {
      await flushEdits()
    } catch {
      return
    }
    if (request !== navigationRequest.current) return
    if (id !== filter) {
      captureList()
      if (!narrow && selected) captureDetail(-1)
      if (listRef.current) listRef.current.scrollTop = 0
    }
    setFilter(id)
    setSelected(null)
    setOpeningId(null)
    setMobileOpen(false)
    setDrawer(false)
    setSelecting(false)
    setChecked(new Set())
  }
  function editFolder(f: RecordSummary | 'new') {
    setFolderModal(f)
  }
  async function batch(action: 'trash' | 'restore' | 'move', folderId = '') {
    for (const id of checked) {
      const r = rows.find((r) => r.id === id)
      if (r)
        await update(
          id,
          r.kind,
          action === 'move' ? { folderId } : {},
          action === 'trash' ? new Date().toISOString() : action === 'restore' ? null : undefined,
        )
    }
    setSelecting(false)
    setChecked(new Set())
    notify(
      t(
        action === 'trash'
          ? 'list.movedToTrash'
          : action === 'restore'
            ? 'list.restored'
            : 'list.moved',
      ),
    )
  }
  async function purge(r: LocalRecord) {
    try {
      if (session) {
        await engine.current?.run()
        await api(session, '/api/records/' + r.id, { method: 'DELETE' })
      }
      await purgeLocalRecord(db, r.id)
      setSelected(null)
      engine.current?.schedule()
      notify(t('list.purged'))
    } catch (e) {
      notify((e as Error).message)
    }
  }
  const reorder = useEvent(async (source: string, target: string, placement: Placement) => {
    if (sort !== 'manual' || source === target || filter === 'trash') return false
    try {
      const changed = await db.transaction('rw', db.records, db.summaries, db.search, db.outbox, async () => {
        const items = sortRecords((await db.summaries.toArray()).filter((record) =>
          record.kind === module && !record.deletedAt && !record.value.purged), 'manual', activeLocale)
        const ordered = moveRecord(items, source, target, placement)
        if (ordered === items) return false
        for (const [index, record] of ordered.entries()) {
          if (record.value.sort !== index) await save(db, record.id, record.kind, { sort: index })
        }
        return true
      })
      if (changed) engine.current?.schedule()
      return changed
    } catch (error) {
      notify(t('list.sortSaveFailed', { message: (error as Error).message }))
      return false
    }
  })
  function connect(s: Session | null) {
    localStorage.setItem('yonote-session', JSON.stringify(s))
    setSession(s)
  }
  const openContext = useEvent((id: string) => {
    window.getSelection()?.removeAllRanges()
    const source = recordElement(id)
    contextOrigin.current = source ? measureCard(source) : null
    setContextId(id)
  })
  const toggleDone = useEvent((id: string) => {
    const r = rows.find((r) => r.id === id)
    if (r)
      void update(id, 'todo', {
        done: !r.value.done,
        doneAt: !r.value.done ? new Date().toISOString() : null,
      })
  })
  const restore = useEvent((id: string) => {
    const r = rows.find((r) => r.id === id)
    if (r) void update(id, r.kind, {}, null)
  })
  const confirmPurge = useEvent((id: string) => {
    const r = rows.find((r) => r.id === id)
    if (r)
      setConfirm({
        title: t('list.purgeConfirmTitle'),
        text: t('list.purgeConfirmText'),
        action: t('common.delete'),
        run: () => void purge(r),
      })
  })
  const syncLabel = {
    local: t('sync.localLabel'),
    synced: t('sync.syncedLabel'),
    syncing: t('sync.syncingLabel'),
    offline: t('sync.offlineLabel'),
    error: t('sync.errorLabel'),
  }[sync.status]
  const sortLabels: Record<SortOrder, string> = {
    updated: t('list.sortUpdated'),
    created: t('list.sortCreated'),
    title: t('list.sortTitle'),
    manual: t('list.sortManual'),
  }
  const localContext = useMemo(() => ({ db, session }), [db, session])
  return (
    <AttachmentContext.Provider value={localContext}>
      <div ref={shellRef} className={'app-shell ' + (mobileOpen ? 'mobile-editor-open ' : '') + (compact && drawerActive ? 'drawer-active' : '')}>
        {compact && drawerActive && (
          <button
            className="drawer-shade"
            aria-label={t('nav.collapseSidebar')}
            onClick={() => setDrawer(false)}
          />
        )}
        <Sidebar
          open={drawer}
          module={module}
          filter={filter}
          folders={folders}
          folderKey={folderKey}
          counts={counts}
          session={session}
          sync={sync}
          syncLabel={syncLabel}
          onClose={() => setDrawer(false)}
          onSelectFilter={(id) => void nav(id)}
          onEditFolder={editFolder}
          onOpenSettings={() => setSettings(true)}
          onSyncNow={() => void engine.current?.run()}
        />
        <main className="list-pane" inert={(mobileOpen && narrow) || (drawer && compact)}>
          <header className="list-top">
            <IconButton
              className="drawer-trigger"
              label={t('nav.expandSidebar')}
              expanded={drawer}
              onClick={() => setDrawer(true)}
            >
              <Menu size={21} />
            </IconButton>
            <SegmentedControl label={t('modules.switcherAria')} className="module-segments" value={module}
              options={modules} onChange={switchModule} />
            <div className="menu-anchor">
              <IconButton ref={listMenuAnchor} id={listMenuId + '-trigger'} popup={listMenuId}
                label={t('list.menuAria')} expanded={menu} onClick={() => setMenu(!menu)}>
                <MoreHorizontal size={24} />
              </IconButton>
              <FluidPopover anchor={listMenuAnchor} id={listMenuId} open={menu} onClose={() => setMenu(false)}>
                {module === 'note' && (
                  <button role="menuitem" onClick={() => setView(view === 'list' ? 'grid' : 'list')}>
                    {view === 'list' ? <LayoutGrid size={18} /> : <LayoutList size={18} />}
                    <span>{t(view === 'list' ? 'list.gridView' : 'list.listView')}</span>
                  </button>
                )}
                <button
                  role="menuitemcheckbox"
                  aria-checked={grouped}
                  onClick={() => {
                    setGrouped(!grouped)
                    if (!grouped && sort === 'manual') setSort('updated')
                  }}
                >
                  <CalendarDays size={18} />
                  <span>{t('list.groupByDate')}</span>
                  {grouped && <Check size={16} />}
                </button>
                <button role="menuitem" onClick={() => setSelecting(!selecting)}>
                  <CheckCheck size={17} />
                  {selecting ? t('list.doneSelecting') : t('list.multiSelect')}
                </button>
                <div className="sort-options" role="group" aria-label={t('list.sortLabel')}>
                  <span>{t('list.sortLabel')}</span>
                  {([
                    ['updated', sortLabels.updated],
                    ['created', sortLabels.created],
                    ['title', sortLabels.title],
                    ['manual', sortLabels.manual],
                  ] as const).map(([value, sortText]) => (
                    <button
                      key={value}
                      role="menuitemradio"
                      aria-checked={sort === value}
                      onClick={() => {
                        setSort(value)
                        if (value === 'manual') setGrouped(false)
                      }}
                    >
                      {sortText}
                      {sort === value && <Check size={15} />}
                    </button>
                  ))}
                </div>
                <button role="menuitem" onClick={() => setSettings(true)}>
                  <SettingsIcon size={17} />
                  {t('list.settingsAndAccount')}
                </button>
              </FluidPopover>
            </div>
          </header>
          <div className="list-heading">
            <h1>{label}</h1>
            <div className="list-subtitle">
              <span>
                {listPending
                  ? '\u00A0'
                  : t(module === 'note' ? 'list.noteCount' : 'list.todoCount', {
                      count: visible.length,
                    })}
              </span>
              <span role={session && sync.status !== 'synced' ? 'status' : undefined}>
                {session && sync.status !== 'synced' && sync.status !== 'local'
                  ? syncLabel
                  : filter === 'trash'
                    ? t('list.trashRetention')
                    : sortLabels[sort as SortOrder]}
              </span>
            </div>
          </div>
          <SearchField
            label={t(module === 'note' ? 'list.searchNotes' : 'list.searchTodos')}
            placeholder={t(module === 'note' ? 'list.searchNotes' : 'list.searchTodos')}
            value={search}
            onChange={setSearch}
          />
          {selecting && (
            <div className="bulk-bar">
              <button
                onClick={() =>
                  setChecked(
                    new Set(checked.size === visible.length ? [] : visible.map((r) => r.id)),
                  )
                }
              >
                {t('list.selectAll', { count: checked.size })}
              </button>
              <FolderPicker folders={folders} label={t('list.batchMoveAria')} placeholder={t('list.moveToPlaceholder')}
                disabled={!checked.size} onChange={(value) => void batch('move', value)} />
              <IconButton
                label={t(filter === 'trash' ? 'list.batchRestoreAria' : 'list.batchDeleteAria')}
                disabled={!checked.size}
                onClick={() => void batch(filter === 'trash' ? 'restore' : 'trash')}
              >
                {filter === 'trash' ? <ArchiveRestore size={18} /> : <Trash2 size={18} />}
              </IconButton>
              <IconButton
                label={t('list.doneSelecting')}
                onClick={() => {
                  setSelecting(false)
                  setChecked(new Set())
                }}
              >
                <X size={17} />
              </IconButton>
            </div>
          )}
          <div className="record-window">
          <div className="record-list" ref={listRef}>
            {listPending ? (
              showLoading ? (
                <div className="list-skeleton" aria-busy="true" aria-label={t('common.loading')}>
                  <div className="list-skeleton-card"><span /><span /></div>
                  <div className="list-skeleton-card"><span /><span /></div>
                  <div className="list-skeleton-card"><span /><span /></div>
                </div>
              ) : null
            ) : visible.length === 0 ? (
              <Empty
                icon={
                  search ? (
                    <Search size={28} />
                  ) : module === 'note' ? (
                    <NotebookPen size={28} />
                  ) : (
                    <CheckCircle2 size={28} />
                  )
                }
                title={
                  search
                    ? t('list.emptySearch')
                    : filter === 'trash'
                      ? t('list.emptyTrash')
                      : t(module === 'note' ? 'list.emptyNotes' : 'list.emptyTodos')
                }
                text=""
              />
            ) : (
              <RecordList
                records={visible}
                module={module}
                view={view}
                grouped={grouped}
                manual={sort === 'manual'}
                selecting={selecting}
                checked={checked}
                selected={selected}
                trash={filter === 'trash'}
                folderNames={folderNames}
                transitionKey={view}
                onOpen={choose}
                onContext={openContext}
                onDone={toggleDone}
                onRestore={restore}
                onPurge={confirmPurge}
                onReorder={reorder}
              />
            )}
          </div>
          </div>
          {filter !== 'trash' && (
            <div className="add-area">
              <button
                className="add-button"
                aria-label={t(module === 'note' ? 'list.newNote' : 'list.newTodo')}
                onClick={() => void add()}
              >
                <Plus size={30} />
              </button>
            </div>
          )}
        </main>
        <div className="detail-pane">
          <div className="detail-content" ref={detailRef}>
          <Suspense
            fallback={
              <div className="editor-skeleton">
                <div />
                <div />
                <div />
              </div>
            }
          >
            {displayRecord ? (
              module === 'note' ? (
                <NoteEditor
                  key={displayRecord.id}
                  record={displayRecord}
                  db={db}
                  connected={!!session}
                  onBack={closeEditor}
                  onUpdate={(patch, base) => update(displayRecord.id, 'note', patch, undefined, base)}
                  onDelete={() => {
                    void update(displayRecord.id, 'note', {}, new Date().toISOString())
                    setMobileOpen(false)
                    notify(t('list.movedToTrash'))
                  }}
                  onHistory={() => setHistory(true)}
                  onShare={() => setShare(true)}
                  folders={folders}
                  notify={notify}
                />
              ) : (
                <TodoEditor
                  key={displayRecord.id}
                  record={displayRecord}
                  folders={folders}
                  onBack={closeEditor}
                  onUpdate={(p, base) => update(displayRecord.id, 'todo', p, undefined, base)}
                  onDelete={() => {
                    void update(displayRecord.id, 'todo', {}, new Date().toISOString())
                    setMobileOpen(false)
                  }}
                />
              )
            ) : selected ? (
              <div className="editor-skeleton">
                <div />
                <div />
                <div />
              </div>
            ) : (
              <div className="desktop-welcome">
                <div className="welcome-art">
                  <div className="welcome-orbit" />
                  <StickyNote size={58} strokeWidth={1} />
                  <span className="welcome-spark">✦</span>
                </div>
                <h2>{t('app.name')}</h2>

                <button className="primary" onClick={() => void add()}>
                  <Plus size={17} />
                  {t(module === 'note' ? 'list.newNote' : 'list.newTodo')}
                </button>
              </div>
            )}
          </Suspense>
          </div>
        </div>
        <Suspense fallback={null}>
          {contextRecord && (
            <ContextSheet
              record={contextRecord}
              origin={contextOrigin.current}
              folders={folders}
              onClose={() => setContextId(null)}
              onSelect={() => {
                setSelecting(true)
                setChecked(new Set([contextRecord.id]))
              }}
              onUpdate={(patch) => void update(contextRecord.id, contextRecord.kind, patch)}
              onDelete={() =>
                void update(contextRecord.id, contextRecord.kind, {}, new Date().toISOString())
              }
            />
          )}
          {settings && (
            <Settings
              db={db}
              session={session}
              onSession={connect}
              onClose={() => setSettings(false)}
              notify={notify}
              theme={theme}
              setTheme={setTheme}
              accent={accent}
              setAccent={setAccent}
              motion={motion}
              setMotion={setMotion}
              language={language}
              setLanguage={setLanguage}
            />
          )}
          {history && current && (
            <HistoryPanel
              db={db}
              session={session}
              record={current}
              onClose={() => setHistory(false)}
              notify={notify}
              onRestored={() => engine.current?.schedule()}
            />
          )}
          {share && current && (
            <SharePanel
              session={session}
              record={current}
              onClose={() => setShare(false)}
              notify={notify}
            />
          )}
        </Suspense>
        {folderModal && (
          <FolderModal
            key={folderModal === 'new' ? 'new' : folderModal.id}
            folder={folderModal}
            module={module}
            onSave={(id, patch) => update(id, 'folder', patch)}
            onRequestDelete={(id, dismiss) =>
              setConfirm({
                title: t('folders.deleteConfirmTitle'),
                text: t('folders.deleteConfirmText'),
                action: t('folders.deleteButton'),
                run: () => {
                  void deleteFolder(db, id).then(() => engine.current?.schedule())
                  dismiss()
                  setFilter('all')
                },
              })
            }
            onClose={() => setFolderModal(null)}
          />
        )}
        {confirm && (
          <Confirm
            title={confirm.title}
            text={confirm.text}
            action={confirm.action}
            danger
            onConfirm={confirm.run}
            onClose={() => setConfirm(null)}
          />
        )}
        {toast && (
          <div className="toast glass" role="status">
            <CheckCircle2 size={17} />
            {toast}
          </div>
        )}
      </div>
    </AttachmentContext.Provider>
  )
}
