import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyPull, applyReceipt, dbName, deleteFolder, initialize, markChunkInFlight, NoteDB, purgeLocalRecord, save, searchRecordIds } from './store'
import type { Doc, RecordData, Session } from './types'

const opened: NoteDB[] = []
function database(suffix = '') {
  const db = new NoteDB('test-yonote-' + crypto.randomUUID() + suffix)
  opened.push(db)
  return db
}
const timestamp = '2026-11-17T10:00:00.000Z'
function record(id = 'note-one', version = 1, title = '服务器记录'): RecordData {
  return {
    id,
    kind: 'note',
    version,
    updatedAt: timestamp,
    deletedAt: null,
    value: { title, plainText: title, folderId: '' },
  }
}
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.delete()))
})

describe('durable outbox acknowledgement', () => {
  it('keeps the original editing base when a merge arrives while another local edit is queued', async () => {
    const db = database()
    const id = 'merge-in-flight'
    await applyPull(db, [record(id, 5, 'original')], 5)
    await save(db, id, 'note', { title: 'phone' })
    const sent = (await db.outbox.get(id))!
    await markChunkInFlight(db, [sent])
    await save(db, id, 'note', { title: 'phone again' })
    await applyReceipt(db, sent, { opId: sent.opId, serverMerged: true, record: record(id, 7, 'desktop + phone') })
    await save(db, id, 'note', { title: 'phone final' })
    expect(await db.outbox.get(id)).toMatchObject({ base: 5, record: { value: { title: 'phone final' } } })
    expect((await db.records.get(id))?.unackedOpIds).toBeUndefined()
  })

  it('does not promote buffered text to a merged version the editor has not seen', async () => {
    const db = database()
    const id = 'merged-while-typing'
    await applyPull(db, [record(id, 5, 'original')], 5)
    await save(db, id, 'note', { title: 'phone' })
    const sent = (await db.outbox.get(id))!
    await applyReceipt(db, sent, { opId: sent.opId, serverMerged: true, record: record(id, 7, 'desktop + phone') })
    expect(await db.records.get(id)).toMatchObject({ dirty: 0, version: 7, value: { title: 'desktop + phone' } })
    await save(db, id, 'note', { title: 'still typing' }, undefined, 5)
    expect((await db.outbox.get(id))?.base).toBe(5)
  })

  it('retains edits made while an earlier revision is in flight and rebases the queued mutation', async () => {
    const db = database()
    await applyPull(db, [record('note-one', 7, '原始内容')], 7)
    await save(db, 'note-one', 'note', { title: '正在上传的版本' })
    const inFlight = (await db.outbox.get('note-one'))!
    expect(inFlight.base).toBe(7)
    await save(db, 'note-one', 'note', { title: '上传期间继续写', plainText: '第二次本机编辑' })
    const newer = (await db.outbox.get('note-one'))!
    expect(newer.opId).not.toBe(inFlight.opId)
    await applyReceipt(db, inFlight, {
      opId: inFlight.opId,
      record: record('note-one', 11, '正在上传的版本'),
    })
    const local = (await db.records.get('note-one'))!
    const next = (await db.outbox.get('note-one'))!
    expect(local.value.title).toBe('上传期间继续写')
    expect(local.value.plainText).toBe('第二次本机编辑')
    expect(await searchRecordIds(db, 'note', '第二次')).toEqual(['note-one'])
    expect(local.dirty).toBe(1)
    expect(local.version).toBe(11)
    expect(local.rev).toBe(newer.rev)
    expect(next.base).toBe(11)
    expect(next.opId).not.toBe(inFlight.opId)
    expect(next.opId).not.toBe(newer.opId)
    expect(next.record.value.title).toBe('上传期间继续写')
    expect(next.record.version).toBe(11)
    await applyReceipt(db, next, {
      opId: next.opId,
      record: record('note-one', 12, '上传期间继续写'),
    })
    expect((await db.records.get('note-one'))?.dirty).toBe(0)
    expect(await db.outbox.get('note-one')).toBeUndefined()
  })

  it('clears only the exact acknowledged operation and stores a conflict copy as an independent clean note', async () => {
    const db = database()
    await save(db, 'note-one', 'note', { title: '本机内容' })
    const sent = (await db.outbox.get('note-one'))!
    const conflict = record('conflict-copy', 8, '另一设备内容（冲突副本）')
    await applyReceipt(db, sent, {
      opId: sent.opId,
      record: record('note-one', 9, '本机内容'),
      conflict,
    })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.records.get('note-one')).toMatchObject({
      version: 9,
      dirty: 0,
      value: { title: '本机内容' },
    })
    expect(await db.records.get('conflict-copy')).toMatchObject({ ...conflict, dirty: 0 })
    expect(await searchRecordIds(db, 'note', '冲突副本')).toEqual(['conflict-copy'])
    await save(db, 'conflict-copy', 'note', { title: '手动合并后' })
    expect((await db.records.get('note-one'))?.value.title).toBe('本机内容')
    expect((await db.outbox.get('conflict-copy'))?.base).toBe(8)
  })
})

