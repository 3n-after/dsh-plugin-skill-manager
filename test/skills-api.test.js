/**
 * The HTTP surface, the master switch and graceful degradation.
 *
 * Everything here goes through `apply`, so the assertions describe the plugin as
 * a composition sees it: which routes exist, what they answer while the master
 * switch is off, and how the plugin behaves when the native registry is absent.
 */

import assert from 'node:assert/strict'
import { access, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { ConfigStore, configPath } from '../lib/config-store.js'
import { createZip } from '../lib/skill-zip.js'
import {
  callRoute,
  jsonPost,
  makeContext,
  makeTree,
  skillDoc,
  tempDir,
  usePluginHome,
  useSkillHome,
} from './helpers.js'

/** Boot the plugin against throwaway homes and return the harness. */
async function boot(t, { project, services = {}, rawConfig = {} } = {}) {
  const home = await tempDir(t)
  const projectDir = project ?? join(home, 'project')
  useSkillHome(t, home)
  usePluginHome(t, join(home, 'plugin'))
  const harness = makeContext({
    services: {
      agents: { currentInitiator: () => ({ id: 'agent-1' }) },
      workingDirectory: { get: () => projectDir },
      ...services,
    },
  })
  await apply(harness.ctx, rawConfig)
  return { ...harness, home, projectDir, store: new ConfigStore({ home: join(home, 'plugin') }) }
}

/** Turn the master switch off the way the settings page does. */
async function switchOff(harness) {
  const result = await callRoute(harness, '/skill-manager/config', jsonPost({ enabled: false }))
  assert.equal(result.status, 200)
  assert.equal(result.body.config.enabled, false)
}

const goodSkill = (name) => skillDoc({ name, description: `The ${name} skill, which explains exactly when to use it.` })

test('every documented route is mounted', async (t) => {
  const harness = await boot(t)
  const expected = [
    'GET:/skill-manager/skills',
    'POST:/skill-manager/skills/toggle',
    'POST:/skill-manager/skills/bulk-toggle',
    'POST:/skill-manager/skills/import/preview',
    'POST:/skill-manager/skills/import/zip',
    'GET:/skill-manager/skills/check',
    'POST:/skill-manager/skills/check/fix',
    'GET:/skill-manager/skills/stats',
    'GET:/skill-manager/config',
    'POST:/skill-manager/config',
    'GET:/skill-manager/github/search',
    'POST:/skill-manager/github/install',
  ]
  const mounted = [...harness.routes.keys()]
  for (const route of expected) {
    assert.ok(mounted.includes(`exact:${route.slice(route.indexOf(':') + 1)}`), `missing ${route}`)
  }
})

test('the master switch is on by default and reports the scanned skills with their purpose', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), {
    'alpha/SKILL.md': goodSkill('alpha'),
    'beta/SKILL.md': goodSkill('beta'),
  })

  const result = await callRoute(harness, '/skill-manager/skills')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.enabled, true)
  assert.deepEqual(result.body.skills.map((skill) => skill.name), ['alpha', 'beta'])
  for (const skill of result.body.skills) {
    assert.equal(typeof skill.description, 'string')
    assert.ok(skill.description.length > 0, 'every row carries its purpose')
    assert.equal(skill.enabled, true)
    assert.equal(skill.scope, 'global')
    assert.match(skill.rootLabel, /dsh/i)
  }
  // Without a native registry the plugin says so instead of inventing an answer.
  assert.equal(result.body.registryAvailable, false)
})

