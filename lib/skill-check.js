/**
 * Skill conformance checks and the narrow safe-fix path.
 *
 * The checks answer one question per skill: would DSH's filesystem provider and
 * the model-facing catalog accept this entry as written? Anything the provider
 * silently drops (a non-kebab name, a missing description, an unparseable
 * boolean) is reported as an error rather than discovered later as "my skill
 * does not appear".
 *
 * Safe fixes are deliberately limited to filename and directory corrections.
 * Skill prose is never rewritten: description and body text are the author's.
 */

import { readFile, readdir, rename, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { DISABLED_SUFFIX, KEBAB, isInside, listReferencedFiles, parseBoolean, parseFrontmatter } from './skill-files.js'

export const SEVERITY = Object.freeze({ error: 'error', warn: 'warn', info: 'info' })

/**
 * Check one scanned skill.
 *
 * Returns the findings plus a `fixable` list naming the safe repairs available
 * for exactly these findings.
 */
export async function checkSkill(skill) {
  const findings = []
  const push = (code, severity, message, extra = {}) => findings.push({ code, severity, message, ...extra })

  const fileName = basename(skill.path)
  const plainName = fileName.endsWith(DISABLED_SUFFIX) ? fileName.slice(0, -DISABLED_SUFFIX.length) : fileName

  if (skill.frontmatterError !== undefined) {
    push('frontmatter-invalid', SEVERITY.error, `frontmatter cannot be parsed: ${skill.frontmatterError}`)
  }
  if (skill.readError !== undefined) {
    push('file-unreadable', SEVERITY.error, `cannot read the instruction file: ${skill.readError}`)
  }

  if (skill.name.length === 0) {
    push('name-missing', SEVERITY.error, 'frontmatter has no name')
  } else if (!KEBAB.test(skill.name)) {
    push('name-not-kebab', SEVERITY.error, `name "${skill.name}" is not kebab-case (lowercase letters, digits and hyphens)`)
  } else if (skill.name.length > 64) {
    push('name-too-long', SEVERITY.warn, `name is ${skill.name.length} characters; keep it under 64`)
  }

  if (skill.description.length === 0) {
    push('description-missing', SEVERITY.error, 'frontmatter has no description; the model cannot judge when to use this skill')
  } else if (skill.description.length < 24) {
    push('description-short', SEVERITY.warn, `description is ${skill.description.length} characters; describe the task it covers`)
  } else if (skill.description.length > 500) {
    push('description-long', SEVERITY.info, `description is ${skill.description.length} characters; catalogs cap it at 500 by default`)
  }

  if (skill.invocation.invalid) {
    push('invocation-invalid', SEVERITY.error, 'disable-model-invocation or user-invocable is not a boolean')
  }
  if (!skill.invocation.modelInvocable && !skill.invocation.userInvocable) {
    push('invocation-unreachable', SEVERITY.warn, 'both surfaces are disabled, so nothing can load this skill')
  }

  // The folder name must match the declared name for the native provider's
  // flat-file layout, and for a bundle it must be a legal directory name.
  if (skill.kind === 'bundle' && skill.folder !== skill.name && KEBAB.test(skill.name)) {
    push('folder-mismatch', SEVERITY.info, `directory "${skill.folder}" differs from name "${skill.name}"; this is allowed but confusing`, {
      fixable: 'rename-directory',
    })
  }
  if (skill.kind === 'flat' && plainName !== `${skill.name}.md` && KEBAB.test(skill.name)) {
    push('filename-mismatch', SEVERITY.warn, `file "${fileName}" does not match name "${skill.name}.md"`, {
      fixable: 'rename-file',
    })
  }
  if (skill.kind === 'bundle' && plainName !== 'SKILL.md') {
    push('bundle-filename-mismatch', SEVERITY.error, `bundle instruction file is "${fileName}", expected "SKILL.md"`, {
      fixable: 'rename-file',
    })
  }

  // Declared resource references must exist.
  if (skill.readError === undefined) {
    let text = ''
    try {
      text = await readFile(skill.path, 'utf8')
    } catch {
      text = ''
    }
    const { data } = parseFrontmatter(text)
    const declared = listReferencedFiles(data, text)
    for (const reference of declared) {
      const target = resolve(skill.dir, reference)
      if (!isInside(skill.dir, target)) {
        push('reference-escapes', SEVERITY.error, `reference "${reference}" resolves outside the skill directory`)
        continue
      }
      try {
        await stat(target)
      } catch {
        push('reference-missing', SEVERITY.warn, `declared file "${reference}" does not exist`)
      }
    }
    // A `references/` folder that the body never mentions is informative only.
    try {
      const entries = await readdir(skill.dir, { withFileTypes: true })
      const resources = entries.filter((entry) => entry.isDirectory() && entry.name !== 'node_modules').map((entry) => entry.name)
      for (const folder of resources) {
        if (folder === 'references' && !text.includes('references/')) {
          push('references-unused', SEVERITY.info, 'a references/ directory exists but the body never points at it')
        }
      }
    } catch {
      // A flat skill has no own directory listing worth checking.
    }
  }

  // A parked skill is not a defect, but the UI must not read it as "broken".
  if (!skill.enabled) {
    push('disabled', SEVERITY.info, 'skill is parked as SKILL.md.disabled and is invisible to the model')
  }

  return {
    key: skill.key,
    name: skill.name,
    path: skill.path,
    findings,
    errors: findings.filter((f) => f.severity === SEVERITY.error).length,
    warnings: findings.filter((f) => f.severity === SEVERITY.warn).length,
    fixable: [...new Set(findings.map((f) => f.fixable).filter(Boolean))],
  }
}

/**
 * Check every skill, and flag names that are not unique.
 *
 * `scanSkills` already deduplicates by name, so a second copy of a name never
 * reaches `skills` — it lands in `shadowed`. Passing that list in is what makes
 * "the name is not unique" observable at all; without it the check would only
 * ever see the winner and could never report the collision.
 */
export async function checkAll(skills, { shadowed = [] } = {}) {
  const results = []
  for (const skill of skills) results.push(await checkSkill(skill))

  const byName = new Map()
  for (const result of results) {
    const list = byName.get(result.name) ?? []
    list.push(result)
    byName.set(result.name, list)
  }
  for (const [name, group] of byName) {
    if (group.length < 2) continue
    for (const result of group) {
      result.findings.push({
        code: 'name-duplicate',
        severity: SEVERITY.error,
        message: `${group.length} skills declare the name "${name}"; only the first root's copy is reachable`,
      })
      result.errors += 1
    }
  }

  // A copy that lost the dedupe is still a defect the user has to see.
  const hiddenByName = new Map()
  for (const entry of shadowed) {
    const list = hiddenByName.get(entry.name) ?? []
    list.push(entry)
    hiddenByName.set(entry.name, list)
  }
  for (const result of results) {
    const hidden = hiddenByName.get(result.name)
    if (hidden === undefined) continue
    const listed = hidden.map((entry) => entry.path).join(', ')
    result.findings.push({
      code: 'name-duplicate',
      severity: SEVERITY.error,
      message: `${hidden.length} other skill(s) declare the name "${result.name}" and are shadowed by this one: ${listed}`,
    })
    result.errors += 1
  }

  const summary = {
    total: results.length,
    withErrors: results.filter((r) => r.errors > 0).length,
    withWarnings: results.filter((r) => r.warnings > 0).length,
    clean: results.filter((r) => r.errors === 0 && r.warnings === 0).length,
  }
  return { results, summary }
}

/**
 * Apply the safe subset of fixes for one skill.
 *
 * Supported repairs:
 * - `rename-file`: make a flat file or bundle file match the declared name
 * - `rename-directory`: make a bundle's directory match the declared name
 *
 * Each rename refuses to overwrite an existing path: the caller gets an explicit
 * conflict instead of a silently destroyed skill.
 */
export async function applySafeFix(skill, { fixes } = {}) {
  const applied = []
  const skipped = []
  // An explicit list is honoured exactly, including an empty one; only an
  // omitted list means "every safe repair".
  const wanted = Array.isArray(fixes) ? new Set(fixes) : new Set(['rename-file', 'rename-directory'])
  const fileName = basename(skill.path)
  const parked = fileName.endsWith(DISABLED_SUFFIX)
  const plainName = parked ? fileName.slice(0, -DISABLED_SUFFIX.length) : fileName

  if (wanted.has('rename-file')) {
    if (skill.kind === 'bundle' && plainName !== 'SKILL.md') {
      const target = join(skill.dir, `SKILL.md${parked ? DISABLED_SUFFIX : ''}`)
      applied.push(await safeRename(skill.path, target, 'rename-file', skipped))
    } else if (skill.kind === 'flat' && KEBAB.test(skill.name) && plainName !== `${skill.name}.md`) {
      const target = join(dirname(skill.path), `${skill.name}.md${parked ? DISABLED_SUFFIX : ''}`)
      applied.push(await safeRename(skill.path, target, 'rename-file', skipped))
    } else {
      skipped.push({ fix: 'rename-file', reason: 'file name already matches' })
    }
  }

  if (wanted.has('rename-directory') && skill.kind === 'bundle' && KEBAB.test(skill.name) && skill.folder !== skill.name) {
    const target = join(dirname(skill.dir), skill.name)
    if (!isInside(skill.rootPath, target)) {
      skipped.push({ fix: 'rename-directory', reason: 'target would leave the skill root' })
    } else {
      applied.push(await safeRename(skill.dir, target, 'rename-directory', skipped))
    }
  }

  return { applied: applied.filter(Boolean), skipped }
}

async function safeRename(from, to, fix, skipped) {
  if (resolve(from) === resolve(to)) {
    skipped.push({ fix, reason: 'source and target are the same path' })
    return undefined
  }
  try {
    await stat(to)
    skipped.push({ fix, reason: `${relative(dirname(to), to)} already exists` })
    return undefined
  } catch {
    // Absent target, so the rename is safe.
  }
  await rename(from, to)
  return { fix, from, to }
}
