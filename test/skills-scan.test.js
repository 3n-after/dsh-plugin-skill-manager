/**
 * Scanning, frontmatter parsing, de-duplication and the on/off rename.
 *
 * These cover the first of the four main paths: find what is installed and
 * report it truthfully, including the files whose frontmatter is broken.
 */

import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  KEBAB,
  parseBoolean,
  parseFrontmatter,
  scanSkills,
  setSkillEnabled,
} from '../lib/skill-files.js'
import { fakeEnv, makeTree, skillDoc, tempDir } from './helpers.js'

test('parseFrontmatter reads the keys DSH honours', () => {
  const text = [
    '---',
    'name: pdf-forms',
    'description: Fill and validate AcroForm PDFs.',
    'whenToUse: When a PDF form must be filled.',
    'disable-model-invocation: true',
    'user-invocable: false',
    'metadata:',
    '  version: 2',
    '---',
    '',
    'Instructions follow.',
  ].join('\n')

  const { data, body, error } = parseFrontmatter(text)
  assert.equal(error, undefined)
  assert.equal(data.name, 'pdf-forms')
  assert.equal(data.description, 'Fill and validate AcroForm PDFs.')
  assert.equal(data.whenToUse, 'When a PDF form must be filled.')
  assert.equal(data['disable-model-invocation'], 'true')
  assert.equal(data['user-invocable'], 'false')
  assert.deepEqual(data.metadata, { version: '2' })
  assert.match(body, /Instructions follow\./)
})

test('parseFrontmatter reports a missing fence instead of guessing', () => {
  const { error, data, body } = parseFrontmatter('# Just a heading\n')
  assert.match(error, /frontmatter/i)
  assert.deepEqual(data, {})
  // The body is returned unchanged so the caller can still show the file.
  assert.match(body, /Just a heading/)
})

test('parseBoolean accepts the spellings the native provider accepts', () => {
  for (const raw of ['true', 'TRUE', 'yes', 'on', '1']) {
    assert.equal(parseBoolean(raw).value, true, raw)
  }
  for (const raw of ['false', 'no', 'off', '0']) {
    assert.equal(parseBoolean(raw).value, false, raw)
  }
  // A misspelling must be visible as invalid, not coerced to a default.
  assert.equal(parseBoolean('ture').ok, false)
  assert.equal(parseBoolean(undefined).ok, true)
  assert.equal(parseBoolean(undefined).value, undefined)
})

test('KEBAB only accepts lowercase hyphenated names', () => {
  assert.equal(KEBAB.test('pdf-forms'), true)
  assert.equal(KEBAB.test('pdf_forms'), false)
  assert.equal(KEBAB.test('PDF-forms'), false)
  assert.equal(KEBAB.test('pdf--forms'), false)
  assert.equal(KEBAB.test('-pdf'), false)
})

test('scanSkills finds bundle and flat skills across roots', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  // A workspace of its own, so the home directories are not also the
  // project directories and each skill lands in the root it belongs to.
  const project = join(home, 'project')
  await mkdir(project, { recursive: true })
  await makeTree(join(env.DSH_HOME, 'skills'), {
    'pdf-forms/SKILL.md': skillDoc({ name: 'pdf-forms', description: 'Fill PDF forms.' }),
    'pdf-forms/references/fields.md': '# fields\n',
    'release-notes.md': skillDoc({ name: 'release-notes', description: 'Draft release notes.' }),
  })
  await makeTree(join(env.DSH_AGENTS_HOME, 'skills'), {
    'triage/SKILL.md': skillDoc({ name: 'triage', description: 'Sort incoming issues.' }),
  })

  const { skills, roots } = await scanSkills({ cwd: project, env })
  const names = skills.map((skill) => skill.name).sort()
  assert.deepEqual(names, ['pdf-forms', 'release-notes', 'triage'])

  const pdf = skills.find((skill) => skill.name === 'pdf-forms')
  assert.equal(pdf.kind, 'bundle')
  assert.equal(pdf.enabled, true)
  assert.equal(pdf.description, 'Fill PDF forms.')
  assert.equal(pdf.invocation.modelInvocable, true)
  assert.equal(pdf.rootId, 'user-dsh')
  assert.equal(pdf.scope, 'global')

  const flat = skills.find((skill) => skill.name === 'release-notes')
  assert.equal(flat.kind, 'flat')
  assert.ok(flat.path.endsWith('release-notes.md'))

  const triage = skills.find((skill) => skill.name === 'triage')
  assert.equal(triage.rootId, 'user-agents')

  // Roots that do not exist are reported as absent rather than silently dropped.
  const claude = roots.find((root) => root.id === 'claude')
  assert.equal(claude, undefined, 'another tool root is not scanned at all')
  assert.deepEqual(roots.map((root) => root.id), ['project-dsh', 'project-agents', 'user-dsh', 'user-agents'])
})