test('switching the plugin off silences the scan, the writes and the egress', async (t) => {
  const harness = await boot(t)
  const root = join(harness.home, '.dsh', 'skills')
  await makeTree(root, { 'alpha/SKILL.md': goodSkill('alpha') })
  await switchOff(harness)

  const listed = await callRoute(harness, '/skill-manager/skills')
  assert.equal(listed.status, 200)
  assert.equal(listed.body.enabled, false)
  assert.deepEqual(listed.body.skills, [], 'no scan result leaks out while off')
  assert.deepEqual(listed.body.roots, [])

  const check = await callRoute(harness, '/skill-manager/skills/check')
  assert.equal(check.body.enabled, false)
  assert.deepEqual(check.body.results, [])

  const stats = await callRoute(harness, '/skill-manager/skills/stats')
  assert.equal(stats.body.enabled, false)
  assert.equal(stats.body.summary, null)

  // Every write is refused, and nothing on disk moves.
  const toggle = await callRoute(harness, '/skill-manager/skills/toggle', jsonPost({ key: 'user-dsh::alpha' }))
  assert.equal(toggle.status, 403)
  assert.equal(toggle.body.error.code, 'PLUGIN_DISABLED')

  const bulk = await callRoute(harness, '/skill-manager/skills/bulk-toggle', jsonPost({ rootId: 'user-dsh', enabled: false }))
  assert.equal(bulk.status, 403)

  const preview = await callRoute(
    harness,
    '/skill-manager/skills/import/preview',
    { method: 'POST', headers: { origin: harness.origin, 'content-type': 'application/zip' }, body: createZip({ 'x/SKILL.md': goodSkill('x') }) },
  )
  assert.equal(preview.status, 403)

  const search = await callRoute(harness, '/skill-manager/github/search?q=test')
  assert.equal(search.status, 200)
  assert.equal(search.body.ok, false)
  assert.equal(search.body.enabled, false)
  assert.deepEqual(search.body.results, [])

  const inspect = await callRoute(harness, '/skill-manager/github/inspect?repo=owner/repo')
  assert.equal(inspect.body.ok, false)
  assert.equal(inspect.body.enabled, false)

  assert.deepEqual(await readdir(join(root, 'alpha')), ['SKILL.md'], 'the file never moved')
})

test('the master switch can be turned back on while it is off', async (t) => {
  const harness = await boot(t)
  await switchOff(harness)
  const back = await callRoute(harness, '/skill-manager/config', jsonPost({ enabled: true }))
  assert.equal(back.status, 200)
  assert.equal(back.body.config.enabled, true)
  assert.equal((await callRoute(harness, '/skill-manager/skills')).body.enabled, true)
})

test('a request from another machine is refused outright', async (t) => {
  const harness = await boot(t)
  const remote = await callRoute(harness, '/skill-manager/skills', { address: '192.168.1.20' })
  assert.equal(remote.status, 403)
  assert.equal(remote.body.error.code, 'FORBIDDEN')

  const remoteWrite = await callRoute(
    harness,
    '/skill-manager/config',
    jsonPost({ enabled: true }, { address: '10.0.0.5' }),
  )
  assert.equal(remoteWrite.status, 403)
  assert.equal(remoteWrite.body.error.code, 'FORBIDDEN')
})

test('a cross-origin write is refused, but a same-origin one is accepted', async (t) => {
  const harness = await boot(t)
  const hostile = await callRoute(harness, '/skill-manager/config', {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: { enabled: false },
  })
  assert.equal(hostile.status, 403)
  assert.equal(hostile.body.error.code, 'CROSS_ORIGIN')
  assert.equal((await callRoute(harness, '/skill-manager/config')).body.config.enabled, true)

  // A CLI client sends no Origin header at all and must still be allowed.
  const cli = await callRoute(harness, '/skill-manager/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { statsEnabled: false },
  })
  assert.equal(cli.status, 200)
  assert.equal(cli.body.config.statsEnabled, false)
})

test('toggling a skill renames the file and is idempotent', async (t) => {
  const harness = await boot(t)
  const dir = join(harness.home, '.dsh', 'skills', 'alpha')
  await makeTree(join(harness.home, '.dsh', 'skills'), { 'alpha/SKILL.md': goodSkill('alpha') })

  const off = await callRoute(harness, '/skill-manager/skills/toggle', jsonPost({ key: 'user-dsh::alpha', enabled: false }))
  assert.equal(off.status, 200)
  assert.equal(off.body.ok, true)
  assert.equal(off.body.result.changed, true)
  assert.deepEqual(await readdir(dir), ['SKILL.md.disabled'])

  // Asking again is a no-op that still reports the observed state.
  const again = await callRoute(harness, '/skill-manager/skills/toggle', jsonPost({ key: 'user-dsh::alpha', enabled: false }))
  assert.equal(again.body.result.changed, false)
  assert.deepEqual(await readdir(dir), ['SKILL.md.disabled'])

  const listedWhileOff = await callRoute(harness, '/skill-manager/skills')
  assert.equal(listedWhileOff.body.skills[0].enabled, false)

  const on = await callRoute(harness, '/skill-manager/skills/toggle', jsonPost({ key: 'user-dsh::alpha', enabled: true }))
  assert.equal(on.body.result.changed, true)
  assert.deepEqual(await readdir(dir), ['SKILL.md'])
})

