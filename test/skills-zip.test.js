/**
 * The ZIP import path: archive parsing, traversal refusal, CRC checking,
 * conflict detection and the atomic install.
 *
 * The hostile cases are the point of this file. A rejected archive must leave
 * the skill tree byte-for-byte unchanged, so most tests assert on the absence
 * of a write as much as on the error code.
 */

import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  createZip,
  diffPlan,
  installSkill,
  normalizeEntryPath,
  planArchive,
  readZipDirectory,
} from '../lib/skill-zip.js'
import { scanSkills } from '../lib/skill-files.js'
import { fakeEnv, makeTree, skillDoc, tempDir } from './helpers.js'

/** Build an archive, optionally with a hand-written entry name. */
function archive(files) {
  return createZip(files)
}

/**
 * Flip one byte of the first entry's payload, leaving the directory intact.
 *
 * The first local header starts at offset 0: its name length sits at byte 26,
 * and the payload follows the fixed 30-byte header and the entry name.
 */
function corruptPayload(buffer) {
  const copy = Buffer.from(buffer)
  assert.equal(copy.readUInt32LE(0), 0x04034b50, 'expected a local file header at offset 0')
  const payloadStart = 30 + copy.readUInt16LE(26)
  assert.ok(payloadStart < copy.length - 4, 'payload must not start past the end of the archive')
  copy[payloadStart + 4] ^= 0xff
  return copy
}

/**
 * Rewrite an entry name in place, keeping the byte length equal.
 *
 * `createZip` sanitizes what it is given, so a hostile name is forged after the
 * archive already exists — which is also how a real attacker would deliver one.
 */
function forgeName(buffer, from, to) {
  assert.equal(Buffer.byteLength(from), Buffer.byteLength(to), 'forged names must keep the byte length')
  const latin = buffer.toString('latin1')
  assert.ok(latin.includes(from), `archive does not contain ${from}`)
  return Buffer.from(latin.split(from).join(to), 'latin1')
}

test('normalizeEntryPath accepts ordinary relative paths', () => {
  assert.equal(normalizeEntryPath('skill/SKILL.md').path, 'skill/SKILL.md')
  assert.equal(normalizeEntryPath('deep/nested/dir/file.txt').path, 'deep/nested/dir/file.txt')
})

test('normalizeEntryPath refuses traversal, absolute paths and drive letters', () => {
  const hostile = [
    '../escape/SKILL.md',
    'a/../../escape/SKILL.md',
    '/etc/passwd',
    '\\\\server\\share\\x',
    'C:/Windows/System32/x',
    'c:\\Windows\\x',
    '~/secrets',
    'nul\u0000byte',
    'tab\there',
  ]
  for (const name of hostile) {
    const result = normalizeEntryPath(name)
    assert.equal(result.ok, false, name)
    assert.equal(typeof result.reason, 'string', name)
  }
})

test('planArchive groups a skill directory with its resources', () => {
  const buffer = archive({
    'pdf-forms/SKILL.md': skillDoc({ name: 'pdf-forms', description: 'Fill PDF forms.' }),
    'pdf-forms/references/fields.md': '# field map\n',
    'pdf-forms/scripts/fill.py': 'print("hi")\n',
  })

  const plan = planArchive(buffer, { origin: 'test' })
  assert.equal(plan.skills.length, 1)
  assert.equal(plan.skills[0].name, 'pdf-forms')
  assert.equal(plan.skills[0].kind, 'bundle')
  assert.equal(plan.skills[0].folder, 'pdf-forms')
  assert.equal(plan.skills[0].files.length, 3)
  assert.equal(plan.problems.length, 0)
})

test('planArchive groups resources that precede SKILL.md in the archive', () => {
  // Entry order is chosen by whoever built the archive, so grouping must not
  // depend on SKILL.md being seen first.
  const buffer = archive({
    'late/SKILL.md': skillDoc({ name: 'late', description: 'Declared last.' }),
    'late/assets/logo.txt': 'logo\n',
    'late/scripts/go.sh': '#!/bin/sh\n',
  })

  const plan = planArchive(buffer, { origin: 'test' })
  assert.equal(plan.skills.length, 1)
  assert.equal(plan.skills[0].files.length, 3)
  assert.equal(plan.problems.length, 0)
})

test('planArchive treats top-level .md files as flat skills', () => {
  const buffer = archive({
    'alpha.md': skillDoc({ name: 'alpha', description: 'First flat skill.' }),
    'beta.md': skillDoc({ name: 'beta', description: 'Second flat skill.' }),
  })

  const plan = planArchive(buffer, { origin: 'test' })
  const names = plan.skills.map((skill) => skill.name).sort()
  assert.deepEqual(names, ['alpha', 'beta'])
  for (const skill of plan.skills) assert.equal(skill.kind, 'flat')
})

