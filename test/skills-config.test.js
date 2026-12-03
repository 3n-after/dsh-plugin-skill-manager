/**
 * The persisted config document.
 *
 * These tests drive the store directly. The point is not that JSON can be
 * written, but that concurrent processes, corrupt files and partial patches all
 * converge on exactly one document that no reader ever sees half-written.
 */

import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import {
  ConfigStore,
  DEFAULT_CONFIG,
  appendAudit,
  auditPath,
  configPath,
  dataDir,
  dshHome,
} from '../lib/config-store.js'
import { tempDir } from './helpers.js'

test('a missing document reads as the defaults', async (t) => {
  const home = await tempDir(t)
  const store = new ConfigStore({ home: join(home, 'plugin') })
  const config = await store.read()
  assert.deepEqual(config, { ...DEFAULT_CONFIG })
  // Reading must not create anything.
  await assert.rejects(readdir(join(home, 'plugin')))
})

test('a corrupt document yields defaults instead of throwing', async (t) => {
  const home = await tempDir(t)
  const base = join(home, 'plugin')
  await writeFile(join(home, 'placeholder'), '')
  const store = new ConfigStore({ home: base })
  await store.update((current) => ({ ...current, enabled: false }))
  await writeFile(configPath(base), '{ this is not json', 'utf8')

  const fresh = new ConfigStore({ home: base })
  assert.deepEqual(await fresh.read(), { ...DEFAULT_CONFIG })
})

test('a partial patch keeps every other field', async (t) => {
  const home = await tempDir(t)
  const store = new ConfigStore({ home: join(home, 'plugin') })
  await store.update((current) => ({ ...current, injectMode: 'always', githubToken: 'abc' }))

  const next = await store.update((current) => ({ ...current, injectCatalog: true }))
  assert.equal(next.injectMode, 'always')
  assert.equal(next.githubToken, 'abc')
  assert.equal(next.injectCatalog, true)
  assert.equal(next.enabled, true)
})

test('the stored document is normalised, so a hostile patch cannot inject a field', async (t) => {
  const home = await tempDir(t)
  const store = new ConfigStore({ home: join(home, 'plugin') })
  const next = await store.update((current) => ({
    ...current,
    enabled: 'yes please',
    injectMode: 'sometimes',
    extraSkillDirs: 'not-an-array',
    __proto__: { polluted: true },
  }))

  assert.equal(next.enabled, DEFAULT_CONFIG.enabled)
  assert.equal(next.injectMode, DEFAULT_CONFIG.injectMode)
  assert.deepEqual(next.extraSkillDirs, DEFAULT_CONFIG.extraSkillDirs)
  assert.equal({}.polluted, undefined)
})

test('concurrent writers cannot lose an update', async (t) => {
  const home = await tempDir(t)
  const base = join(home, 'plugin')
  // Two independent stores stand in for two DSH windows.
  const a = new ConfigStore({ home: base })
  const b = new ConfigStore({ home: base })
  await a.read()
  await b.read()

  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      (index % 2 === 0 ? a : b).update((current) => ({
        ...current,
        extraSkillDirs: [...current.extraSkillDirs, `dir-${index}`],
      })),
    ),
  )

  const persisted = JSON.parse(await readFile(configPath(base), 'utf8'))
  assert.equal(persisted.extraSkillDirs.length, 12)
  assert.equal(new Set(persisted.extraSkillDirs).size, 12)
})

test('a reader never sees a half-written document', async (t) => {
  const home = await tempDir(t)
  const base = join(home, 'plugin')
  const writer = new ConfigStore({ home: base })
  const reader = new ConfigStore({ home: base })
  await writer.update((current) => current)

  let stop = false
  const writes = (async () => {
    for (let index = 0; index < 25 && !stop; index++) {
      await writer.update((current) => ({ ...current, installDir: `dir-${index}`.repeat(200) }))
    }
  })()
  const reads = (async () => {
    while (!stop) {
      reader.invalidate()
      const config = await reader.read()
      assert.equal(typeof config.installDir, 'string')
    }
  })()

  await writes
  stop = true
  await reads
})

test('no temporary file is left behind', async (t) => {
  const home = await tempDir(t)
  const base = join(home, 'plugin')
  const store = new ConfigStore({ home: base })
  await store.update((current) => ({ ...current, statsEnabled: false }))
  const entries = await readdir(base)
  assert.deepEqual(entries, ['config.json'])
})

test('the data directory follows SKILL_MANAGER_HOME and then ~/.dsh', () => {
  assert.equal(dataDir('/tmp/x'), '/tmp/x')
  assert.equal(dshHome({ DSH_HOME: '/tmp/dsh' }), '/tmp/dsh')
  assert.match(dshHome({}), /\.dsh$/)
  assert.match(configPath('/tmp/x'), /config\.json$/)
  assert.match(auditPath('/tmp/x'), /audit\.log$/)
})

test('the audit log appends one JSON line per action and never throws', async (t) => {
  const home = await tempDir(t)
  await appendAudit(home, { action: 'toggle', name: 'one' })
  await appendAudit(home, { action: 'toggle', name: 'two' })

  const lines = (await readFile(auditPath(home), 'utf8')).trim().split('\n')
  assert.equal(lines.length, 2)
  const first = JSON.parse(lines[0])
  assert.equal(first.action, 'toggle')
  assert.equal(first.name, 'one')
  assert.match(first.at, /^\d{4}-\d{2}-\d{2}T/)

  // A directory where the file should be is a write error the caller must not see.
  await appendAudit('/definitely/not/creatable', { action: 'ignored' })
})