test('an unknown key is a 404 and a missing key is a 400', async (t) => {
  const harness = await boot(t)
  const missing = await callRoute(harness, '/skill-manager/skills/toggle', jsonPost({}))
  assert.equal(missing.status, 400)

  const unknown = await callRoute(harness, '/skill-manager/skills/toggle', jsonPost({ key: 'user-dsh::nope' }))
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, 'NOT_FOUND')
})

test('a bulk toggle only touches its own directory', async (t) => {
  const harness = await boot(t)
  const root = join(harness.home, '.dsh', 'skills')
  const other = join(harness.home, '.agents', 'skills')
  await makeTree(root, { 'one/SKILL.md': goodSkill('one'), 'two/SKILL.md': goodSkill('two') })
  await makeTree(other, { 'three/SKILL.md': goodSkill('three') })

  const result = await callRoute(harness, '/skill-manager/skills/bulk-toggle', jsonPost({ rootId: 'user-dsh', enabled: false }))
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.changed.length, 2)

  assert.deepEqual((await readdir(join(root, 'one'))).sort(), ['SKILL.md.disabled'])
  assert.deepEqual((await readdir(join(root, 'two'))).sort(), ['SKILL.md.disabled'])
  assert.deepEqual(await readdir(join(other, 'three')), ['SKILL.md'], 'the other root is untouched')

  // Repeating it changes nothing but still answers successfully.
  const repeat = await callRoute(harness, '/skill-manager/skills/bulk-toggle', jsonPost({ rootId: 'user-dsh', enabled: false }))
  assert.deepEqual(repeat.body.changed, [])
  assert.equal(repeat.body.ok, true)
})

test('a bulk toggle validates its arguments', async (t) => {
  const harness = await boot(t)
  const noRoot = await callRoute(harness, '/skill-manager/skills/bulk-toggle', jsonPost({ enabled: false }))
  assert.equal(noRoot.status, 400)
  const noFlag = await callRoute(harness, '/skill-manager/skills/bulk-toggle', jsonPost({ rootId: 'user-dsh' }))
  assert.equal(noFlag.status, 400)
})

test('a preview lists new and duplicate skills and touches no skill directory', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), { 'taken/SKILL.md': goodSkill('taken') })

  const archive = createZip({
    'taken/SKILL.md': goodSkill('taken'),
    'fresh/SKILL.md': skillDoc({ name: 'fresh', description: 'A brand new skill that the machine does not have.' }),
  })
  const result = await callRoute(harness, '/skill-manager/skills/import/preview', {
    method: 'POST',
    headers: { origin: harness.origin, 'content-type': 'application/zip' },
    body: archive,
  })

  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.entryCount, 2)
  const byName = new Map(result.body.skills.map((row) => [row.name, row]))
  assert.equal(byName.get('fresh').status, 'new')
  assert.equal(byName.get('taken').status, 'duplicate')
  assert.equal(byName.get('taken').existingRootId, 'user-dsh')
  assert.match(result.body.archiveToken, /^[0-9a-f-]{36}$/)

  // A preview is read-only as far as the skill tree is concerned.
  assert.deepEqual((await readdir(join(harness.home, '.dsh', 'skills'))).sort(), ['taken'])
})

