import i18n, { translateServerError } from './i18n'
import { advanceCursor, applyPull, applyReceipt, markChunkInFlight, type NoteDB } from './store'
import type { Outbox, RecordData, Receipt, Session } from './types'

type SyncPushResponse = {
  receipts: Receipt[]
  nextCursor?: number
  hasOtherChanges?: boolean
}

// Validate the entire batch before clearing any local draft. Position is not
// an identity: a reordered or missing receipt must never acknowledge a neighbor.
function matchReceipts(chunk: Outbox[], receipts: Receipt[]) {
  if (!Array.isArray(receipts) || receipts.length !== chunk.length) throw Error(i18n.t('sync.invalidReceipt'))
  const byOp = new Map(receipts.map((receipt) => [receipt.opId, receipt]))
  return chunk.map((sent) => {
    const receipt = byOp.get(sent.opId)
    const version = receipt?.record?.version ?? receipt?.version
    if (
      !receipt ||
      (receipt.id !== undefined && receipt.id !== sent.id) ||
      (receipt.record && (receipt.record.id !== sent.id || receipt.record.kind !== sent.record.kind)) ||
      (!receipt.record && (!receipt.id || receipt.serverMerged || receipt.purged)) ||
      version === undefined || !Number.isSafeInteger(version) || version < 1
    ) {
      throw Error(i18n.t('sync.invalidReceipt'))
    }
    return { sent, receipt }
  })
}

const MAX_BATCH_COUNT = 50
const MAX_BATCH_BYTES = 2 * 1024 * 1024
const FOCUS_COOLDOWN_MS = 15_000
const LOCK_RETRY_MS = 1_500

async function withCrossTabLock(name: string, fn: () => Promise<void>): Promise<'ran' | 'busy'> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as Navigator & {
        locks?: {
          request: <T>(
            name: string,
            options: { ifAvailable?: boolean },
            cb: (lock: unknown | null) => Promise<T>,
          ) => Promise<T>
        }
      }).locks
    : undefined
  if (!locks?.request) {
    await fn()
    return 'ran'
  }
  return locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) return 'busy'
    await fn()
    return 'ran'
  })
}

