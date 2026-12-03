/**
 * Skill discovery, frontmatter parsing and the file-level enable/disable switch.
 *
 * The scanner intentionally mirrors what `@deepseek-ai/dsh-skill-filesystem`
 * discovers — directory bundles `<name>/SKILL.md` and flat `<name>.md` at a
 * root's top level — so what this page lists is what the model can actually
 * load. Disabling a skill is a real rename (`SKILL.md` ⇄ `SKILL.md.disabled`),
 * which is the only stop signal every DSH skill provider already honours.
 */

import { open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** `SKILL.md` suffix used to park a disabled skill. */
export const DISABLED_SUFFIX = '.disabled'

export const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Scan roots.
 *
 * These are exactly the directories DSH's own filesystem skill provider
 * reads. Other agents keep their skills elsewhere (Codex, Manus, WorkBuddy,
 * …) and DSH never loads those, so this page deliberately does not scan them:
 * listing skills the model cannot load would make the enable/disable switch
 * and the health report promise something that never happens.
 *
 * Order is significant: the project roots come first, so a project skill
 * shadows a user-level skill of the same name, which is what DSH does too.
 */
export const ROOT_SPECS = Object.freeze([
  { id: 'project-dsh', scope: 'project', label: 'Project .dsh', sub: ['.dsh', 'skills'] },
  { id: 'project-agents', scope: 'project', label: 'Project .agents', sub: ['.agents', 'skills'] },
  { id: 'user-dsh', scope: 'global', label: 'User .dsh', home: ['.dsh', 'skills'] },
  { id: 'user-agents', scope: 'global', label: 'User .agents', home: ['.agents', 'skills'] },
])

function home(env) {
  return env?.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : undefined
}

function expand(p, env = process.env) {
  if (typeof p !== 'string' || p.length === 0) return p
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/**
 * Resolve the scan roots for one project directory.
 *
 * `cwd` is the session's working directory; project roots resolve against it.
 * `extraSkillDirs` from the config are appended as their own `custom` roots so
 * a user can manage a directory this plugin does not know about.
 */
export function resolveRoots({ cwd, env = process.env, extraSkillDirs = [] } = {}) {
  const projectBase = cwd && cwd.length > 0 ? cwd : process.cwd()
  const dshHome = home(env) ?? join(homedir(), '.dsh')
  const agentsHome = env?.DSH_AGENTS_HOME ?? join(homedir(), '.agents')
  const roots = []
  for (const spec of ROOT_SPECS) {
    let path
    if (spec.sub) path = join(projectBase, ...spec.sub)
    else if (spec.id === 'user-dsh') path = join(dshHome, 'skills')
    else if (spec.id === 'user-agents') path = join(agentsHome, 'skills')
    else path = spec.home ? join(homedir(), ...spec.home) : undefined
    if (path === undefined) continue
    roots.push({ id: spec.id, label: spec.label, scope: spec.scope, path })
  }
  for (const dir of extraSkillDirs) {
    const resolved = expand(dir, env)
    if (typeof resolved !== 'string' || resolved.length === 0) continue
    roots.push({
      id: `custom:${resolved}`,
      label: basename(resolved) || resolved,
      scope: 'global',
      path: resolved,
      custom: true,
    })
  }
  return roots
}

/** True when `child` stays inside `parent` after resolution. */
export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function stripQuotes(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Parse the YAML subset DSH skill frontmatter uses: scalar `key: value` pairs,
 * nested `metadata:` mappings (flattened to dotted keys), and `- item` lists.
 *
 * A full YAML parser is deliberately not used: skill frontmatter is declared to
 * hold only these shapes, and a dependency-free scanner keeps the bundle
 * installable with no build step.
 */
export function parseFrontmatter(text) {
  const source = typeof text === 'string' ? text : ''
  if (!source.startsWith('---')) {
    return { data: {}, body: source, error: 'missing frontmatter block' }
  }
  const lines = source.split(/\r?\n/)
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i
      break
    }
  }
  if (end === -1) return { data: {}, body: source, error: 'unterminated frontmatter block' }

  const data = {}
  const stack = [{ indent: -1, target: data, prefix: '' }]
  let listKey = null
  let listIndent = -1

  for (let i = 1; i < end; i++) {
    const raw = lines[i]
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()

    if (line.startsWith('- ')) {
      if (listKey !== null && indent > listIndent) {
        const stackTop = stack[stack.length - 1]
        const holder = stackTop.target[listKey]
        if (Array.isArray(holder)) holder.push(stripQuotes(line.slice(2)))
      }
      continue
    }

    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const [, key, rest] = match

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const top = stack[stack.length - 1]
    const value = rest.trim()
    listKey = null

    if (value === '') {
      // Either a nested mapping or a list; decide from the next non-empty line.
      const nested = {}
      top.target[key] = nested
      stack.push({ indent, target: nested, prefix: top.prefix })
      let next = ''
      for (let j = i + 1; j < end; j++) {
        if (lines[j].trim() !== '') {
          next = lines[j].trim()
          break
        }
      }
      if (next.startsWith('- ')) listKey = key
      listIndent = indent
      // Replace the placeholder with a list when the following lines are items.
      if (next.startsWith('- ')) {
        top.target[key] = []
        stack.pop()
        listKey = key
        listIndent = indent
      }
      continue
    }

    if (value === '|' || value === '>' || value === '|-') {
      const collected = []
      let j = i + 1
      for (; j < end; j++) {
        const inner = lines[j]
        if (inner.trim() !== '' && inner.length - inner.trimStart().length <= indent) break
        collected.push(inner.trim())
      }
      top.target[key] = collected.join(value === '>' ? ' ' : '\n').trim()
      i = j - 1
      continue
    }

    top.target[key] = stripQuotes(value)
  }

  return { data, body: lines.slice(end + 1).join('\n'), error: undefined }
}

/** YAML-ish boolean: mirrors the native provider's accepted spellings. */
export function parseBoolean(value) {
  if (typeof value === 'boolean') return { value, ok: true }
  if (value === undefined || value === null || value === '') return { value: undefined, ok: true }
  const text = String(value).trim().toLowerCase()
  if (text === 'true' || text === 'yes' || text === 'on' || text === '1') return { value: true, ok: true }
  if (text === 'false' || text === 'no' || text === 'off' || text === '0') return { value: false, ok: true }
  return { value: undefined, ok: false, raw: String(value) }
}

async function pathExists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw error
  }
}

