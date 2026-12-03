/**
 * Config store for the skill-manager plugin.
 *
 * Lives at `~/.dsh/plugins/skill-manager/config.json`. Writes are atomic
 * (temp file + rename) and serialized across processes with a directory lock,
 * so two DSH windows toggling the same switch cannot interleave a read-modify
 * write.
 *
 * `SKILL_MANAGER_HOME` overrides the base directory; the tests use it.
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const PLUGIN_ID = 'skill-manager'

const LOCK_TIMEOUT_MS = 8_000
const LOCK_STALE_MS = 10_000

/**
 * Suffix used by the `scopeOverrides` map to remember which workspace a
 * project-scoped skill belongs to: `<skill key>#workspace -> absolute path`.
 *
 * Without it a project scope would have no way back to its directory after a
 * reload, so the skill would silently become visible everywhere.
 */
export const WORKSPACE_SUFFIX = '#workspace'

/** Defaults applied to any missing field so older config files keep working. */
export const DEFAULT_CONFIG = Object.freeze({
  /** Master switch. When false the plugin scans nothing, injects nothing and registers no tool. */
  enabled: true,
  /** Inject the enabled-skill catalog before each model request. */
  injectCatalog: false,
  /**
   * `auto` skips injection while the native `skill` tool is present (DSH already
   * publishes its own catalog); `always` injects anyway; `never` disables it.
   */
  injectMode: 'auto',
  /** Extra scan roots, absolute paths, appended after the built-in roots. */
  extraSkillDirs: [],
  /** `skillKey -> 'global' | 'project'` overrides for scope display/behaviour. */
  scopeOverrides: {},
  /** GitHub API token, raises the anonymous rate limit. */
  githubToken: '',
  /** Destination for imported skills. Empty means `<dshHome>/skills`. */
  installDir: '',
  /** Collect usage counters. */
  statsEnabled: true,
  /** Delete the extracted package after an import. */
  keepImportSource: false,
  /**
   * Show the plugin as a row in the global sidebar panel list, with the same
   * content as the settings section rendered in the main column.
   *
   * Off by default: an app-wide navigation row is a bigger footprint than a
   * settings section, so it is opted into rather than imposed. The master
   * switch still wins — turning the plugin off removes the row.
   */
  panelEnabled: false,

  /**
   * Whether the composer offers a skill picker.
   *
   * On by default: it is the one control that turns "the model might pick a
   * skill" into "this skill runs this turn", and it costs one compact button.
   * The master switch still wins.
   */
  composerPicker: true,
})

function baseHome() {
  const override = process.env.SKILL_MANAGER_HOME
  if (typeof override === 'string' && override.length > 0) return override
  return join(dshHome(), 'plugins', PLUGIN_ID)
}

/**
 * The DSH home directory, i.e. the place `~/.dsh/skills` lives under.
 *
 * `DSH_HOME` wins when set, which is what the native filesystem skill provider
 * honours too, so an import lands where the model actually reads.
 */
export function dshHome(env = process.env) {
  const override = env?.DSH_HOME
  if (typeof override === 'string' && override.length > 0) return override
  return join(homedir(), '.dsh')
}

export function dataDir(home = baseHome()) {
  return home
}

export function configPath(home = baseHome()) {
  return join(home, 'config.json')
}

export function statePath(home = baseHome()) {
  return join(home, 'stats.json')
}

export function auditPath(home = baseHome()) {
  return join(home, 'audit.log')
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Rename with a short retry.
 *
 * On Windows a rename onto a file another process currently has open fails with
 * EPERM/EBUSY for a few milliseconds, which is a transient condition rather than
 * a real error: the reader is mid-`readFile` and will close it. Retrying keeps a
 * concurrent reader from turning a toggle into a failure.
 */
async function renameWithRetry(from, to, attempts = 25) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES'
      if (!transient || attempt >= attempts) throw error
      await delay(10 + attempt * 4)
    }
  }
}

/**
 * Directory-based cross-process lock. `mkdir` is atomic on every platform we
 * run on, which is the only primitive we need; a lock older than
 * `LOCK_STALE_MS` is assumed to belong to a crashed process and is reclaimed.
 */