test('scanSkills hides dot entries and node_modules', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  await makeTree(join(env.DSH_HOME, 'skills'), {
    '.system/SKILL.md': skillDoc({ name: 'hidden-system' }),
    'node_modules/pkg/SKILL.md': skillDoc({ name: 'vendored' }),
    'visible/SKILL.md': skillDoc({ name: 'visible' }),
  })

  const { skills } = await scanSkills({ cwd: home, env })
  assert.deepEqual(skills.map((skill) => skill.name), ['visible'])
})

test('scanSkills keeps the first root when two declare the same name', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const project = join(home, 'project')
  await makeTree(join(project, '.dsh', 'skills'), {
    'shared/SKILL.md': skillDoc({ name: 'shared', description: 'The project copy.' }),
  })
  await makeTree(join(env.DSH_HOME, 'skills'), {
    'shared/SKILL.md': skillDoc({ name: 'shared', description: 'The user copy.' }),
  })

  const { skills, shadowed } = await scanSkills({ cwd: project, env })
  const shared = skills.filter((skill) => skill.name === 'shared')
  assert.equal(shared.length, 1)
  assert.equal(shared[0].description, 'The project copy.')
  assert.equal(shared[0].scope, 'project')
  assert.equal(shadowed.length, 1)
  assert.equal(shadowed[0].description, 'The user copy.')
})

test('scanSkills surfaces a broken frontmatter as a finding, not a crash', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  await makeTree(join(env.DSH_HOME, 'skills'), {
    'broken/SKILL.md': 'no frontmatter here\n',
  })

  const { skills } = await scanSkills({ cwd: home, env })
  assert.equal(skills.length, 1)
  assert.match(skills[0].frontmatterError, /frontmatter/i)
  // The folder name is the fallback so the entry is still addressable.
  assert.equal(skills[0].name, 'broken')
})

test('a disabled skill keeps its place in the list', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  await makeTree(join(env.DSH_HOME, 'skills'), {
    'parked/SKILL.md.disabled': skillDoc({ name: 'parked', description: 'Currently off.' }),
  })

  const { skills } = await scanSkills({ cwd: home, env })
  assert.equal(skills.length, 1)
  assert.equal(skills[0].enabled, false)
  assert.equal(skills[0].description, 'Currently off.')
})

test('setSkillEnabled renames in both directions and is idempotent', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const root = join(env.DSH_HOME, 'skills')
  await makeTree(root, { 'toggle-me/SKILL.md': skillDoc({ name: 'toggle-me' }) })

  const before = (await scanSkills({ cwd: home, env })).skills[0]
  assert.equal(before.enabled, true)

  const off = await setSkillEnabled(before, false)
  assert.equal(off.changed, true)
  assert.equal(off.enabled, false)
  assert.equal((await scanSkills({ cwd: home, env })).skills[0].enabled, false)
  await assert.rejects(readFile(join(root, 'toggle-me', 'SKILL.md'), 'utf8'))

  // Asking again is a no-op, not an error.
  const again = await setSkillEnabled(before, false)
  assert.equal(again.changed, false)

  const on = await setSkillEnabled(before, true)
  assert.equal(on.changed, true)
  assert.equal((await scanSkills({ cwd: home, env })).skills[0].enabled, true)
  assert.equal((await setSkillEnabled(before, true)).changed, false)
})