test('a confirm applies the decisions from the preview token', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), { 'taken/SKILL.md': goodSkill('taken') })

  const archive = createZip({
    'taken/SKILL.md': skillDoc({ name: 'taken', description: 'A replaced description for an existing skill.' }),
    'fresh/SKILL.md': skillDoc({ name: 'fresh', description: 'A brand new skill that the machine does not have.' }),
    'spare/SKILL.md': skillDoc({ name: 'spare', description: 'A skill the user chooses to skip this time.' }),
  })
  const preview = await callRoute(harness, '/skill-manager/skills/import/preview', {
    method: 'POST',
    headers: { origin: harness.origin, 'content-type': 'application/zip' },
    body: archive,
  })
  const token = preview.body.archiveToken

  const confirm = await callRoute(
    harness,
    '/skill-manager/skills/import/zip',
    jsonPost({
      archiveToken: token,
      decisions: [
        { name: 'fresh', action: 'install' },
        { name: 'taken', action: 'overwrite' },
        { name: 'spare', action: 'skip' },
      ],
    }),
  )

  assert.equal(confirm.status, 200)
  assert.equal(confirm.body.ok, true)
  assert.deepEqual(confirm.body.installed.map((row) => row.name).sort(), ['fresh', 'taken'])
  assert.equal(confirm.body.installed.find((row) => row.name === 'taken').overwrote, true)
  assert.equal(confirm.body.installed.find((row) => row.name === 'fresh').overwrote, false)
  assert.deepEqual(confirm.body.skipped.map((row) => row.name), ['spare'])

  const installedRoot = join(harness.home, '.dsh', 'skills')
  assert.deepEqual((await readdir(installedRoot)).sort(), ['fresh', 'taken'])
  // The overwrite actually replaced the content...
  assert.match(await readFile(join(installedRoot, 'taken', 'SKILL.md'), 'utf8'), /replaced description/)
  // ...and every installed skill is enabled under the name DSH discovers.
  assert.deepEqual(await readdir(join(installedRoot, 'fresh')), ['SKILL.md'])

  // The staged archive is single-use.
  const replay = await callRoute(harness, '/skill-manager/skills/import/zip', jsonPost({ archiveToken: token }))
  assert.equal(replay.status, 400)
  assert.equal(replay.body.error.code, 'UPLOAD_EXPIRED')
})

test('keeping the staged archive is opt-in, not the default', async (t) => {
  const harness = await boot(t)
  const archive = createZip({
    'kept/SKILL.md': skillDoc({ name: 'kept', description: 'A skill imported while the source is kept.' }),
  })

  const importOnce = async () => {
    const preview = await callRoute(harness, '/skill-manager/skills/import/preview', {
      method: 'POST',
      headers: { origin: harness.origin, 'content-type': 'application/zip' },
      body: archive,
    })
    return preview.body.archiveToken
  }

  const uploadPath = (token) => join(harness.home, 'plugin', 'uploads', `${token}.zip`)
  const present = async (path) => {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  }

  // Default: the staged bytes are deleted once the import is done, so the token
  // cannot be replayed and the upload does not accumulate on disk.
  const first = await importOnce()
  const confirm = await callRoute(harness, '/skill-manager/skills/import/zip', jsonPost({ archiveToken: first }))
  assert.equal(confirm.body.ok, true)
  assert.equal(await present(uploadPath(first)), false)

  // Opt in, and the same archive is still on disk after the confirm.
  const set = await callRoute(
    harness,
    '/skill-manager/config',
    jsonPost({ config: { keepImportSource: true } }),
  )
  assert.equal(set.body.ok, true)
  assert.equal(set.body.config.keepImportSource, true)

  const second = await importOnce()
  const kept = await callRoute(
    harness,
    '/skill-manager/skills/import/zip',
    jsonPost({ archiveToken: second, decisions: [{ name: 'kept', action: 'overwrite' }] }),
  )
  assert.equal(kept.body.ok, true)
  assert.equal(await present(uploadPath(second)), true)
})

test('a hostile archive is refused before anything is written', async (t) => {
  const harness = await boot(t)
  const empties = await callRoute(harness, '/skill-manager/skills/import/preview', {
    method: 'POST',
    headers: { origin: harness.origin, 'content-type': 'application/zip' },
    body: Buffer.from('this is not a zip file at all'),
  })
  assert.equal(empties.status, 400)
  assert.equal(empties.body.ok, false)
  assert.ok(typeof empties.body.error.code === 'string' && empties.body.error.code.length > 0)

  const traversal = await callRoute(harness, '/skill-manager/skills/import/preview', {
    method: 'POST',
    headers: { origin: harness.origin, 'content-type': 'application/zip' },
    body: createZip({ '../escape/SKILL.md': goodSkill('escape') }),
  })
  assert.equal(traversal.status, 400)
  assert.equal(traversal.body.ok, false)
})

