/**
 * The check and the safe repair.
 *
 * The rule the suite enforces hardest: a repair may only ever touch a file name.
 * Nothing here is allowed to rewrite what a skill says.
 */

import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { applySafeFix, checkAll, checkSkill } from '../lib/skill-check.js'
import { scanSkills, setSkillEnabled } from '../lib/skill-files.js'
import { fakeEnv, makeTree, skillDoc, tempDir } from './helpers.js'

async function scan(home, cwd = home, extraSkillDirs) {
  return scanSkills({ cwd, env: fakeEnv(home), extraSkillDirs })
}

function codes(result) {
  return result.findings.map((finding) => finding.code)
}

test('a well-formed skill is clean', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, {
    'good-one/SKILL.md': skillDoc({ name: 'good-one', description: 'A skill that describes the task it covers precisely.' }),
  })

  const { skills } = await scan(home)
  const result = await checkSkill(skills[0])
  assert.deepEqual(codes(result), [])
  assert.equal(result.errors, 0)
  assert.equal(result.warnings, 0)
  assert.deepEqual(result.fixable, [])
})

test('a non-kebab name and a short description are reported', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, { 'Bad Name/SKILL.md': skillDoc({ name: 'Bad Name', description: 'short' }) })

  const { skills } = await scan(home)
  const result = await checkSkill(skills[0])
  assert.ok(codes(result).includes('name-not-kebab'))
  assert.ok(codes(result).includes('description-short'))
  assert.equal(result.errors, 1)
})

test('a missing description is an error, and nothing can load the skill', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, {
    'no-desc/SKILL.md': '---\nname: no-desc\ndescription: ""\n---\n\nBody.\n',
    'parked/SKILL.md': skillDoc({ name: 'parked', extra: 'user-invocable: false\ndisable-model-invocation: true\n' }),
  })

  const { skills } = await scan(home)
  const byName = new Map(skills.map((skill) => [skill.name, skill]))

  const noDesc = await checkSkill(byName.get('no-desc'))
  assert.ok(codes(noDesc).includes('description-missing'))

  const parked = await checkSkill(byName.get('parked'))
  assert.ok(codes(parked).includes('invocation-unreachable'))
})

test('an unparseable frontmatter is reported, not thrown', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, { 'broken/SKILL.md': '# no frontmatter at all\n' })

  const { skills } = await scan(home)
  const result = await checkSkill(skills[0])
  assert.ok(codes(result).includes('frontmatter-invalid'))
  assert.equal(result.errors > 0, true)
})

test('a declared reference that does not exist is reported', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, {
    'with-refs/SKILL.md': skillDoc({
      name: 'with-refs',
      description: 'A skill that points at reference material.',
      body: 'Read [the guide](references/guide.md) first.',
    }),
  })

  const { skills } = await scan(home)
  const result = await checkSkill(skills[0])
  const missing = result.findings.find((finding) => finding.code === 'reference-missing')
  assert.ok(missing !== undefined, codes(result).join(', '))
  assert.match(missing.message, /references\/guide\.md/)

  // Adding the file clears it.
  await writeFile(join(root, 'with-refs', 'references', 'guide.md'), '# Guide\n').catch(async () => {
    await makeTree(join(root, 'with-refs'), { 'references/guide.md': '# Guide\n' })
  })
  const after = await checkSkill((await scan(home)).skills[0])
  assert.equal(codes(after).includes('reference-missing'), false)
})

test('a reference that escapes the skill directory is an error', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, {
    'sneaky/SKILL.md': skillDoc({
      name: 'sneaky',
      description: 'A skill that points outside its own directory.',
      body: 'See [outside](../../secrets.md).',
    }),
  })

  const { skills } = await scan(home)
  const result = await checkSkill(skills[0])
  assert.ok(codes(result).includes('reference-escapes'))
})