/**
 * Read one skill directory or flat markdown file into a record.
 *
 * Returns `undefined` when neither `SKILL.md` nor `SKILL.md.disabled` exists.
 * The record keeps both the raw frontmatter facts and the derived state, so the
 * UI can show the file switch beside `disable-model-invocation` instead of
 * conflating the two.
 */
export async function readSkillEntry({ dirPath, root, kind, signal }) {
  let filePath
  let plainFile
  let enabled = true
  if (kind === 'bundle') {
    plainFile = join(dirPath, 'SKILL.md')
    const parked = `${plainFile}${DISABLED_SUFFIX}`
    if (await pathExists(plainFile)) filePath = plainFile
    else if (await pathExists(parked)) {
      filePath = parked
      enabled = false
    } else return undefined
  } else {
    // A parked flat skill is `<name>.md.disabled`, so the caller may hand over
    // either the live path or the parked one. Strip the suffix first, or a
    // parked file would be treated as a plain name and get parked twice.
    plainFile = dirPath.endsWith(DISABLED_SUFFIX) ? dirPath.slice(0, -DISABLED_SUFFIX.length) : dirPath
    const parked = `${plainFile}${DISABLED_SUFFIX}`
    if (await pathExists(plainFile)) filePath = plainFile
    else if (await pathExists(parked)) {
      filePath = parked
      enabled = false
    } else return undefined
  }

  let text = ''
  let readError
  try {
    text = await readFile(filePath, { encoding: 'utf8', signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    readError = error?.message ?? String(error)
  }

  const { data, error: frontmatterError } = parseFrontmatter(text)
  const name = typeof data.name === 'string' ? data.name.trim() : ''
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  const whenToUse = typeof data.whenToUse === 'string' ? data.whenToUse.trim() : ''

  const modelFlag = parseBoolean(data['disable-model-invocation'])
  const userFlag = parseBoolean(data['user-invocable'])

  // Name the flat skill after its live path: a parked file is
  // `<name>.md.disabled`, so deriving from the handed-over path would make the
  // folder `demo-audit.md.disabled` and change the skill's identity on toggle.
  const flatBase = basename(plainFile).replace(/\.md$/, '')
  const folder = kind === 'bundle' ? basename(dirPath) : flatBase

  return {
    key: `${root.id}::${relative(root.path, kind === 'bundle' ? dirPath : plainFile) || folder}`,
    name: name.length > 0 ? name : folder,
    folder,
    description,
    whenToUse,
    path: filePath,
    dir: kind === 'bundle' ? dirPath : dirname(plainFile),
    kind,
    rootId: root.id,
    rootLabel: root.label,
    rootPath: root.path,
    scope: root.scope,
    enabled,
    invocation: {
      modelInvocable: modelFlag.value !== true,
      userInvocable: userFlag.value !== false,
      modelFlagRaw: modelFlag.ok ? modelFlag.value : modelFlag.raw,
      userFlagRaw: userFlag.ok ? userFlag.value : userFlag.raw,
      invalid: !modelFlag.ok || !userFlag.ok,
    },
    metadata: data.metadata ?? undefined,
    frontmatterError,
    readError,
  }
}

/**
 * Scan every root and return skills deduplicated by name.
 *
 * Dedup semantics match the native registry: the earlier root wins a name
 * collision, and the shadowed copies are reported in `shadowed` so the UI can
 * explain why a directory's skill does not appear as its own row.
 */
export async function scanSkills({ cwd, env, extraSkillDirs = [], signal } = {}) {
  const roots = resolveRoots({ cwd, env, extraSkillDirs })
  const scannedRoots = []
  const byName = new Map()
  const shadowed = []

  for (const root of roots) {
    const entries = await listDir(root.path)
    if (entries === undefined) {
      scannedRoots.push({ ...root, exists: false, count: 0 })
      continue
    }
    let count = 0
    const records = []
    for (const entry of entries) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
      // Dot entries are DSH bookkeeping (`.system`, backups, `.git`), so listing
      // them would show rows the model can never load.
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        const record = await readSkillEntry({ dirPath: join(root.path, entry.name), root, kind: 'bundle', signal })
        if (record !== undefined) records.push(record)
      } else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith(`.md${DISABLED_SUFFIX}`))) {
        // A disabled flat skill is `<name>.md.disabled`, which no longer ends in
        // `.md`. Skipping it would hide the row and make it impossible to turn
        // back on from the UI, so both spellings are discovered here.
        const record = await readSkillEntry({ dirPath: join(root.path, entry.name), root, kind: 'flat', signal })
        if (record !== undefined) records.push(record)
      }
    }
    records.sort((a, b) => a.name.localeCompare(b.name))
    for (const record of records) {
      count += 1
      const existing = byName.get(record.name)
      if (existing === undefined) {
        byName.set(record.name, record)
      } else {
        shadowed.push({ ...record, shadowedBy: existing.key })
      }
    }
    scannedRoots.push({ ...root, exists: true, count })
  }

  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { roots: scannedRoots, skills, shadowed }
}