describe('incremental pull', () => {
  it('keeps pending local changes, ignores older snapshots and advances the cursor', async () => {
    const db = database()
    await applyPull(db, [record('dirty-note', 5, '旧正文'), record('clean-note', 7, '较新正文')], 7)
    await save(db, 'dirty-note', 'note', { title: '离线编辑', plainText: '离线编辑正文' })
    const outbox = await db.outbox.get('dirty-note')
    await applyPull(
      db,
      [
        record('dirty-note', 10, '远端编辑'),
        record('clean-note', 4, '过时正文'),
        record('new-note', 11, '新备忘'),
      ],
      11,
    )
    expect(await db.records.get('dirty-note')).toMatchObject({
      version: 5,
      dirty: 1,
      value: { title: '离线编辑', plainText: '离线编辑正文' },
    })
    expect(await db.outbox.get('dirty-note')).toEqual(outbox)
    expect(await db.records.get('clean-note')).toMatchObject({
      version: 7,
      value: { title: '较新正文' },
    })
    expect(await db.records.get('new-note')).toMatchObject({ version: 11, dirty: 0 })
    expect((await db.meta.get('cursor'))?.value).toBe(11)
  })

  it('commits pulled rows and their cursor atomically, rolling back a malformed batch', async () => {
    const db = database()
    await applyPull(db, [record('kept-note', 3, '已有备忘')], 3)
    const invalid = { ...record('invalid-note', 5), id: undefined } as unknown as RecordData
    await expect(applyPull(db, [record('new-note', 4), invalid], 5)).rejects.toBeDefined()
    expect(await db.records.get('new-note')).toBeUndefined()
    expect(await db.search.get('new-note')).toBeUndefined()
    expect((await db.records.get('kept-note'))?.version).toBe(3)
    expect((await db.meta.get('cursor'))?.value).toBe(3)
  })
})