test('two roots declaring the same name are both flagged', async (t) => {
  const home = await tempDir(t)
  const project = join(home, 'project')
  await makeTree(join(project, '.dsh', 'skills'), {
    'twin/SKILL.md': skillDoc({ name: 'twin', description: 'The project copy of a duplicated skill.' }),
  })
  await makeTree(join(home, '.dsh', 'skills'), {
    'twin/SKILL.md': skillDoc({ name: 'twin', description: 'The user copy of a duplicated skill.' }),
  })

  const { skills, shadowed } = await scan(home, project)
  // The scanner keeps only the winner, so the collision is only visible because
  // the losing copy is handed to the check alongside it.
  assert.equal(skills.length, 1)
  assert.equal(shadowed.length, 1)
  assert.equal(shadowed[0].shadowedBy, skills[0].key)

  const { results, summary } = await checkAll(skills, { shadowed })
  assert.equal(results.length, 1)
  assert.ok(codes(results[0]).includes('name-duplicate'))
  assert.equal(summary.withErrors, 1)
})

test('a parked skill is reported as informational, not broken', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, {
    'resting/SKILL.md': skillDoc({ name: 'resting', description: 'A skill that is currently switched off.' }),
  })

  const { skills } = await scan(home)
  await setSkillEnabled(skills[0], false)
  const result = await checkSkill((await scan(home)).skills[0])
  const parked = result.findings.find((finding) => finding.code === 'disabled')
  assert.ok(parked !== undefined)
  assert.equal(parked.severity, 'info')
  assert.equal(result.errors, 0)
})

test('the safe fix renames a mismatched flat file and changes no content', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  const original = skillDoc({ name: 'proper-name', description: 'A flat skill stored under the wrong file name.' })
  await makeTree(root, { 'wrong-name.md': original })

  const { skills } = await scan(home)
  const before = await checkSkill(skills[0])
  assert.ok(codes(before).includes('filename-mismatch'))

  const result = await applySafeFix(skills[0])
  assert.equal(result.applied.length, 1)
  assert.match(result.applied[0].to, /proper-name\.md$/)

  const entries = await readdir(root)
  assert.deepEqual(entries, ['proper-name.md'])
  // Byte-for-byte identical: a repair is a move, never an edit.
  assert.equal(await readFile(join(root, 'proper-name.md'), 'utf8'), original)
})

test('the safe fix refuses to overwrite an existing file', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  const survivor = skillDoc({ name: 'target', description: 'The file that already owns this name.' })
  await makeTree(root, {
    'source.md': skillDoc({ name: 'target', description: 'A second file claiming the same name.' }),
    'target.md': survivor,
  })

  const { skills } = await scan(home)
  const source = skills.find((skill) => skill.folder === 'source')
  const result = await applySafeFix(source)
  assert.equal(result.applied.length, 0)
  assert.equal(result.skipped.length, 1)
  // The incumbent is untouched.
  assert.equal(await readFile(join(root, 'target.md'), 'utf8'), survivor)
})

test('the safe fix does nothing when the only finding is about content', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  const body = skillDoc({ name: 'wordy', description: 'short' })
  await makeTree(root, { 'wordy/SKILL.md': body })

  const { skills } = await scan(home)
  const result = await applySafeFix(skills[0])
  assert.deepEqual(result.applied, [])
  assert.equal(await readFile(join(root, 'wordy', 'SKILL.md'), 'utf8'), body)
})

test('a chosen subset of fixes is honoured', async (t) => {
  const home = await tempDir(t)
  const root = join(home, '.dsh', 'skills')
  await makeTree(root, { 'mismatch.md': skillDoc({ name: 'renamed', description: 'A flat skill with the wrong file name.' }) })

  const { skills } = await scan(home)
  const result = await applySafeFix(skills[0], { fixes: [] })
  assert.deepEqual(result.applied, [])
  // Still there under its original name.
  assert.deepEqual(await readdir(root), ['mismatch.md'])
})
