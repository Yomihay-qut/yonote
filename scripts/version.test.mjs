import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { syncVersion } from './version.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'yonote-version-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const path of ['web', 'server', 'desktop/src-tauri']) {
    mkdirSync(join(dir, path), { recursive: true })
  }
  const put = (file, value) => writeFileSync(join(dir, file), value)
  const read = (file) => readFileSync(join(dir, file), 'utf8')
  const base = { version: '1.2.3' }
  put('web/package.json', JSON.stringify(base))
  put('web/package-lock.json', JSON.stringify({ ...base, packages: { '': base, lib: base } }))
  put('server/VERSION', '1.2.3\r\n')
  put('desktop/src-tauri/tauri.conf.json', JSON.stringify(base))
  put('desktop/src-tauri/Cargo.toml', '[package]\nversion = "1.2.3"\n[dependencies]\nlib = "1.2.3"\n')
  put('CHANGELOG.md', '## [v1.2.3] - 2026-12-05\r\n')
  return { run: (options) => syncVersion(dir, options), put, read }
}

test('branch and PR builds keep the product version, public tags must match the changelog', (t) => {
  const { run, put } = fixture(t)
  for (const ref of ['refs/heads/main', 'refs/pull/4/merge', 'refs/tags/v1.2.3']) {
    assert.equal(run({ ref }), '1.2.3')
  }
  assert.throws(() => run({ ref: 'refs/tags/v1.2.4' }), /Expected tag/)
  put('CHANGELOG.md', '## [v1.2.4] - 2026-12-14\n## [v1.2.3] - 2026-12-05\n')
  assert.throws(() => run({ ref: 'refs/tags/v1.2.3' }), /CHANGELOG/)
})

test('set synchronizes product fields only and check reports drift without rewriting files', (t) => {
  const { run, put, read } = fixture(t)
  put('server/VERSION', '0.1.0')
  assert.throws(() => run(), /server\/VERSION/)
  assert.equal(read('server/VERSION'), '0.1.0')
  run({ set: '2.0.10' })
  assert.equal(run(), '2.0.10')
  const lock = JSON.parse(read('web/package-lock.json'))
  assert.equal(lock.version, '2.0.10')
  assert.equal(lock.packages[''].version, '2.0.10')
  assert.equal(lock.packages.lib.version, '1.2.3')
  assert.match(read('desktop/src-tauri/Cargo.toml'), /lib = "1.2.3"/)
  assert.equal(JSON.parse(read('desktop/src-tauri/tauri.conf.json')).version, '2.0.10')
  assert.equal(read('server/VERSION').trim(), '2.0.10')
})

test('rejects malformed versions and incomplete manifests before writing', (t) => {
  const { run, put, read } = fixture(t)
  for (const set of ['v1.0.0', 'main', '1.02.0', '1.0', '1.0.0-beta']) {
    assert.throws(() => run({ set }), /X.Y.Z/)
  }
  put('desktop/src-tauri/Cargo.toml', '[package]\n[dependencies]\nversion = "1.2.3"')
  assert.throws(() => run({ set: '2.0.0' }), /Cargo.toml/)
  assert.equal(JSON.parse(read('web/package.json')).version, '1.2.3')
})