describe('workspace and folder isolation', () => {
  it('separates records and outboxes by server and account namespace', async () => {
    function session(base: string, id: string): Session {
      return {
        base,
        token: 'unused',
        user: { id, username: id, admin: false, quota: 2 * 1024 ** 3, used: 0, disabled: false },
      }
    }
    const a = session('https://a.example', 'alice'),
      b = session('https://a.example', 'bob'),
      c = session('https://b.example', 'alice')
    expect(new Set([dbName(a), dbName(b), dbName(c), dbName(null)]).size).toBe(4)
    const prefix = 'isolation-' + crypto.randomUUID()
    const alice = new NoteDB(prefix + dbName(a)),
      bob = new NoteDB(prefix + dbName(b))
    opened.push(alice, bob)
    await save(alice, 'same-id', 'note', { title: 'Alice 私人内容' })
    await save(bob, 'same-id', 'note', { title: 'Bob 私人内容' })
    expect((await alice.records.get('same-id'))?.value.title).toBe('Alice 私人内容')
    expect((await bob.records.get('same-id'))?.value.title).toBe('Bob 私人内容')
    await alice.outbox.clear()
    expect(await bob.outbox.count()).toBe(1)
  })

  it('seeds separate local folder systems once and leaves cloud workspaces empty until pull', async () => {
    const local = database(),
      cloud = database()
    await initialize(local, true)
    await initialize(local, true)
    const folders = await local.records.where('kind').equals('folder').toArray()
    const noteFolders = folders.filter((f) => f.value.module === 'note'),
      todoFolders = folders.filter((f) => f.value.module === 'todo')
    expect(noteFolders.map((f) => f.value.name).sort()).toEqual(['个人', '工作', '购物'].sort())
    expect(todoFolders.map((f) => f.value.name).sort()).toEqual(['个人', '工作', '购物'].sort())
    expect(new Set(folders.map((f) => f.id)).size).toBe(6)
    expect(await local.records.count()).toBe(6)
    expect(await local.records.where('kind').equals('note').count()).toBe(0)
    await initialize(cloud, false)
    expect(await cloud.records.count()).toBe(0)
    expect(await cloud.outbox.count()).toBe(0)
    expect((await cloud.meta.get('initialized'))?.value).toBe(true)
  })

  it('deleting a note folder moves only its notes to Default and leaves a same-named todo folder intact', async () => {
    const db = database()
    await initialize(db, true)
    const folders = await db.records.where('kind').equals('folder').toArray()
    const noteFolder = folders.find((f) => f.value.module === 'note' && f.value.name === '工作')!
    const todoFolder = folders.find((f) => f.value.module === 'todo' && f.value.name === '工作')!
    await save(db, 'work-note', 'note', { title: '工作备忘', folderId: noteFolder.id })
    await save(db, 'work-todo', 'todo', { title: '工作待办', folderId: todoFolder.id, done: false })
    await deleteFolder(db, noteFolder.id)
    expect((await db.records.get(noteFolder.id))?.deletedAt).toBeTruthy()
    expect((await db.records.get(todoFolder.id))?.deletedAt).toBeNull()
    expect((await db.records.get('work-note'))?.value.folderId).toBe('')
    expect((await db.records.get('work-todo'))?.value.folderId).toBe(todoFolder.id)
    expect((await db.outbox.get('work-note'))?.record.value.folderId).toBe('')
  })
})