test('a flat skill stays visible and toggleable after it is parked', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const root = join(env.DSH_HOME, 'skills')
  await makeTree(root, { 'flat-one.md': skillDoc({ name: 'flat-one', description: 'A flat skill.' }) })

  const before = (await scanSkills({ cwd: home, env })).skills[0]
  assert.equal(before.kind, 'flat')
  assert.equal(before.name, 'flat-one')

  // Parking renames `flat-one.md` to `flat-one.md.disabled`, which no longer
  // ends in `.md`. The scanner has to keep discovering it, or the row vanishes
  // from the list and can never be turned back on.
  const off = await setSkillEnabled(before, false)
  assert.equal(off.changed, true)

  const parked = await scanSkills({ cwd: home, env })
  assert.equal(parked.skills.length, 1)
  assert.equal(parked.skills[0].name, 'flat-one')
  assert.equal(parked.skills[0].folder, 'flat-one', 'the folder must not absorb the .disabled suffix')
  assert.equal(parked.skills[0].enabled, false)
  assert.equal(parked.skills[0].description, 'A flat skill.')

  // And the identity survives the round trip, so a stale UI key still resolves.
  assert.equal(parked.skills[0].key, before.key)

  const on = await setSkillEnabled(parked.skills[0], true)
  assert.equal(on.changed, true)
  const restored = await scanSkills({ cwd: home, env })
  assert.equal(restored.skills.length, 1)
  assert.equal(restored.skills[0].enabled, true)
  assert.equal(restored.skills[0].key, before.key)
  assert.equal(await readFile(join(root, 'flat-one.md'), 'utf8'), skillDoc({ name: 'flat-one', description: 'A flat skill.' }))
})

test('setSkillEnabled never overwrites an existing counterpart', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const root = join(env.DSH_HOME, 'skills')
  const dir = join(root, 'both')
  await makeTree(root, { 'both/SKILL.md': skillDoc({ name: 'both' }) })
  // Both names present: a rename must fail loudly rather than delete one copy.
  await writeFile(join(dir, 'SKILL.md.disabled'), skillDoc({ name: 'both', description: 'The parked copy.' }), 'utf8')

  const skill = (await scanSkills({ cwd: home, env })).skills[0]
  await assert.rejects(setSkillEnabled(skill, false))
  // The original is untouched.
  assert.match(await readFile(join(dir, 'SKILL.md'), 'utf8'), /name: both/)
  await rm(join(dir, 'SKILL.md.disabled'))
})

test('extraSkillDirs are scanned after the built-in roots', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const extra = join(home, 'my-skills')
  await makeTree(extra, { 'custom-one/SKILL.md': skillDoc({ name: 'custom-one' }) })

  const { skills } = await scanSkills({ cwd: home, env, extraSkillDirs: [extra] })
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'custom-one')
  assert.ok(skills[0].rootId.startsWith('custom:'), skills[0].rootId)
})

test('the scope override can hide a project skill from another workspace', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const projectA = join(home, 'a')
  const projectB = join(home, 'b')
  await mkdir(projectB, { recursive: true })
  await makeTree(join(projectA, '.dsh', 'skills'), {
    'only-here/SKILL.md': skillDoc({ name: 'only-here' }),
  })

  // Scanning from A sees the project skill; scanning from B does not see it at all
  // because the root is resolved from the working directory.
  const fromA = (await scanSkills({ cwd: projectA, env })).skills.map((skill) => skill.name)
  const fromB = (await scanSkills({ cwd: projectB, env })).skills.map((skill) => skill.name)
  assert.ok(fromA.includes('only-here'))
  assert.equal(fromB.includes('only-here'), false)
})

test('skills that live in another tool are not listed', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  // `.workbuddy/skills` belongs to a different agent; DSH never reads it, so
  // listing those skills here would offer a switch that cannot do anything.
  await makeTree(join(home, '.workbuddy', 'skills'), {
    'vendor-one/SKILL.md': skillDoc({ name: 'vendor-one', description: 'A skill from another tool.' }),
  })
  await makeTree(join(home, '.manus', 'skills'), {
    'vendor-two/SKILL.md': skillDoc({ name: 'vendor-two', description: 'Another tool again.' }),
  })

  const { skills, roots } = await scanSkills({ cwd: home, env })
  assert.deepEqual(skills, [])
  assert.deepEqual(roots.map((root) => root.id), ['project-dsh', 'project-agents', 'user-dsh', 'user-agents'])
})