async function withLock(home, operation) {
  const lockDir = join(home, '.config.lock')
  await mkdir(home, { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let acquired = false
  while (!acquired) {
    try {
      await mkdir(lockDir)
      acquired = true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockDir)
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lockDir, { recursive: true, force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() > deadline) {
        throw new Error(`skill-manager: timed out waiting for the config lock at ${lockDir}`)
      }
      await delay(25)
    }
  }
  try {
    return await operation()
  } finally {
    await rm(lockDir, { recursive: true, force: true })
  }
}

function normalize(raw) {
  const config = { ...DEFAULT_CONFIG }
  if (raw === null || typeof raw !== 'object') return config
  if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled
  if (typeof raw.injectCatalog === 'boolean') config.injectCatalog = raw.injectCatalog
  if (raw.injectMode === 'auto' || raw.injectMode === 'always' || raw.injectMode === 'never') {
    config.injectMode = raw.injectMode
  }
  if (Array.isArray(raw.extraSkillDirs)) {
    config.extraSkillDirs = raw.extraSkillDirs.filter((entry) => typeof entry === 'string' && entry.length > 0)
  }
  if (raw.scopeOverrides !== null && typeof raw.scopeOverrides === 'object') {
    const overrides = {}
    for (const [key, value] of Object.entries(raw.scopeOverrides)) {
      // `<skill key>#workspace` records which workspace a project-scoped skill
      // belongs to, so it is a path rather than a scope word. Dropping it (as a
      // scope-only filter would) makes every project scope unreproducible.
      if (key.endsWith(WORKSPACE_SUFFIX)) {
        if (typeof value === 'string' && value.length > 0) overrides[key] = value
      } else if (value === 'global' || value === 'project') {
        overrides[key] = value
      }
    }
    config.scopeOverrides = overrides
  }
  if (typeof raw.githubToken === 'string') config.githubToken = raw.githubToken
  if (typeof raw.installDir === 'string') config.installDir = raw.installDir
  if (typeof raw.statsEnabled === 'boolean') config.statsEnabled = raw.statsEnabled
  if (typeof raw.keepImportSource === 'boolean') config.keepImportSource = raw.keepImportSource
  if (typeof raw.panelEnabled === 'boolean') config.panelEnabled = raw.panelEnabled
  if (typeof raw.composerPicker === 'boolean') config.composerPicker = raw.composerPicker
  return config
}

/**
 * Drop every key whose value `normalize` would not accept.
 *
 * A patch is a request, not a document: an unusable value must leave the
 * previous setting alone rather than silently reset it to the default. Merging
 * an invalid `injectMode` straight in would do exactly that, because `normalize`
 * would fall back to the default for the whole field.
 */
export function sanitizePatch(patch) {
  if (patch === null || typeof patch !== 'object') return {}
  const scrubbed = {}
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue
    const requested = patch[key]
    const normalized = normalize({ ...DEFAULT_CONFIG, [key]: requested })[key]
    // `normalize` silently falls back to the field default for an unusable
    // value, which would look like "reset this setting". Only keep a field when
    // the caller asked for exactly what normalization produced.
    if (JSON.stringify(requested) !== JSON.stringify(normalized)) continue
    scrubbed[key] = normalized
  }
  return scrubbed
}

export class ConfigStore {
  #home
  #cache

  constructor(options = {}) {
    this.#home = options.home ?? baseHome()
    this.#cache = undefined
  }

  get home() {
    return this.#home
  }

  /** Read the config, filling in defaults. A corrupt file yields defaults. */
  async read() {
    if (this.#cache !== undefined) return { ...this.#cache }
    let raw
    try {
      raw = JSON.parse(await readFile(configPath(this.#home), 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.name !== 'SyntaxError') throw error
      raw = undefined
    }
    this.#cache = normalize(raw)
    return { ...this.#cache }
  }

  /**
   * Read-modify-write under the cross-process lock.
   *
   * `mutate` receives a copy of the current config and returns the next one, or
   * `undefined` to abort. The write is a temp file plus a rename, so a reader
   * never observes a partially written document.
   */
  async update(mutate) {
    const next = await withLock(this.#home, async () => {
      let current = { ...DEFAULT_CONFIG }
      try {
        current = normalize(JSON.parse(await readFile(configPath(this.#home), 'utf8')))
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.name !== 'SyntaxError') throw error
      }
      const candidate = await mutate({ ...current })
      if (candidate === undefined) return current
      const merged = normalize({ ...current, ...candidate })
      const body = `${JSON.stringify(merged, null, 2)}\n`
      const tmp = `${configPath(this.#home)}.${process.pid}.${Date.now()}.tmp`
      await mkdir(dirname(tmp), { recursive: true })
      await writeFile(tmp, body, 'utf8')
      await renameWithRetry(tmp, configPath(this.#home))
      return merged
    })
    this.#cache = next
    return { ...next }
  }

  /** Drop the in-memory copy so the next read observes another process's write. */
  invalidate() {
    this.#cache = undefined
  }
}

/** Append one audit line. Bounded file: the caller passes an already-serialized record. */
export async function appendAudit(home, record) {
  const path = auditPath(home)
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`
  try {
    await mkdir(dirname(path), { recursive: true })
    const { appendFile } = await import('node:fs/promises')
    await appendFile(path, line, 'utf8')
  } catch {
    // Audit is best effort: losing a line must not fail the user's toggle.
  }
}