/**
 * Flip one skill's file switch.
 *
 * The rename is the whole operation, so it is idempotent: asking for the state
 * the skill is already in is a no-op that still reports the observed result.
 *
 * When both spellings exist (a crashed rename, or an editor writing the parked
 * name) the operation is refused rather than applied. `fs.rename` replaces an
 * existing destination on Windows and POSIX alike, so renaming anyway would
 * silently destroy one of the two documents. The caller is told to resolve it,
 * and nothing is deleted on its behalf.
 */
export async function setSkillEnabled(skill, enabled) {
  const plain = skill.kind === 'bundle' ? join(skill.dir, 'SKILL.md') : skill.path.replace(/\.disabled$/, '')
  const parked = `${plain}${DISABLED_SUFFIX}`

  const hasPlain = await pathExists(plain)
  const hasParked = await pathExists(parked)

  if (hasPlain && hasParked) {
    throw new Error(
      `skill-manager: both ${plain} and ${parked} exist; resolve the duplicate before toggling (nothing was changed)`,
    )
  }

  if (enabled) {
    if (hasPlain) return { changed: false, path: plain, enabled: true, note: 'already enabled' }
    if (!hasParked) throw new Error(`skill-manager: neither ${plain} nor ${parked} exists`)
    await rename(parked, plain)
    return { changed: true, path: plain, enabled: true }
  }

  if (!hasPlain) return { changed: false, path: parked, enabled: false, note: 'already disabled' }
  await rename(plain, parked)
  return { changed: true, path: parked, enabled: false }
}

/** Remove a stale temp file left by an interrupted atomic write. */
export async function removeIfExists(path) {
  try {
    await unlink(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/** Read the first `limit` bytes of a file without loading a huge skill. */
export async function readHead(path, limit = 4096) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Collect the resource paths a skill declares.
 *
 * Three sources are recognised, because all three are in use in the wild:
 * frontmatter keys (`references`, `scripts`, `assets`, `files`, `resources`),
 * markdown links to relative paths, and inline backticked paths that start with
 * a known resource folder. Absolute URLs and fragments are ignored.
 */
export function listReferencedFiles(frontmatter, body = '') {
  const found = new Set()

  const collect = (value) => {
    if (typeof value === 'string') {
      for (const piece of value.split(/[,\n]/)) {
        const item = piece.trim().replace(/^["']|["']$/g, '')
        if (item.length === 0) continue
        if (/^[a-z][a-z0-9+.-]*:/i.test(item) || item.startsWith('#') || item.startsWith('/')) continue
        found.add(item)
      }
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item)
    }
  }

  for (const key of ['references', 'scripts', 'assets', 'files', 'resources', 'include']) {
    if (frontmatter !== null && typeof frontmatter === 'object' && key in frontmatter) collect(frontmatter[key])
  }

  // Markdown links `[text](path)` and images, relative only.
  const linkPattern = /\]\(([^)\s]+)\)/g
  let match
  while ((match = linkPattern.exec(body)) !== null) {
    const target = match[1]
    if (target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) continue
    found.add(target.split('#')[0])
  }

  // Backticked paths that clearly point at a bundle resource.
  const codePattern = /`([A-Za-z0-9_.\-/]+\/[A-Za-z0-9_.\-/]+)`/g
  while ((match = codePattern.exec(body)) !== null) {
    const target = match[1]
    if (!/^(references|scripts|assets|templates|examples)\//.test(target)) continue
    found.add(target)
  }

  return [...found].filter((item) => item.length > 0)
}

/** Split a path into its scope-relative display form for the UI. */
export function displayPath(rootPath, absolute) {
  const rel = relative(rootPath, absolute)
  return rel === '' ? '.' : rel.split(sep).join('/')
}
