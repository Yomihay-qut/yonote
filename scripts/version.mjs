import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

// Stage every change in memory so malformed manifests fail before the first write.
export function syncVersion(directory, { set, ref = '' } = {}) {
  const read = (path) => readFileSync(resolve(directory, path), 'utf8')
  const pending = new Map()
  const pkg = 'web/package.json'
  const version = set ?? JSON.parse(read(pkg)).version
  if (typeof version !== 'string' || !stable.test(version)) {
    throw new Error(`Expected X.Y.Z, got ${version}`)
  }

  function manifest(path, fields) {
    const source = read(path)
    const json = JSON.parse(source)
    let changed = false
    for (const item of fields(json)) {
      if (typeof item?.version !== 'string') throw new Error(`Missing version in ${path}`)
      if (item.version !== version) {
        item.version = version
        changed = true
      }
    }
    if (changed) {
      const eol = source.includes('\r\n') ? '\r\n' : '\n'
      pending.set(path, JSON.stringify(json, null, 2).replaceAll('\n', eol) + eol)
    }
  }
  manifest(pkg, (json) => [json])
  manifest('web/package-lock.json', (json) => [json, json.packages?.['']])
  manifest('desktop/src-tauri/tauri.conf.json', (json) => [json])

  const cargo = 'desktop/src-tauri/Cargo.toml'
  const source = read(cargo)
  const field = /(^\[package\][^\[]*?^version\s*=\s*")[^"]+(")/m
  if (!field.test(source)) throw new Error(`Missing [package] version in ${cargo}`)
  const updated = source.replace(field, (_, start, end) => start + version + end)
  if (updated !== source) pending.set(cargo, updated)
  const server = 'server/VERSION'
  if (read(server).trim() !== version) pending.set(server, version + '\n')

  if (ref.startsWith('refs/tags/v')) {
    if (ref !== 'refs/tags/v' + version) throw new Error(`Expected tag v${version}, got ${ref}`)
    const heading = read('CHANGELOG.md').match(/^## \[v([^\]]+)\] - \d{4}-\d{2}-\d{2}\r?$/m)
    if (heading?.[1] !== version) throw new Error(`Add v${version} at the top of CHANGELOG.md`)
  }
  if (set !== undefined) {
    for (const [path, contents] of pending) writeFileSync(resolve(directory, path), contents)
  } else if (pending.size) {
    const files = [...pending.keys()].join(', ')
    throw new Error(`Expected ${version} in ${files}. Run node scripts/version.mjs set ${version}`)
  }
  return version
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, value, ...extra] = process.argv.slice(2)
  try {
    if (extra.length || !['set', 'check'].includes(command) ||
        (command === 'set' ? !value : value !== undefined && !value.startsWith('v'))) {
      throw new Error('Usage: node scripts/version.mjs set X.Y.Z | check [vX.Y.Z]')
    }
    const options = command === 'set'
      ? { set: value }
      : { ref: value ? 'refs/tags/' + value : process.env.GITHUB_REF }
    console.log('Yonote ' + syncVersion(root, options))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