describe('content-hash deduplication and compact receipts', () => {
  it('skips outbox on unchanged save and clears dirty state when reverted to synced content', async () => {
    const db = database()
    await applyPull(db, [record('hash-note', 5, '原始标题')], 5)
    // Saving identical content does not enqueue anything.
    await save(db, 'hash-note', 'note', { title: '原始标题', plainText: '原始标题' })
    expect(await db.outbox.get('hash-note')).toBeUndefined()
    expect((await db.records.get('hash-note'))?.dirty).toBe(0)

    // Edit creates outbox entry; reverting back to exact synced content clears outbox & dirty.
    await save(db, 'hash-note', 'note', { title: '临时改一下', plainText: '临时改一下' })
    expect(await db.outbox.get('hash-note')).toBeDefined()
    expect((await db.records.get('hash-note'))?.dirty).toBe(1)

    await save(db, 'hash-note', 'note', { title: '原始标题', plainText: '原始标题' })
    expect(await db.outbox.get('hash-note')).toBeUndefined()
    expect((await db.records.get('hash-note'))?.dirty).toBe(0)
  })

  it('applies compact receipts without full record bodies and persists ownAckedVersion floor', async () => {
    const db = database()
    await save(db, 'compact-note', 'note', { title: '精简回执测试' })
    const sent = (await db.outbox.get('compact-note'))!
    await applyReceipt(db, sent, {
      opId: sent.opId,
      id: 'compact-note',
      version: 20,
      updatedAt: timestamp,
    })
    const local = (await db.records.get('compact-note'))!
    expect(local.dirty).toBe(0)
    expect(local.version).toBe(20)
    expect(local.ownAckedVersion).toBe(20)
    expect(local.syncedHash).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)

    // Even if a stale baseVersion (e.g. 5) is passed, persisted ownAckedVersion floor keeps base >= 20.
    await save(db, 'compact-note', 'note', { title: '继续编辑' }, undefined, 5)
    expect((await db.outbox.get('compact-note'))?.base).toBe(20)
  })

  it('prevents self-conflict when user backspaces back to syncedHash while an edit is in flight', async () => {
    const db = database()
    await applyPull(db, [record('note-backspace', 1332, '7.')], 1332)
    await save(db, 'note-backspace', 'note', { title: '7.12.11', plainText: '7.12.11' })
    const inFlight = (await db.outbox.get('note-backspace'))!
    await markChunkInFlight(db, [inFlight])

    // While v1333 is in flight, user backspaces back to '7.' (same hash as v1332).
    // Because inFlight is unacked, save() must NOT clear outbox/dirty.
    await save(db, 'note-backspace', 'note', { title: '7.', plainText: '7.' })
    expect(await db.outbox.get('note-backspace')).toBeDefined()
    expect((await db.records.get('note-backspace'))?.dirty).toBe(1)

    // Server acks the earlier in-flight edit as v1333 (compact receipt).
    await applyReceipt(db, inFlight, {
      opId: inFlight.opId,
      id: 'note-backspace',
      version: 1333,
      updatedAt: timestamp,
    })
    const afterAck = (await db.records.get('note-backspace'))!
    const queued = (await db.outbox.get('note-backspace'))!
    expect(afterAck.version).toBe(1333)
    expect(afterAck.ownAckedVersion).toBe(1333)
    expect(afterAck.dirty).toBe(1)
    expect(queued.base).toBe(1333)

    // Subsequent edit before the second sync flushes still carries base >= 1333.
    await save(db, 'note-backspace', 'note', { title: '7.微调26.1', plainText: '7.微调26.1' }, undefined, 1332)
    expect((await db.outbox.get('note-backspace'))?.base).toBe(1333)
  })

  it('advances version and re-queues dirty state when receipt arrives with empty outbox and diverging local content', async () => {
    const db = database()
    await applyPull(db, [record('note-orphan', 10, 'base')], 10)
    await save(db, 'note-orphan', 'note', { title: 'in-flight edit', plainText: 'in-flight edit' })
    const sent = (await db.outbox.get('note-orphan'))!
    // Simulate outbox having been cleared prematurely while local state diverged.
    await db.outbox.delete('note-orphan')
    await db.records.update('note-orphan', {
      dirty: 0,
      value: { title: 'reverted local', plainText: 'reverted local', folderId: '' },
    })

    await applyReceipt(db, sent, {
      opId: sent.opId,
      id: 'note-orphan',
      version: 11,
      updatedAt: timestamp,
    })

    const local = (await db.records.get('note-orphan'))!
    const requeued = (await db.outbox.get('note-orphan'))!
    expect(local.version).toBe(11)
    expect(local.ownAckedVersion).toBe(11)
    expect(local.dirty).toBe(1)
    expect(local.value.title).toBe('reverted local')
    expect(requeued.base).toBe(11)
    expect(requeued.record.value.title).toBe('reverted local')
  })
})


describe('local search projection', () => {
  it.each([1, 2])('upgrades a v%i database across pages with full text, trash and todo memos', async (version) => {
    const db = database()
    const old = new Dexie(db.name)
    old.version(1).stores({
      records: 'id,kind,dirty,updatedAt', outbox: 'id,opId',
      attachments: 'id,noteId,uploaded', meta: 'key',
    })
    if (version === 2) old.version(2).stores({ summaries: 'id,kind,updatedAt' })
    const notes = Array.from({ length: 35 }, (_, i) => ({
      ...record(String(i)), dirty: 0, rev: 1, deletedAt: timestamp,
      value: { title: '旧记录', plainText: '文'.repeat(161) + '尾', content: { type: 'doc' } },
    }))
    await old.table('records').bulkPut([...notes, {
      ...record('todo'), kind: 'todo', dirty: 1, rev: 2, value: { title: '待办', note: 'Memo 尾' },
    }])
    old.close()
    expect(await searchRecordIds(db, 'note', '尾')).toHaveLength(35)
    expect(await searchRecordIds(db, 'todo', 'memo 尾')).toEqual(['todo'])
    expect(await db.search.get('0')).toEqual({ id: '0', kind: 'note', text: '旧记录 ' + '文'.repeat(161) + '尾 ' })
    expect((await db.records.get('0'))?.deletedAt).toBe(timestamp)
    if (version === 1) expect(await db.summaries.count()).toBe(36)
  })

  it('replaces projected text on save, acknowledgement and pull', async () => {
    const db = database()
    await save(db, 'one', 'note', { plainText: 'a'.repeat(300) + '尾' })
    expect((await db.summaries.get('one'))?.value.plainText).toHaveLength(160)
    expect(await searchRecordIds(db, 'note', '尾')).toEqual(['one'])
    const sent = (await db.outbox.get('one'))!
    await applyReceipt(db, sent, { opId: sent.opId, record: record('one', 2, '回执') })
    expect(await searchRecordIds(db, 'note', '尾')).toEqual([])
    expect(await searchRecordIds(db, 'note', '回执')).toEqual(['one'])
    await applyPull(db, [record('one', 3, '远端')], 3)
    expect(await searchRecordIds(db, 'note', '回执')).toEqual([])
    expect(await searchRecordIds(db, 'note', '远端')).toEqual(['one'])
  })
})

