/**
 * Usage statistics for managed skills.
 *
 * DSH has no reliable per-skill load hook a plugin can observe: the native
 * `skill` tool belongs to `@deepseek-ai/dsh-tool-skill`, and the registry does
 * not publish load counts. What this module can observe honestly is
 *
 * - agent tool calls this plugin owns (`skill_list`, `skill_enable`, …), and
 * - skills the model asked for through the native `skill` tool, seen on the
 *   `tools/result` event.
 *
 * Both are *proxy* signals, so every record carries `approximate: true` and the
 * UI labels the column accordingly. Counters are persisted to a JSON file and
 * flushed with the same atomic write the config uses.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { statePath } from './config-store.js'

const FLUSH_DELAY_MS = 400

function emptyState() {
  return { version: 1, skills: {}, tools: {}, updatedAt: undefined }
}

function normalize(raw) {
  const state = emptyState()
  if (raw === null || typeof raw !== 'object') return state
  if (raw.skills !== null && typeof raw.skills === 'object') {
    for (const [key, value] of Object.entries(raw.skills)) {
      if (value === null || typeof value !== 'object') continue
      state.skills[key] = {
        name: typeof value.name === 'string' ? value.name : key,
        loads: Number.isFinite(value.loads) ? value.loads : 0,
        toolCalls: Number.isFinite(value.toolCalls) ? value.toolCalls : 0,
        lastUsedAt: typeof value.lastUsedAt === 'string' ? value.lastUsedAt : undefined,
        firstUsedAt: typeof value.firstUsedAt === 'string' ? value.firstUsedAt : undefined,
      }
    }
  }
  if (raw.tools !== null && typeof raw.tools === 'object') {
    for (const [name, value] of Object.entries(raw.tools)) {
      if (value === null || typeof value !== 'object') continue
      state.tools[name] = {
        calls: Number.isFinite(value.calls) ? value.calls : 0,
        errors: Number.isFinite(value.errors) ? value.errors : 0,
        lastUsedAt: typeof value.lastUsedAt === 'string' ? value.lastUsedAt : undefined,
      }
    }
  }
  if (typeof raw.updatedAt === 'string') state.updatedAt = raw.updatedAt
  return state
}

export class StatsStore {
  #home
  #state
  #dirty
  #timer
  #loading

  constructor(home) {
    this.#home = home
    this.#state = emptyState()
    this.#dirty = false
    this.#timer = undefined
    this.#loading = undefined
  }

  async #ensureLoaded() {
    if (this.#loading === undefined) {
      this.#loading = (async () => {
        try {
          const raw = JSON.parse(await readFile(statePath(this.#home), 'utf8'))
          this.#state = normalize(raw)
        } catch (error) {
          if (error?.code !== 'ENOENT' && error?.name !== 'SyntaxError') throw error
          this.#state = emptyState()
        }
      })()
    }
    return this.#loading
  }

  async read() {
    await this.#ensureLoaded()
    return structuredClone(this.#state)
  }

  /** Record one load (or one proxy observation) for a skill name. */
  async recordLoad(name, { source = 'native-tool' } = {}) {
    if (typeof name !== 'string' || name.length === 0) return
    await this.#ensureLoaded()
    const now = new Date().toISOString()
    const record = this.#state.skills[name] ?? {
      name,
      loads: 0,
      toolCalls: 0,
      firstUsedAt: now,
      lastUsedAt: undefined,
    }
    record.loads += 1
    record.lastUsedAt = now
    record.firstUsedAt ??= now
    record.lastSource = source
    this.#state.skills[name] = record
    this.#scheduleFlush()
  }

  /** Record one call of a tool this plugin owns. */
  async recordToolCall(tool, { error = false } = {}) {
    await this.#ensureLoaded()
    const now = new Date().toISOString()
    const record = this.#state.tools[tool] ?? { calls: 0, errors: 0 }
    record.calls += 1
    if (error) record.errors += 1
    record.lastUsedAt = now
    this.#state.tools[tool] = record
    this.#scheduleFlush()
  }

  #scheduleFlush() {
    this.#dirty = true
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.flush()
    }, FLUSH_DELAY_MS)
    this.#timer.unref?.()
  }

  /** Write the pending counters to disk atomically. */
  async flush() {
    if (!this.#dirty) return
    this.#dirty = false
    this.#state.updatedAt = new Date().toISOString()
    const path = statePath(this.#home)
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, `${JSON.stringify(this.#state, null, 2)}\n`, 'utf8')
    await rename(tmp, path)
  }

  /** Cancel the pending timer; call on plugin unload before the final flush. */
  dispose() {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
  }
}

/**
 * Merge persisted counters onto the scanned skills.
 *
 * `never` is the zombie filter: enabled, model-invocable, and never loaded.
 * A skill with no counter record at all counts as never used, which is the
 * honest reading — the plugin has no evidence it was ever loaded.
 */
export function projectStats(skills, state, { now = Date.now() } = {}) {
  return skills.map((skill) => {
    const record = state.skills[skill.name]
    const loads = record?.loads ?? 0
    const lastUsedAt = record?.lastUsedAt
    const ageDays = lastUsedAt === undefined
      ? undefined
      : Math.floor((now - Date.parse(lastUsedAt)) / 86_400_000)
    return {
      key: skill.key,
      name: skill.name,
      loads,
      lastUsedAt,
      ageDays,
      neverUsed: loads === 0,
      approximate: true,
    }
  })
}

/** Summarize the whole catalog for the statistics view. */
export function summarize(skills, state, { now = Date.now() } = {}) {
  const projected = projectStats(skills, state, { now })
  const byKey = new Map(projected.map((row) => [row.key, row]))
  const zombies = skills
    .filter((skill) => skill.enabled && skill.invocation.modelInvocable)
    .filter((skill) => byKey.get(skill.key)?.neverUsed === true)
    .map((skill) => ({
      key: skill.key,
      name: skill.name,
      rootLabel: skill.rootLabel,
      description: skill.description,
    }))

  const total = skills.length
  const enabled = skills.filter((skill) => skill.enabled).length
  const used = projected.filter((row) => !row.neverUsed).length
  const toolCalls = Object.entries(state.tools ?? {}).map(([name, value]) => ({
    name,
    calls: value.calls,
    errors: value.errors,
    lastUsedAt: value.lastUsedAt,
  }))
  toolCalls.sort((a, b) => b.calls - a.calls)

  return {
    total,
    enabled,
    disabled: total - enabled,
    used,
    neverUsed: total - used,
    approximate: true,
    updatedAt: state.updatedAt,
    zombieCount: zombies.length,
    zombies,
    toolCalls,
    rows: projected,
  }
}