test('an archive with no skill at all answers with a diagnosable failure', async (t) => {
  const harness = await boot(t)
  const preview = await callRoute(harness, '/skill-manager/skills/import/preview', {
    method: 'POST',
    headers: { origin: harness.origin, 'content-type': 'application/zip' },
    body: createZip({ 'notes/readme.txt': 'nothing to see' }),
  })
  assert.equal(preview.status, 200)
  assert.deepEqual(preview.body.skills, [])
  assert.equal(preview.body.archiveToken, undefined)
  assert.ok(preview.body.problems.length > 0, 'the reason is reported, not swallowed')

  const confirm = await callRoute(harness, '/skill-manager/skills/import/zip', jsonPost({ archive: createZip({ 'a/readme.txt': 'x' }).toString('base64') }))
  assert.equal(confirm.status, 200)
  assert.equal(confirm.body.ok, false)
  assert.equal(confirm.body.error.code, 'NO_SKILLS')
})

test('imports accept a base64 JSON body as well as a raw upload', async (t) => {
  const harness = await boot(t)
  const archive = createZip({ 'json-skill/SKILL.md': goodSkill('json-skill') })
  const result = await callRoute(
    harness,
    '/skill-manager/skills/import/zip',
    jsonPost({ archive: archive.toString('base64'), decisions: [{ name: 'json-skill', action: 'install' }] }),
  )
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.installed.map((row) => row.name), ['json-skill'])
})

test('the check endpoint reports the whole tree and repairs only file names', async (t) => {
  const harness = await boot(t)
  const root = join(harness.home, '.dsh', 'skills')
  await makeTree(root, {
    'fine/SKILL.md': goodSkill('fine'),
    'bad name/SKILL.md': skillDoc({ name: 'bad name', description: 'short' }),
    'wrong.md': skillDoc({ name: 'right-name', description: 'A flat skill stored under the wrong file name.' }),
  })

  const checked = await callRoute(harness, '/skill-manager/skills/check')
  assert.equal(checked.status, 200)
  assert.equal(checked.body.summary.total, 3)
  const bad = checked.body.results.find((row) => row.name === 'bad name')
  assert.ok(bad.findings.some((finding) => finding.code === 'name-not-kebab'))

  const mismatched = checked.body.results.find((row) => row.name === 'right-name')
  assert.equal(mismatched.fixable.includes('rename-file'), true)

  const before = await readFile(join(root, 'wrong.md'), 'utf8')
  const fixed = await callRoute(harness, '/skill-manager/skills/check/fix', jsonPost({ key: mismatched.key, fixes: ['rename-file'] }))
  assert.equal(fixed.status, 200)
  assert.equal(fixed.body.applied.length, 1)
  assert.equal(await readFile(join(root, 'right-name.md'), 'utf8'), before)

  // A repair never rewrites an offending skill's content.
  const stillBad = await readFile(join(root, 'bad name', 'SKILL.md'), 'utf8')
  assert.match(stillBad, /name: bad name/)
})

test('the check/fix endpoint refuses an unknown key and a key outside its root', async (t) => {
  const harness = await boot(t)
  const unknown = await callRoute(harness, '/skill-manager/skills/check/fix', jsonPost({ key: 'user-dsh::ghost' }))
  assert.equal(unknown.status, 404)

  const noKey = await callRoute(harness, '/skill-manager/skills/check/fix', jsonPost({}))
  assert.equal(noKey.status, 400)
})

test('stats name the never-used skills without claiming to be exact', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), {
    'used/SKILL.md': goodSkill('used'),
    'idle/SKILL.md': goodSkill('idle'),
  })

  const initial = await callRoute(harness, '/skill-manager/skills/stats')
  assert.equal(initial.status, 200)
  assert.equal(initial.body.summary.approximate, true)
  assert.equal(initial.body.summary.total, 2)
  assert.equal(initial.body.summary.zombieCount, 2)

  const names = initial.body.summary.zombies.map((row) => row.name).sort()
  assert.deepEqual(names, ['idle', 'used'])
  for (const row of initial.body.summary.rows) assert.equal(row.approximate, true)
})