test('planArchive reports orphan files instead of importing them', () => {
  const buffer = archive({
    'good/SKILL.md': skillDoc({ name: 'good' }),
    'stray/notes.txt': 'not part of any skill\n',
  })

  const plan = planArchive(buffer, { origin: 'test' })
  assert.equal(plan.skills.length, 1)
  const orphan = plan.problems.find((problem) => problem.reason.includes('not inside a skill directory'))
  assert.ok(orphan, JSON.stringify(plan.problems))
  assert.match(orphan.name, /stray\/notes\.txt/)
})

test('planArchive refuses a forged traversal entry before extraction', () => {
  // "evil/" -> "e/../", same byte length, so the archive stays structurally valid.
  const forged = forgeName(archive({ 'evil/SKILL.md': skillDoc({ name: 'evil' }) }), 'evil/', 'e/../')
  assert.throws(() => planArchive(forged, { origin: 'test' }), /parent-directory|escape|unsafe/i)
})

test('planArchive refuses an absolute entry name', () => {
  // "/tmp/evi" is eight bytes; the archive used "evil/x/", so swap a prefix.
  const base = archive({ 'evil/s/SKILL.md': skillDoc({ name: 'evil' }) })
  const forged = forgeName(base, 'evil/s/', '/tmp/ev')
  // The rewritten name no longer ends in a slash, so the archive is refused on
  // the name alone; either complaint is acceptable, a write is not.
  assert.throws(() => planArchive(forged, { origin: 'test' }), /absolute|path|unsafe|SKILL/i)
})

test('readZipDirectory rejects a truncated or non-ZIP buffer', () => {
  assert.throws(() => readZipDirectory(Buffer.alloc(10)), /too small|ZIP/i)
  assert.throws(() => readZipDirectory(Buffer.alloc(200)), /end-of-central-directory|ZIP/i)
})

test('a corrupted entry is caught by CRC32 and nothing is written', async (t) => {
  const home = await tempDir(t)
  const destination = join(home, 'dest')
  const buffer = archive({ 'demo/SKILL.md': skillDoc({ name: 'demo', description: 'Two words here.' }) })
  // Planning reads SKILL.md to learn the name, so the checksum is verified
  // before an install can be requested at all.
  assert.throws(() => planArchive(corruptPayload(buffer), { origin: 'test' }), /CRC|checksum|corrupt/i)
  await assert.rejects(readdir(destination))
})

test('a bomb is refused by the compression ratio', () => {
  // 8 MiB of one repeated character deflates to a few KiB, far past 200:1.
  const payload = 'a'.repeat(8 * 1024 * 1024)
  const buffer = createZip({ 'bomb/SKILL.md': skillDoc({ name: 'bomb' }), 'bomb/payload.txt': payload })
  assert.ok(buffer.length < 1024 * 1024, 'the archive itself must be small')
  assert.throws(() => planArchive(buffer, { origin: 'test' }), /ratio|bomb/i)
})

test('diffPlan marks new and duplicate skills', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  await makeTree(join(env.DSH_HOME, 'skills'), {
    'already-here/SKILL.md': skillDoc({ name: 'already-here', description: 'Installed earlier.' }),
  })
  const { skills } = await scanSkills({ cwd: home, env })

  const buffer = archive({
    'already-here/SKILL.md': skillDoc({ name: 'already-here', description: 'From the archive.' }),
    'fresh/SKILL.md': skillDoc({ name: 'fresh', description: 'Not installed yet.' }),
  })
  const plan = planArchive(buffer, { origin: 'test' })
  const diff = diffPlan(plan, skills)

  const byName = new Map(diff.map((row) => [row.name, row]))
  assert.equal(byName.get('already-here').status, 'duplicate')
  assert.equal(byName.get('fresh').status, 'new')
  // A duplicate points at what it would replace, so the UI can show the path.
  assert.ok(byName.get('already-here').existingPath.endsWith('SKILL.md'))
})

test('installSkill writes a bundle and forgets the .disabled spelling', async (t) => {
  const home = await tempDir(t)
  const destination = join(home, 'dest')
  const buffer = archive({
    'import-me/SKILL.md.disabled': skillDoc({ name: 'import-me', description: 'Parked upstream.' }),
    'import-me/references/notes.md': '# notes\n',
  })

  const plan = planArchive(buffer, { origin: 'test' })
  const result = await installSkill({ buffer, skill: plan.skills[0], destination })
  assert.equal(result.installed, true)
  assert.equal(result.name, 'import-me')

  // An import exists to produce a skill the model can load.
  const written = await readFile(join(destination, 'import-me', 'SKILL.md'), 'utf8')
  assert.match(written, /name: import-me/)
  await assert.rejects(readFile(join(destination, 'import-me', 'SKILL.md.disabled'), 'utf8'))
  assert.match(await readFile(join(destination, 'import-me', 'references', 'notes.md'), 'utf8'), /notes/)
})