async function blobSha256(blob: Blob): Promise<string | null> {
  try {
    if (!globalThis.crypto?.subtle?.digest || typeof blob.arrayBuffer !== 'function') return null
    const digest = await globalThis.crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

function chunkOutbox(items: Outbox[]): Outbox[][] {
  const chunks: Outbox[][] = []
  let current: Outbox[] = []
  let bytes = 0
  for (const item of items) {
    const est = JSON.stringify(item.record).length + 128
    if (current.length > 0 && (current.length >= MAX_BATCH_COUNT || bytes + est > MAX_BATCH_BYTES)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += est
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export async function api<T>(session: Session, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', 'Bearer ' + session.token)
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json')
  const res = await fetch(session.base + path, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(60000),
  })
  if (!res.ok) {
    let message = i18n.t('sync.serverRequestFailed', { status: res.status })
    try {
      const serverMsg = (await res.json()).error
      if (serverMsg) message = translateServerError(String(serverMsg))
    } catch {}
    throw Error(message)
  }
  return res.json()
}
export type SyncState = {
  status: 'local' | 'syncing' | 'synced' | 'offline' | 'error'
  message: string
  last?: string
}
export class SyncEngine {
  private running = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private retries = 0
  private lastSyncedAt = 0
  private requestedDueAt = 0
  private hasRemainingOutbox = false
  private channel: BroadcastChannel | null = null
  constructor(
    public db: NoteDB,
    public session: Session | null,
    public report: (s: SyncState) => void,
  ) {}
  start() {
    this.stopped = false
    window.addEventListener('online', this.online)
    window.addEventListener('focus', this.onFocus)
    if (typeof BroadcastChannel !== 'undefined' && !this.channel) {
      try {
        this.channel = new BroadcastChannel('yonote-sync:' + this.db.name)
        this.channel.onmessage = (ev) => {
          if (ev.data?.type === 'synced' && typeof ev.data.at === 'number') {
            this.lastSyncedAt = Math.max(this.lastSyncedAt, ev.data.at)
          }
        }
      } catch {
        this.channel = null
      }
    }
    this.schedule(100)
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    window.removeEventListener('online', this.online)
    window.removeEventListener('focus', this.onFocus)
    this.channel?.close()
    this.channel = null
  }
  private online = () => this.schedule(100)
  private onFocus = () => {
    if (this.stopped) return
    if (Date.now() - this.lastSyncedAt >= FOCUS_COOLDOWN_MS) {
      this.schedule(100)
      return
    }
    void Promise.all([
      this.db.outbox.count(),
      this.db.attachments.where('uploaded').equals(0).count(),
    ])
      .then(([pending, files]) => {
        if (!this.stopped && (pending > 0 || files > 0)) this.schedule(100)
      })
      .catch(() => {})
  }
  schedule(ms = 650) {
    if (this.stopped) return
    if (this.running) {
      this.requestedDueAt = Date.now() + ms
      return
    }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.run(), ms)
  }
  private async sendChunk(chunk: Outbox[]): Promise<boolean> {
    const cursor = Number((await this.db.meta.get('cursor'))?.value || 0)
    const prevByOp = await markChunkInFlight(this.db, chunk)
    const res = await api<SyncPushResponse>(this.session!, '/api/sync', {
      method: 'POST',
      body: JSON.stringify({
        mutations: chunk.map((sent) => {
          const prevOpIds = prevByOp.get(sent.opId)
          return {
            opId: sent.opId,
            base: sent.base,
            ...(prevOpIds?.length ? { prevOpIds } : {}),
            record: sent.record,
          }
        }),
        cursor,
        compact: true,
      }),
    })
    if (this.stopped) return false
    for (const { sent, receipt } of matchReceipts(chunk, res.receipts)) {
      await applyReceipt(this.db, sent, receipt)
    }
    if (res.hasOtherChanges === false && res.nextCursor !== undefined &&
        Number.isSafeInteger(res.nextCursor) && res.nextCursor >= cursor) {
      await advanceCursor(this.db, res.nextCursor)
      return true
    }
    return false
  }
  async run() {
    if (this.running || this.stopped) return
    if (!this.session) {
      this.report({ status: 'local', message: i18n.t('sync.savedLocally') })
      return
    }
    if (!navigator.onLine) {
      this.report({ status: 'offline', message: i18n.t('sync.offlineQueued') })
      this.schedule(10000)
      return
    }
    this.running = true
    this.requestedDueAt = 0
    this.hasRemainingOutbox = false
    let deferredByLock = false
    try {
      const outcome = await withCrossTabLock('yonote-sync:' + this.db.name, async () => {
        if (this.stopped) return
        this.report({ status: 'syncing', message: i18n.t('sync.syncing') })
        await this.syncOnce()
      })
      if (outcome === 'busy') {
        deferredByLock = true
      }
    } catch (e) {
      this.retries++
      this.report({
        status: navigator.onLine ? 'error' : 'offline',
        message: e instanceof Error ? translateServerError(e.message) : i18n.t('sync.retryLater'),
      })
    } finally {
      this.running = false
      if (!this.stopped) {
        const delay = deferredByLock
          ? LOCK_RETRY_MS
          : this.retries
            ? Math.min(60000, 2000 * 2 ** this.retries)
            : this.requestedDueAt > 0
              ? Math.max(100, this.requestedDueAt - Date.now())
              : this.hasRemainingOutbox
                ? 1000
                : 60000
        this.requestedDueAt = 0
        this.schedule(delay)
      }
    }
  }

  // Work on one snapshot. Edits made during upload stay queued for the next
  // debounced run, and active folders always arrive ahead of their members.
  private async pushOutbox(): Promise<boolean> {
    const batch = await this.db.outbox.toArray()
    const isActiveFolder = (a: Outbox) => a.record.kind === 'folder' && !a.record.deletedAt
    const groups = [
      ...chunkOutbox(batch.filter(isActiveFolder)),
      ...chunkOutbox(batch.filter((a) => !isActiveFolder(a))),
    ]
    let canSkipPull = false
    let failure: unknown
    for (const chunk of groups) {
      if (this.stopped) return false
      try {
        canSkipPull = await this.sendChunk(chunk)
      } catch (error) {
        if (chunk.length === 1) {
          failure ??= error
          continue
        }
        // Retry separately so one rejected note doesn't block the others.
        for (const item of chunk) {
          if (this.stopped) return false
          try {
            canSkipPull = await this.sendChunk([item])
          } catch (itemError) {
            failure ??= itemError
          }
        }
      }
    }
    if (failure) throw failure
    return canSkipPull
  }

  private async uploadAttachments(session: Session) {
    let outgoingError: unknown
    const attachments = await this.db.attachments.where('uploaded').equals(0).toArray()
    for (const a of attachments) {
      if (this.stopped) return
      if (!a.blob) continue
      const record = await this.db.records.get(a.noteId)
      if (!record || record.dirty || record.deletedAt) continue
      try {
        const hash = a.hash && /^[0-9a-f]{64}$/i.test(a.hash) ? a.hash.toLowerCase() : await blobSha256(a.blob)
        if (hash) {
          try {
            const check = await api<{ exists?: boolean; hash?: string }>(
              session,
              '/api/attachments/check',
              {
                method: 'POST',
                body: JSON.stringify({ id: a.id, noteId: a.noteId, hash, filename: a.name }),
              },
            )
            if (this.stopped) return
            if (check.exists === true) {
              await this.db.attachments.update(a.id, { uploaded: 1, hash: check.hash || hash })
              continue
            }
          } catch {
            // Older server or transient check failure: fall through to standard multipart upload.
          }
        }
        const form = new FormData()
        form.set('file', a.blob, a.name)
        form.set('id', a.id)
        form.set('noteId', a.noteId)
        const res = await api<{ hash: string }>(session, '/api/attachments', {
          method: 'POST',
          body: form,
        })
        if (this.stopped) return
        await this.db.attachments.update(a.id, { uploaded: 1, hash: res.hash })
      } catch (e) {
        outgoingError ??= e
      }
    }
    if (outgoingError) throw outgoingError
  }

  private async pullChanges(session: Session) {
    // The network cursor always moves forward. The durable cursor waits for
    // any unacknowledged write that prevented us from applying a remote row.
    let more = true
    let cursor = Number((await this.db.meta.get('cursor'))?.value || 0)
    let persistCursor = true
    while (more) {
      if (this.stopped) return
      const res = await api<{ records: RecordData[]; cursor: number; more: boolean }>(
        session,
        '/api/changes?cursor=' + cursor,
      )
      if (this.stopped) return
      if (!Number.isSafeInteger(res.cursor) || res.cursor < cursor || (res.more && res.cursor === cursor)) {
        throw Error(i18n.t('sync.invalidReceipt'))
      }
      persistCursor = await applyPull(this.db, res.records, res.cursor, persistCursor)
      cursor = res.cursor
      more = res.more
    }
  }

  private async syncOnce() {
    if (!this.session) return
    let failure: unknown
    let canSkipPull = false
    try {
      canSkipPull = await this.pushOutbox()
    } catch (error) {
      failure = error
    }
    if (this.stopped) return
    try {
      await this.uploadAttachments(this.session)
    } catch (error) {
      failure ??= error
    }
    // Keep receiving other-device edits even if one upload failed.
    if (!this.stopped && (!canSkipPull || failure)) await this.pullChanges(this.session)
    if (this.stopped) return
    if (failure) throw failure
    this.retries = 0
    const pending = await this.db.outbox.count()
    this.hasRemainingOutbox = pending > 0
    if (!pending) {
      this.lastSyncedAt = Date.now()
      try {
        this.channel?.postMessage({ type: 'synced', at: this.lastSyncedAt })
      } catch {}
    }
    this.report(
      pending
        ? { status: 'syncing', message: i18n.t('sync.partialSynced') }
        : { status: 'synced', message: i18n.t('sync.allSynced'), last: new Date().toISOString() },
    )
  }
}