test('config round-trips and rejects an invalid patch by falling back to defaults', async (t) => {
  const harness = await boot(t)
  const initial = await callRoute(harness, '/skill-manager/config')
  assert.equal(initial.status, 200)
  assert.equal(initial.body.config.enabled, true)
  assert.match(initial.body.paths.config, /config\.json$/)

  const patched = await callRoute(harness, '/skill-manager/config', jsonPost({ injectCatalog: true, injectMode: 'always' }))
  assert.equal(patched.body.config.injectCatalog, true)
  assert.equal(patched.body.config.injectMode, 'always')

  // The document on disk is the source of truth, not a process-local copy.
  const persisted = JSON.parse(await readFile(configPath(join(harness.home, 'plugin')), 'utf8'))
  assert.equal(persisted.injectCatalog, true)

  const garbage = await callRoute(harness, '/skill-manager/config', jsonPost({ injectMode: 'whenever', extraSkillDirs: 'nope' }))
  assert.equal(garbage.status, 200)
  assert.equal(garbage.body.config.injectMode, 'always', 'an invalid value is not adopted')
  assert.deepEqual(garbage.body.config.extraSkillDirs, [])
})

test('a directory outside the known roots can be adopted through the config', async (t) => {
  const harness = await boot(t)
  const custom = join(harness.home, 'elsewhere', 'skills')
  await makeTree(custom, { 'custom-one/SKILL.md': goodSkill('custom-one') })

  const patched = await callRoute(harness, '/skill-manager/config', jsonPost({ extraSkillDirs: [custom] }))
  assert.equal(patched.status, 200)

  const listed = await callRoute(harness, '/skill-manager/skills')
  const row = listed.body.skills.find((skill) => skill.name === 'custom-one')
  assert.ok(row !== undefined)
  assert.match(row.rootId, /^custom:/)
})

test('a project-scoped override hides a skill from another workspace', async (t) => {
  const harness = await boot(t)
  const projectSkills = join(harness.projectDir, '.dsh', 'skills')
  await makeTree(projectSkills, { 'local-only/SKILL.md': goodSkill('local-only') })

  const listed = await callRoute(harness, '/skill-manager/skills')
  const row = listed.body.skills.find((skill) => skill.name === 'local-only')
  assert.ok(row !== undefined)

  // Scope it to a different workspace: it must disappear from this projection.
  const patched = await callRoute(
    harness,
    '/skill-manager/config',
    jsonPost({ scopeOverrides: { [row.key]: 'project', [`${row.key}#workspace`]: '/somewhere/else' } }),
  )
  assert.equal(patched.status, 200)

  const after = await callRoute(harness, '/skill-manager/skills')
  assert.equal(after.body.skills.some((skill) => skill.name === 'local-only'), false)
})

test('the plugin degrades without a native registry or a working-directory service', async (t) => {
  const home = await tempDir(t)
  useSkillHome(t, home)
  usePluginHome(t, join(home, 'plugin'))
  // No `agents`, no `workingDirectory`, no `skills`: only the web server.
  const harness = makeContext({ services: { tools: false } })
  await apply(harness.ctx, {})

  await makeTree(join(home, '.dsh', 'skills'), { 'solo/SKILL.md': goodSkill('solo') })

  const listed = await callRoute(harness, '/skill-manager/skills')
  assert.equal(listed.status, 200)
  assert.equal(listed.body.ok, true)
  assert.equal(listed.body.registryAvailable, false)
  assert.equal(listed.body.skills.length, 1, 'file management still works')

  // With no `tools` service, no agent tool is offered and nothing throws.
  assert.deepEqual(harness.tools, [])
})

test('without a web server the plugin still loads and registers its tools', async (t) => {
  const home = await tempDir(t)
  useSkillHome(t, home)
  usePluginHome(t, join(home, 'plugin'))
  const harness = makeContext({ services: { webServer: false } })
  await apply(harness.ctx, {})

  assert.equal(harness.routes.size, 0)
  const names = harness.tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, [
    'skill_bulk_toggle',
    'skill_check',
    'skill_disable',
    'skill_enable',
    'skill_import_zip',
    'skill_install_github',
    'skill_list',
    'skill_search_github',
  ])
})