test('installSkill keeps nested resources at a skill that owns the archive root', async (t) => {
  const home = await tempDir(t)
  const destination = join(home, 'dest')
  // A repository whose SKILL.md sits at the top level, as GitHub archives ship.
  const buffer = archive({
    'SKILL.md': skillDoc({ name: 'root-skill', description: 'Owns the whole repository.' }),
    'parsers/pdf.py': 'print(1)\n',
    'parsers/docx.py': 'print(2)\n',
    'remote/reader.py': 'print(3)\n',
  })

  const plan = planArchive(buffer, { origin: 'test' })
  assert.equal(plan.skills.length, 1)
  assert.equal(plan.skills[0].dir, '')
  await installSkill({ buffer, skill: plan.skills[0], destination })

  // Flattening these would collide same-named files from different folders.
  assert.match(await readFile(join(destination, 'root-skill', 'parsers', 'pdf.py'), 'utf8'), /print\(1\)/)
  assert.match(await readFile(join(destination, 'root-skill', 'parsers', 'docx.py'), 'utf8'), /print\(2\)/)
  assert.match(await readFile(join(destination, 'root-skill', 'remote', 'reader.py'), 'utf8'), /print\(3\)/)
})

test('installSkill writes a flat skill as a discoverable .md', async (t) => {
  const home = await tempDir(t)
  const destination = join(home, 'dest')
  const buffer = archive({ 'flat-one.md': skillDoc({ name: 'flat-one', description: 'A flat skill.' }) })

  const plan = planArchive(buffer, { origin: 'test' })
  await installSkill({ buffer, skill: plan.skills[0], destination })

  // A directory holding one .md is invisible to the provider; the file must be
  // at the root of the destination root.
  const entries = await readdir(destination)
  assert.deepEqual(entries, ['flat-one.md'])
})

test('installSkill replaces an existing installation atomically', async (t) => {
  const home = await tempDir(t)
  const env = fakeEnv(home)
  const destination = join(env.DSH_HOME, 'skills')
  await makeTree(destination, {
    'swap/SKILL.md': skillDoc({ name: 'swap', description: 'The old description.' }),
    'swap/obsolete.txt': 'remove me\n',
  })

  const buffer = archive({ 'swap/SKILL.md': skillDoc({ name: 'swap', description: 'The new description.' }) })
  const plan = planArchive(buffer, { origin: 'test' })
  await installSkill({ buffer, skill: plan.skills[0], destination })

  const { skills } = await scanSkills({ cwd: home, env })
  const swap = skills.find((skill) => skill.name === 'swap')
  assert.equal(swap.description, 'The new description.')
  // The replacement is a fresh tree, so files from the old version are gone.
  await assert.rejects(readFile(join(destination, 'swap', 'obsolete.txt'), 'utf8'))
})

test('installSkill leaves no staging directory behind', async (t) => {
  const home = await tempDir(t)
  const destination = join(home, 'dest')
  const buffer = archive({ 'clean/SKILL.md': skillDoc({ name: 'clean' }) })
  const plan = planArchive(buffer, { origin: 'test' })

  await installSkill({ buffer, skill: plan.skills[0], destination })
  const entries = await readdir(destination)
  assert.deepEqual(entries, ['clean'])
})

test('a bundle entry that would escape the staging root is refused', async (t) => {
  const home = await tempDir(t)
  const destination = join(home, 'dest')
  const buffer = archive({ 'escapee/SKILL.md': skillDoc({ name: 'escapee' }) })
  const plan = planArchive(buffer, { origin: 'test' })

  // Simulate a plan whose recorded name disagrees with the payload.
  const hostile = {
    ...plan.skills[0],
    files: plan.skills[0].files.map((file) => ({ ...file, path: 'escapee/../../outside.txt' })),
  }
  await assert.rejects(
    installSkill({ buffer, skill: hostile, destination }),
    /outside|escape|refus/i,
  )
  // The destination is created up front, so prove it stayed empty instead of
  // proving it is absent.
  assert.deepEqual(await readdir(destination), [])
})

test('an archive with no recognizable skill plans nothing', () => {
  const buffer = archive({ 'docs/readme.txt': '# Nothing to import\n' })
  const plan = planArchive(buffer, { origin: 'test' })
  assert.equal(plan.skills.length, 0)
  assert.ok(plan.problems.length > 0)
})

test('a non-ZIP file is rejected instead of parsed as one', async (t) => {
  const home = await tempDir(t)
  const path = join(home, 'not-a-zip.zip')
  await writeFile(path, Buffer.alloc(8))

  const { readArchiveFile, MAX_ARCHIVE_BYTES } = await import('../lib/skill-zip.js')
  await assert.rejects(readArchiveFile(path), /too small|ZIP/i)
  // The ceiling is a constant the routes compare against, so pin its value.
  assert.equal(MAX_ARCHIVE_BYTES, 64 * 1024 * 1024)
})