describe('permanent local deletion', () => {
  it('skips scanning other documents when the note owns no attachments', async () => {
    const db = database()
    await save(db, 'one', 'note', { title: 'only' })
    const scan = vi.spyOn(db.records, 'where')
    await purgeLocalRecord(db, 'one')
    expect(scan).not.toHaveBeenCalled()
    expect(await db.records.count()).toBe(0)
    expect(await db.search.count()).toBe(0)
    expect(await db.summaries.count()).toBe(0)
    expect(await db.outbox.count()).toBe(0)
  })

  it('rehomes exact node references, preferring uploadable notes and preserving trash and conflict copies', async () => {
    const db = database()
    const ids = ['shared', 'shared-long', 'trash-only', 'dirty-only', 'text-only', 'other-node', 'gone']
    const image = (id: string): Doc => ({ type: 'image', attrs: { attachmentId: id } })
    const doc = (...children: Doc[]): Doc => ({ type: 'doc', content: [{ type: 'blockquote', content: children }] })
    await save(db, 'deleted', 'note', { content: doc(...ids.map(image)) }, timestamp)
    await db.attachments.bulkPut(ids.map((id) => ({ id, noteId: 'deleted', mime: 'x', name: id, size: 42, uploaded: 0 })))
    await save(db, 'a-trash', 'note', { content: doc(image('trash-only'), image('dirty-only'), image('shared-long')) }, timestamp)
    await save(db, 'b-dirty', 'note', { content: doc(image('dirty-only'), image('shared-long')) })
    const clean = record('z-conflict', 7)
    clean.value.content = doc({ type: 'attachment', attrs: { attachmentId: 'shared-long' } },
      { type: 'text', text: 'text-only shared' }, { type: 'paragraph', attrs: { attachmentId: 'other-node' } })
    await applyPull(db, [clean, { ...record('purged'), value: { purged: true, content: doc(image('gone')) } }], 7)
    await purgeLocalRecord(db, 'deleted')
    const owners = (await db.attachments.toArray()).map(({ id, noteId, uploaded, size }) => [id, noteId, uploaded, size])
    expect(owners).toEqual([
      ['dirty-only', 'b-dirty', 0, 42], ['shared-long', 'z-conflict', 0, 42], ['trash-only', 'a-trash', 0, 42],
    ])
    expect(await db.records.get('deleted')).toBeUndefined()
    expect(await db.search.get('deleted')).toBeUndefined()
  })

  it('rolls back deletion when attachment reassignment fails', async () => {
    const db = database()
    await save(db, 'old', 'note', { title: 'draft' })
    await save(db, 'new', 'note', { content: { type: 'image', attrs: { attachmentId: 'photo' } } })
    await db.attachments.put({ id: 'photo', noteId: 'old', mime: 'image/png', name: '', size: 1, uploaded: 0 })
    db.attachments.hook('updating', () => { throw Error('write failed') })
    await expect(purgeLocalRecord(db, 'old')).rejects.toThrow('write failed')
    for (const table of [db.records, db.summaries, db.search, db.outbox]) expect(await table.get('old')).toBeDefined()
    expect((await db.attachments.get('photo'))?.noteId).toBe('old')
  })
})