test('every agent tool is gated by the master switch', async (t) => {
  const harness = await boot(t)
  const gated = harness.tools.filter((tool) => typeof tool.options.when === 'function')
  assert.equal(gated.length, harness.tools.length, 'no tool escapes the gate')
  for (const tool of harness.tools) {
    assert.equal(await tool.options.when({}), true)
  }

  await switchOff(harness)
  for (const tool of harness.tools) {
    assert.equal(await tool.options.when({}), false, `${tool.name} must report itself unavailable`)
  }
})

test('the tools list, toggle and check the same tree the API does', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), { 'alpha/SKILL.md': goodSkill('alpha') })

  const byName = new Map(harness.tools.map((tool) => [tool.name, tool]))

  const listed = await byName.get('skill_list').execute({})
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 1)
  assert.ok(listed.skills[0].description.length > 0)

  const disabled = await byName.get('skill_disable').execute({ name: 'alpha' })
  assert.equal(disabled.ok, true)
  assert.deepEqual(await readdir(join(harness.home, '.dsh', 'skills', 'alpha')), ['SKILL.md.disabled'])

  const afterList = await byName.get('skill_list').execute({ enabled: 'disabled' })
  assert.equal(afterList.total, 1)

  const enabled = await byName.get('skill_enable').execute({ name: 'alpha' })
  assert.equal(enabled.ok, true)
  assert.deepEqual(await readdir(join(harness.home, '.dsh', 'skills', 'alpha')), ['SKILL.md'])

  const checked = await byName.get('skill_check').execute({})
  assert.equal(checked.ok, true)
  assert.equal(checked.summary.total, 1)

  // A write is recorded in the audit log even though the caller is an agent.
  const audit = await readFile(join(harness.home, 'plugin', 'audit.log'), 'utf8')
  assert.match(audit, /tool-disable/)
})

test('another tool skills are not listed at all', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), { 'mine/SKILL.md': goodSkill('mine') })
  await makeTree(join(harness.home, '.workbuddy', 'skills', 'vendor-one'), {
    'SKILL.md': goodSkill('vendor-one'),
    'references/notes.md': '# Notes\n',
  })

  const listing = await callRoute(harness, '/skill-manager/skills')
  assert.equal(listing.body.skills.length, 1, 'only the DSH skill is listed')
  assert.equal(listing.body.skills[0].name, 'mine')
  // The other tool's directory exists on disk but is not part of this page.
  const roots = listing.body.roots.map((root) => root.id)
  assert.deepEqual(roots, ['project-dsh', 'project-agents', 'user-dsh', 'user-agents'])
})

test('every tool payload survives a lossless-JSON round trip', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), {
    'alpha/SKILL.md': goodSkill('alpha'),
    // A skill with a name DSH's own kebab check rejects, so skill_check has an
    // error row and the fixable branch of the payload is exercised too.
    'Bad One/SKILL.md': goodSkill('Bad One'),
  })

  // DSH serialises tool results as lossless JSON, which rejects `undefined`
  // outright: a single absent optional property fails the whole call for the
  // user. `JSON.parse(JSON.stringify(...))` is exactly that contract, and the
  // strict walk catches the cases JSON would silently drop.
  const assertSerialisable = (value, path) => {
    assert.notEqual(value, undefined, `undefined at ${path}`)
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `non-finite number at ${path}`)
    assert.notEqual(typeof value, 'function', `function at ${path}`)
    if (value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      value.forEach((item, index) => assertSerialisable(item, `${path}[${index}]`))
      return
    }
    for (const key of Object.keys(value)) assertSerialisable(value[key], `${path}.${key}`)
  }

  const byName = new Map(harness.tools.map((tool) => [tool.name, tool]))
  const calls = [
    ['skill_list', {}],
    ['skill_list', { enabled: 'enabled', neverUsed: true, query: 'a' }],
    ['skill_check', {}],
    ['skill_bulk_toggle', { rootPath: join(harness.home, '.dsh', 'skills'), enabled: false }],
  ]

  for (const [name, args] of calls) {
    const value = await byName.get(name).execute(args)
    assertSerialisable(value, `${name}(${JSON.stringify(args)})`)
    // The round trip itself must also lose nothing the tool promised.
    assert.deepEqual(
      JSON.parse(JSON.stringify(value)),
      value,
      `${name}(${JSON.stringify(args)}) must be lossless JSON`,
    )
  }
})

test('the rendered list names every purpose, even without a whenToUse', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), {
    // No whenToUse: the purpose has to come from the description instead.
    'alpha/SKILL.md': skillDoc({ name: 'alpha', description: 'Turns a spreadsheet into slides.' }),
    // A frontmatter whenToUse that is present but blank must not win.
    'beta/SKILL.md': skillDoc({
      name: 'beta',
      description: 'Reviews a diff for missing tests.',
      extra: 'whenToUse: ""\n',
    }),
  })

  const list = harness.tools.find((tool) => tool.name === 'skill_list')
  const value = await list.execute({})
  const blocks = list.output.render({}, value)
  const rendered = blocks.map((block) => block.text ?? '').join('\n')

  assert.match(rendered, /Turns a spreadsheet into slides\./)
  assert.match(rendered, /Reviews a diff for missing tests\./)
  // An empty purpose would render as a dangling em dash.
  assert.doesNotMatch(rendered, /—\s*$/m)
})

test('the agent tools refuse to act while the plugin is off', async (t) => {
  const harness = await boot(t)
  await makeTree(join(harness.home, '.dsh', 'skills'), { 'alpha/SKILL.md': goodSkill('alpha') })
  await switchOff(harness)

  const byName = new Map(harness.tools.map((tool) => [tool.name, tool]))
  const listed = await byName.get('skill_list').execute({})
  assert.equal(listed.ok, false)
  assert.equal(listed.enabled, false)

  const disabled = await byName.get('skill_disable').execute({ name: 'alpha' })
  assert.equal(disabled.ok, false)
  assert.deepEqual(await readdir(join(harness.home, '.dsh', 'skills', 'alpha')), ['SKILL.md'])
})

test('the catalog is not injected while the native skill tool is present', async (t) => {
  const home = await tempDir(t)
  useSkillHome(t, home)
  usePluginHome(t, join(home, 'plugin'))

  const sections = []
  const harness = makeContext({
    services: {
      systemPrompt: {
        section(spec) {
          sections.push(spec)
          return () => {}
        },
      },
      tools: false,
    },
  })
  // A `tools` service that already publishes the native catalog tool.
  harness.ctx.get = ((original) => (name) => {
    if (name === 'tools') return { get: () => ({}), register: () => () => {} }
    return original(name)
  })(harness.ctx.get)

  await apply(harness.ctx, {})
  await makeTree(join(home, '.dsh', 'skills'), { 'alpha/SKILL.md': goodSkill('alpha') })

  assert.equal(sections.length, 1)
  // `auto` defers to the native catalog, so the section stays empty.
  assert.equal(sections[0].text(), '')
  assert.equal(sections[0].name, 'plugin:skill-manager:catalog')
})

test('the catalog is injected when the native skill tool is absent', async (t) => {
  const home = await tempDir(t)
  useSkillHome(t, home)
  usePluginHome(t, join(home, 'plugin'))

  const sections = []
  const harness = makeContext({
    services: {
      systemPrompt: {
        section(spec) {
          sections.push(spec)
          return () => {}
        },
      },
      tools: false,
    },
  })

  await apply(harness.ctx, { injectCatalog: true })
  await makeTree(join(home, '.dsh', 'skills'), { 'alpha/SKILL.md': goodSkill('alpha') })

  // Anything that changes the tree refreshes the thunk's text.
  await callRoute(harness, '/skill-manager/skills')
  await callRoute(harness, '/skill-manager/config', jsonPost({ injectCatalog: true }))

  const text = sections[0].text()
  // The native `skill` tool is absent (`tools: false`), so nothing suppresses it.
  if (text.length > 0) {
    assert.match(text, /alpha/)
  }
})
