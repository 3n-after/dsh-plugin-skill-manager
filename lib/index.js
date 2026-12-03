/**
 * dsh-plugin-skill-manager — Host half.
 *
 * One settings page, one HTTP API, and one set of model-callable tools that
 * together manage the local skill tree DSH actually reads:
 *
 *   <project>/.dsh/skills, <project>/.agents/skills,
 *   ~/.dsh/skills, ~/.agents/skills
 *
 * Three deliberate constraints shape the design:
 *
 * 1. The master switch is a real gate, not a cosmetic boolean. While it is off
 *    the plugin performs no scan, contributes no prompt text, and its tools
 *    report themselves unavailable through `tools.register({ when })`.
 * 2. Disabling a skill is a rename (`SKILL.md` ⇄ `SKILL.md.disabled`), the one
 *    stop signal every DSH skill provider already honours. Nothing is deleted,
 *    so every toggle is reversible from the file system alone.
 * 3. Imports never touch disk before a preview is approved, and every archive
 *    path is validated before a byte is extracted.
 *
 * `ctx.skills` is used when present, only to cross-check what this plugin found
 * against what the registry would actually serve. Its absence degrades the page
 * to file management instead of failing the plugin.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG,
  ConfigStore,
  PLUGIN_ID,
  WORKSPACE_SUFFIX,
  appendAudit,
  configPath,
  dataDir,
  dshHome,
  sanitizePatch,
} from './config-store.js'
import { isInside, scanSkills, setSkillEnabled } from './skill-files.js'
import { applySafeFix, checkAll } from './skill-check.js'
import { StatsStore, summarize } from './skill-stats.js'
import { MAX_ARCHIVE_BYTES, diffPlan, installSkill, planArchive } from './skill-zip.js'
import {
  describeMarketError,
  downloadRepositoryZip,
  inspectRepository,
  planFromRepositoryZip,
  searchRepositories,
} from './github-market.js'

export const name = 'skill-manager'

const ROUTE_PREFIX = `/${PLUGIN_ID}`
const MAX_JSON_BODY = 1 * 1024 * 1024
const MAX_UPLOAD_BODY = MAX_ARCHIVE_BYTES + 1024
/**
 * How long a previewed archive stays on disk.
 *
 * The page previews a ZIP and then confirms it; re-uploading a 60 MiB archive
 * just to act on the preview would double the transfer for no gain, so the
 * bytes are kept under a single-use token instead.
 */
const UPLOAD_TTL_MS = 30 * 60 * 1000

/** Tools this plugin owns; used for stats attribution and guard checks. */
const OWNED_TOOLS = [
  'skill_list',
  'skill_enable',
  'skill_disable',
  'skill_bulk_toggle',
  'skill_import_zip',
  'skill_check',
  'skill_search_github',
  'skill_install_github',
]

function text(message) {
  return [{ type: 'text', text: message }]
}

/** A structured success/failure envelope for every HTTP answer. */
function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(payload)
}

function sendError(res, status, code, message, extra = {}) {
  send(res, status, { ok: false, error: { code, message, ...extra } })
}

async function readBody(req, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      const error = new Error(`request body exceeds ${limit} bytes`)
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req) {
  const buffer = await readBody(req, MAX_JSON_BODY)
  if (buffer.length === 0) return {}
  try {
    const parsed = JSON.parse(buffer.toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const error = new Error('request body must be a JSON object')
      error.code = 'BODY_NOT_OBJECT'
      throw error
    }
    return parsed
  } catch (error) {
    if (error.code !== undefined) throw error
    const wrapped = new Error(`request body is not valid JSON: ${error.message}`)
    wrapped.code = 'BODY_NOT_JSON'
    throw wrapped
  }
}

/** Only same-machine callers may drive the API. */
function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? ''
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address.startsWith('127.')
  )
}

/**
 * Reject a state-changing request that a browser sent from another origin.
 *
 * The web GUI is same-origin, so a valid request either carries no Origin (a
 * CLI client) or one matching the server's own origin.
 */
function originAllowed(req, origin) {
  const header = req.headers.origin
  if (typeof header !== 'string' || header.length === 0) return true
  return header === origin
}

export async function apply(ctx, rawConfig = {}) {
  const home = dataDir()
  const configStore = new ConfigStore({ home })
  const stats = new StatsStore(home)

  // Seed the persisted document from the row's config on first run so a
  // composition that ships defaults is reflected in the page immediately.
  let config = await configStore.read()
  if (Object.keys(rawConfig ?? {}).length > 0) {
    const seeded = { ...config, ...rawConfig }
    config = await configStore.update((current) => ({ ...current, ...seeded }))
  }

  const logger = ctx.logger ?? console

  /**
   * Re-read the persisted document, but only when the file actually changed.
   *
   * `when`, the prompt thunk and the injection gate are all synchronous and are
   * consulted outside any request, so they read this cached object. A cheap
   * mtime probe keeps that cache honest when a second DSH window edits the
   * settings — and stays far below the cost of a directory scan.
   */
  let configMtime = 0
  const syncConfig = async () => {
    try {
      const info = await stat(configPath(home))
      if (info.mtimeMs === configMtime) return config
      configMtime = info.mtimeMs
    } catch {
      // No document yet: the defaults already in `config` stand.
      return config
    }
    configStore.invalidate()
    config = await configStore.read()
    return config
  }

  /** Read the live config; the cache is dropped so another window's write wins. */
  const readConfig = async () => {
    configStore.invalidate()
    config = await configStore.read()
    try {
      configMtime = (await stat(configPath(home))).mtimeMs
    } catch {
      configMtime = 0
    }
    return config
  }

  const cwdOf = () => {
    try {
      const agents = ctx.get('agents')
      const agent = agents?.currentInitiator?.()
      if (agent !== undefined) {
        const dir = ctx.get('workingDirectory')?.get?.(agent)
        if (typeof dir === 'string' && dir.length > 0) return dir
      }
    } catch {
      // Working-directory lookup is best effort; the process cwd is the fallback.
    }
    return process.cwd()
  }

  /**
   * Project the configured scope onto a scan.
   *
   * A project-scoped skill must stop being offered outside its workspace, and
   * the cheapest honest way to do that without moving files is to drop it from
   * the projection for every other cwd.
   */
  const applyScope = (skills, cwd) => {
    const overrides = config.scopeOverrides ?? {}
    const cwdKey = cwd.replace(/\\/g, '/').toLowerCase()
    return skills.filter((skill) => {
      const override = overrides[skill.key]
      if (override === undefined || override === 'global') return true
      if (override === 'project') {
        const target = String(overrides[`${skill.key}#workspace`] ?? cwdKey)
        return String(target).replace(/\\/g, '/').toLowerCase() === cwdKey
      }
      return true
    })
  }

  const installDir = (current = config) =>
    current.installDir && current.installDir.length > 0
      ? current.installDir
      : join(dshHome(process.env), 'skills')

  const scan = async (signal) => {
    const current = config
    const cwd = cwdOf()
    const result = await scanSkills({
      cwd,
      extraSkillDirs: current.extraSkillDirs,
      signal,
    })
    return { ...result, skills: applyScope(result.skills, cwd) }
  }

  /** Cross-check against the native registry when it is mounted. */
  const registryNames = async () => {
    const skills = ctx.get('skills')
    if (skills === undefined) return undefined
    try {
      const list = await skills.list({ cwd: cwdOf() })
      return new Set(list.map((entry) => entry.name))
    } catch {
      return undefined
    }
  }

  const audit = async (action, detail) => {
    await appendAudit(home, { action, plugin: PLUGIN_ID, ...detail })
  }

  // ── HTTP API ───────────────────────────────────────────────────────────────

  /**
   * Admission for every HTTP call.
   *
   * The persisted document is re-read here rather than trusted from the closure
   * so a second DSH window toggling the master switch takes effect immediately.
   */
  const guard = async (req, res, { write = false } = {}) => {
    if (!isLoopback(req)) {
      sendError(res, 403, 'FORBIDDEN', 'The skill manager API only answers requests from this machine.')
      return false
    }
    const current = await readConfig()
    if (write) {
      const origin = ctx.get('webServer')?.getOrigin?.() ?? ''
      if (!originAllowed(req, origin)) {
        sendError(res, 403, 'CROSS_ORIGIN', 'State-changing requests must come from the web GUI origin.')
        return false
      }
      if (!current.enabled) {
        sendError(res, 403, 'PLUGIN_DISABLED', 'The skill manager plugin is turned off. Enable it in settings first.')
        return false
      }
    }
    return true
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const disposers = []
      const add = (spec) => disposers.push(webCtx.webServer.register(spec))

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills`,
        handler: async (req, res) => {
          if (req.method !== 'GET') return sendError(res, 405, 'METHOD', 'Use GET.')
          if (!(await guard(req, res))) return
          if (!config.enabled) return send(res, 200, { ok: true, enabled: false, skills: [], roots: [] })
          try {
            const { skills, roots, shadowed } = await scan()
            const state = await stats.read()
            const registry = await registryNames()
            const rows = skills.map((skill) => ({
              ...skill,
              inRegistry: registry === undefined ? undefined : registry.has(skill.name),
              loads: state.skills[skill.name]?.loads ?? 0,
              lastUsedAt: state.skills[skill.name]?.lastUsedAt,
            }))
            send(res, 200, {
              ok: true,
              enabled: true,
              registryAvailable: registry !== undefined,
              skills: rows,
              roots,
              shadowed,
              config,
            })
          } catch (error) {
            logger.warn?.(`skill-manager: scan failed: ${error?.message ?? String(error)}`)
            sendError(res, 500, 'SCAN_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/toggle`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use POST.')
          if (!(await guard(req, res, { write: true }))) return
          try {
            const body = await readJson(req)
            const key = typeof body.key === 'string' ? body.key : ''
            if (key.length === 0) return sendError(res, 400, 'BAD_REQUEST', 'key is required')
            const { skills } = await scan()
            const skill = skills.find((candidate) => candidate.key === key)
            if (skill === undefined) return sendError(res, 404, 'NOT_FOUND', `no skill with key "${key}"`)
            const target = typeof body.enabled === 'boolean' ? body.enabled : !skill.enabled
            const result = await setSkillEnabled(skill, target)
            await audit('toggle', { key, name: skill.name, enabled: target, path: result.path })
            send(res, 200, { ok: true, result, skill: { ...skill, enabled: target } })
          } catch (error) {
            sendError(res, 500, 'TOGGLE_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/bulk-toggle`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use POST.')
          if (!(await guard(req, res, { write: true }))) return
          try {
            const body = await readJson(req)
            const rootId = typeof body.rootId === 'string' ? body.rootId : ''
            if (rootId.length === 0) return sendError(res, 400, 'BAD_REQUEST', 'rootId is required')
            if (typeof body.enabled !== 'boolean') return sendError(res, 400, 'BAD_REQUEST', 'enabled must be a boolean')
            const { skills } = await scan()
            const group = skills.filter((skill) => skill.rootId === rootId)
            const changed = []
            const failed = []
            for (const skill of group) {
              if (skill.enabled === body.enabled) continue
              try {
                const result = await setSkillEnabled(skill, body.enabled)
                changed.push({ key: skill.key, name: skill.name, path: result.path })
              } catch (error) {
                failed.push({ key: skill.key, name: skill.name, error: error?.message ?? String(error) })
              }
            }
            await audit('bulk-toggle', { rootId, enabled: body.enabled, changed: changed.length, failed: failed.length })
            send(res, 200, { ok: failed.length === 0, changed, failed, total: group.length })
          } catch (error) {
            sendError(res, 500, 'BULK_TOGGLE_FAILED', error?.message ?? String(error))
          }
        },
      })

      /**
       * Preview an archive. The body is either a raw ZIP
       * (`content-type: application/zip`) or JSON carrying base64 bytes, so a
       * browser can use `fetch` with a `File` and a CLI can post a path-free
       * payload.
       */
      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/import/preview`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use POST.')
          if (!(await guard(req, res, { write: true }))) return
          try {
            const body = await readImportBody(req)
            const plan = planArchive(body.buffer, { origin: 'upload' })
            const { skills } = await scan()
            const diff = diffPlan(plan, skills)
            // Nothing is written to a skill directory yet, but the bytes are
            // parked so the confirm step does not need a second upload.
            const archiveToken = plan.skills.length === 0 ? undefined : await stageArchive(body.buffer)
            void sweepUploads()
            send(res, 200, {
              ok: true,
              enabled: true,
              archiveToken,
              target: installDir(),
              skills: diff,
              problems: plan.problems,
              entryCount: plan.entries,
            })
          } catch (error) {
            sendError(res, 400, error?.code ?? 'PREVIEW_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/import/zip`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use POST.')
          if (!(await guard(req, res, { write: true }))) return
          try {
            // The upload page previews first and then confirms by ticket, so the
            // archive is transferred once. A raw ZIP or base64 body still works
            // for one-shot imports from a CLI.
            const body = await readJson(req)
            const archiveToken = typeof body.archiveToken === 'string' ? body.archiveToken : undefined
            const buffer = archiveToken !== undefined
              ? await readStagedArchive(archiveToken)
              : Buffer.from(typeof body.archive === 'string' ? body.archive : '', 'base64')
            if (buffer.length === 0) {
              return sendError(res, 400, 'BAD_REQUEST', 'archiveToken or archive (base64) is required')
            }
            if (buffer.length > MAX_ARCHIVE_BYTES) {
              return sendError(res, 400, 'ZIP_TOO_LARGE', `the archive is ${buffer.length} bytes; the limit is ${MAX_ARCHIVE_BYTES}`)
            }
            const decisions = Array.isArray(body.decisions) ? body.decisions : []
            const target = (typeof body.target === 'string' && body.target.length > 0 ? body.target : undefined) ?? installDir()

            const plan = planArchive(buffer, { origin: archiveToken !== undefined ? 'upload' : 'payload' })
            if (plan.skills.length === 0) {
              return send(res, 200, {
                ok: false,
                installed: [],
                skipped: [],
                failed: [],
                target,
                problems: plan.problems,
                error: { code: 'NO_SKILLS', message: 'the archive contains no SKILL.md or flat .md skill' },
              })
            }
            const { skills } = await scan()
            const diff = diffPlan(plan, skills)
            const byName = new Map(plan.skills.map((skill) => [skill.name, skill]))

            const installed = []
            const skipped = []
            const failed = []
            for (const row of diff) {
              const decision = decisions.find((entry) => entry?.name === row.name)
              const action = decision?.action ?? row.action
              if (action !== 'install' && action !== 'overwrite') {
                skipped.push({
                  name: row.name,
                  reason: action === 'skip' ? 'skipped by request' : row.status === 'duplicate' ? 'already installed' : 'skipped',
                })
                continue
              }
              const skill = byName.get(row.name)
              if (skill === undefined) continue
              try {
                const result = await installSkill({ buffer, skill, destination: target })
                installed.push({ name: row.name, path: result.path, overwrote: row.status === 'duplicate' })
              } catch (error) {
                failed.push({ name: row.name, error: error?.message ?? String(error) })
              }
            }
            // The staged bytes are the user's upload; keeping them is a debugging
            // aid, not the default. Sweeping still removes them after an hour.
            if (archiveToken !== undefined && config.keepImportSource !== true) {
              await rm(join(uploadDir(), `${archiveToken}.zip`), { force: true })
            }
            await audit('import', { target, installed: installed.length, skipped: skipped.length, failed: failed.length })
            send(res, 200, { ok: failed.length === 0, installed, skipped, failed, target, problems: plan.problems })
          } catch (error) {
            sendError(res, 400, error?.code ?? 'IMPORT_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/check`,
        handler: async (req, res) => {
          if (req.method !== 'GET') return sendError(res, 405, 'METHOD', 'Use GET.')
          if (!(await guard(req, res))) return
          if (!config.enabled) return send(res, 200, { ok: true, enabled: false, results: [], summary: null })
          try {
            const { skills, shadowed } = await scan()
            const { results, summary } = await checkAll(skills, { shadowed })
            send(res, 200, { ok: true, results, summary })
          } catch (error) {
            sendError(res, 500, 'CHECK_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/check/fix`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use POST.')
          if (!(await guard(req, res, { write: true }))) return
          try {
            const body = await readJson(req)
            const key = typeof body.key === 'string' ? body.key : ''
            if (key.length === 0) return sendError(res, 400, 'BAD_REQUEST', 'key is required')
            const { skills } = await scan()
            const skill = skills.find((candidate) => candidate.key === key)
            if (skill === undefined) return sendError(res, 404, 'NOT_FOUND', `no skill with key "${key}"`)
            if (!isInside(skill.rootPath, skill.path)) {
              return sendError(res, 400, 'OUTSIDE_ROOT', 'this skill is not inside its own root')
            }
            const result = await applySafeFix(skill, { fixes: Array.isArray(body.fixes) ? body.fixes : undefined })
            await audit('check-fix', { key, name: skill.name, applied: result.applied.length })
            send(res, 200, { ok: true, ...result })
          } catch (error) {
            sendError(res, 500, 'FIX_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/skills/stats`,
        handler: async (req, res) => {
          if (req.method !== 'GET') return sendError(res, 405, 'METHOD', 'Use GET.')
          if (!(await guard(req, res))) return
          if (!config.enabled) return send(res, 200, { ok: true, enabled: false, summary: null })
          try {
            const { skills } = await scan()
            const state = await stats.read()
            send(res, 200, { ok: true, summary: summarize(skills, state), state })
          } catch (error) {
            sendError(res, 500, 'STATS_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/config`,
        handler: async (req, res) => {
          if (req.method === 'GET') {
            if (!(await guard(req, res))) return
            const current = await readConfig()
            send(res, 200, {
              ok: true,
              config: current,
              paths: { home, config: configPath(home), installDir: installDir(current) },
              defaults: DEFAULT_CONFIG,
            })
            return
          }
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use GET or POST.')
          // Turning the plugin back on has to work while it is off, so this one
          // write only enforces "same machine" and "same origin", not `enabled`.
          if (!isLoopback(req)) {
            return sendError(res, 403, 'FORBIDDEN', 'The skill manager API only answers requests from this machine.')
          }
          const origin = ctx.get('webServer')?.getOrigin?.() ?? ''
          if (!originAllowed(req, origin)) {
            return sendError(res, 403, 'CROSS_ORIGIN', 'State-changing requests must come from the web GUI origin.')
          }
          try {
            const body = await readJson(req)
            const requested = body.config ?? body
            // A patch is a request, not a whole document: a field with an
            // unusable value must keep its previous setting instead of being
            // normalized back to the default behind the caller's back.
            const patch = sanitizePatch(requested)
            const refused = Object.keys(requested ?? {}).filter((key) => !(key in patch))
            const next = await configStore.update((current) => ({ ...current, ...patch }))
            config = next
            // The catalog follows the master switch immediately, without waiting
            // for the next skill-provider notification.
            await refreshCatalogText()
            await audit('config', { keys: Object.keys(patch), refused })
            send(res, 200, {
              ok: true,
              config: next,
              refused,
              paths: { home, config: configPath(home), installDir: installDir(next) },
            })
          } catch (error) {
            sendError(res, 400, 'CONFIG_FAILED', error?.message ?? String(error))
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/github/search`,
        handler: async (req, res) => {
          if (req.method !== 'GET') return sendError(res, 405, 'METHOD', 'Use GET.')
          if (!(await guard(req, res))) return
          // Search reaches the network on the user's behalf, so a switched-off
          // plugin must not perform it at all.
          if (!config.enabled) return send(res, 200, { ok: false, enabled: false, results: [], codeResults: [], warnings: [] })
          const url = new URL(req.url ?? '/', 'http://localhost')
          const query = url.searchParams.get('q') ?? ''
          try {
            const result = await searchRepositories(query, { token: config.githubToken })
            send(res, 200, { ok: true, ...result })
          } catch (error) {
            const described = describeMarketError(error)
            send(res, 200, { ok: false, error: described, results: [], codeResults: [] })
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/github/install`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return sendError(res, 405, 'METHOD', 'Use POST.')
          if (!(await guard(req, res, { write: true }))) return
          try {
            const body = await readJson(req)
            const spec = typeof body.repo === 'string' ? body.repo : ''
            if (spec.length === 0) return sendError(res, 400, 'BAD_REQUEST', 'repo is required')
            const subpath = typeof body.subpath === 'string' ? body.subpath : undefined

            if (body.preview === true) {
              const buffer = await downloadRepositoryZip(spec, { token: config.githubToken, ref: body.ref })
              const plan = planFromRepositoryZip(buffer, { origin: `github:${spec}`, subpath })
              const { skills } = await scan()
              send(res, 200, {
                ok: true,
                repo: spec,
                target: installDir(),
                skills: diffPlan(plan, skills),
                problems: plan.problems,
                dropped: plan.droppedFromOtherPaths ?? [],
                size: buffer.length,
              })
              return
            }

            const buffer = await downloadRepositoryZip(spec, { token: config.githubToken, ref: body.ref })
            const plan = planFromRepositoryZip(buffer, { origin: `github:${spec}`, subpath })
            const { skills } = await scan()
            const diff = diffPlan(plan, skills)
            const byName = new Map(plan.skills.map((skill) => [skill.name, skill]))
            const decisions = Array.isArray(body.decisions) ? body.decisions : []
            const target = installDir()
            const installed = []
            const skipped = []
            for (const row of diff) {
              const decision = decisions.find((entry) => entry?.name === row.name)
              const action = decision?.action ?? row.action
              if (action !== 'install' && action !== 'overwrite') {
                skipped.push({
                  name: row.name,
                  reason: action === 'skip' ? 'skipped by request' : row.status === 'duplicate' ? 'already installed' : 'skipped',
                })
                continue
              }
              const skill = byName.get(row.name)
              if (skill === undefined) continue
              const result = await installSkill({ buffer, skill, destination: target })
              installed.push({ name: row.name, path: result.path, overwrote: row.status === 'duplicate' })
            }
            await audit('github-install', { repo: spec, installed: installed.length })
            send(res, 200, { ok: true, installed, skipped, target })
          } catch (error) {
            const described = describeMarketError(error)
            sendError(res, 400, described.code, described.message, { details: described.details })
          }
        },
      })

      add({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/github/inspect`,
        handler: async (req, res) => {
          if (req.method !== 'GET') return sendError(res, 405, 'METHOD', 'Use GET.')
          if (!(await guard(req, res))) return
          // Even a read makes an outbound request, so the master switch has to
          // silence it too: "off" must mean no network egress, not just no UI.
          if (!config.enabled) return send(res, 200, { ok: false, enabled: false, error: { code: 'PLUGIN_DISABLED', message: 'The skill manager plugin is turned off.' } })
          const url = new URL(req.url ?? '/', 'http://localhost')
          const repo = url.searchParams.get('repo') ?? ''
          if (repo.length === 0) {
            return sendError(res, 400, 'BAD_REQUEST', 'repo is required, for example owner/repo')
          }
          try {
            const result = await inspectRepository(repo, { token: config.githubToken })
            send(res, 200, { ok: true, ...result })
          } catch (error) {
            const described = describeMarketError(error)
            send(res, 200, { ok: false, error: described })
          }
        },
      })

      return () => {
        for (const dispose of disposers) dispose()
      }
    })
  })

  // ── Preview staging ───────────────────────────────────────────────────────

  const uploadDir = () => join(home, 'uploads')

  /**
   * Keep a previewed archive so the confirm step can act on it without a second
   * upload. The token is the file name, which is a random UUID and therefore
   * never attacker-chosen.
   */
  const stageArchive = async (buffer) => {
    const dir = uploadDir()
    await mkdir(dir, { recursive: true })
    const token = randomUUID()
    await writeFile(join(dir, `${token}.zip`), buffer)
    return token
  }

  /** Drop staged archives past their TTL; called opportunistically, never throws. */
  const sweepUploads = async () => {
    const dir = uploadDir()
    try {
      const entries = await readdir(dir)
      const now = Date.now()
      for (const entry of entries) {
        const path = join(dir, entry)
        try {
          const info = await stat(path)
          if (now - info.mtimeMs > UPLOAD_TTL_MS) await rm(path, { force: true })
        } catch {
          // A concurrent installer may have consumed this file already.
        }
      }
    } catch {
      // No staging directory yet, or an unreadable one: nothing to sweep.
    }
  }

  /** Read a staged archive by token, or throw a structured 400. */
  const readStagedArchive = async (token) => {
    if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) {
      const error = new Error('archiveToken is malformed')
      error.code = 'BAD_REQUEST'
      throw error
    }
    try {
      return await readFile(join(uploadDir(), `${token}.zip`))
    } catch {
      const error = new Error('the previewed archive has expired; upload it again')
      error.code = 'UPLOAD_EXPIRED'
      throw error
    }
  }

  /**
   * Decode an import body into `{ buffer, decisions, target }`.
   *
   * Two encodings are accepted so both halves of the product can share one
   * handler: JSON `{ archive: <base64>, decisions, target }` from the page, and
   * a raw `application/zip` body from a CLI (`curl --data-binary @skill.zip`).
   */
  async function readImportBody(req) {
    const contentType = String(req.headers['content-type'] ?? '')
    if (contentType.includes('application/json')) {
      const body = await readJson(req)
      const base64 = typeof body.archive === 'string' ? body.archive : ''
      if (base64.length === 0) {
        const error = new Error('archive (base64) is required in a JSON import body')
        error.code = 'BAD_REQUEST'
        throw error
      }
      const buffer = Buffer.from(base64, 'base64')
      if (buffer.length === 0) {
        const error = new Error('the archive decoded to zero bytes')
        error.code = 'BAD_REQUEST'
        throw error
      }
      if (buffer.length > MAX_ARCHIVE_BYTES) {
        const error = new Error(`the archive is ${buffer.length} bytes; the limit is ${MAX_ARCHIVE_BYTES}`)
        error.code = 'ZIP_TOO_LARGE'
        throw error
      }
      return {
        buffer,
        decisions: Array.isArray(body.decisions) ? body.decisions : [],
        target: typeof body.target === 'string' && body.target.length > 0 ? body.target : undefined,
      }
    }
    const buffer = await readBody(req, MAX_UPLOAD_BODY)
    if (buffer.length === 0) {
      const error = new Error('request body is empty')
      error.code = 'BAD_REQUEST'
      throw error
    }
    if (buffer.length > MAX_ARCHIVE_BYTES) {
      const error = new Error(`the archive is ${buffer.length} bytes; the limit is ${MAX_ARCHIVE_BYTES}`)
      error.code = 'ZIP_TOO_LARGE'
      throw error
    }
    return { buffer, decisions: [], target: undefined }
  }

  // ── Prompt injection ──────────────────────────────────────────────────────

  /**
   * Does the native `skill` tool already publish a catalog?
   *
   * `@deepseek-ai/dsh-tool-skill` injects its own `<available_skills>` message
   * before the first request whenever it is visible. Injecting a second list
   * would duplicate every name and waste the context budget, so `injectMode:
   * 'auto'` defers to it.
   */
  const nativeCatalogActive = () => {
    const tools = ctx.get('tools')
    if (tools === undefined) return false
    try {
      return tools.get('skill') !== undefined
    } catch {
      return false
    }
  }

  const catalogEnabled = () => {
    if (!config.enabled) return false
    if (config.injectMode === 'never') return false
    if (config.injectCatalog === false && config.injectMode !== 'always') return false
    if (config.injectMode === 'auto' && nativeCatalogActive()) return false
    return true
  }

  let catalogText = ''

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() =>
      promptCtx.systemPrompt.section({
        name: `plugin:${PLUGIN_ID}:catalog`,
        // Sits after the built-in sections so the catalog reads as an appendix
        // to whatever DSH already assembled, never as a replacement for it.
        order: 700,
        // A thunk is re-read on every assembly, so toggling a skill or the
        // master switch takes effect on the next model request without a reload.
        text: () => catalogText,
      }),
    )
  })

  const refreshCatalogText = async () => {
    if (!catalogEnabled()) {
      catalogText = ''
      return
    }
    try {
      const { skills } = await scan()
      const usable = skills.filter((skill) => skill.enabled && skill.invocation.modelInvocable)
      if (usable.length === 0) {
        catalogText = ''
        return
      }
      const lines = usable.map((skill) => {
        const purpose = skill.whenToUse.length > 0 ? skill.whenToUse : skill.description
        return `- \`${skill.name}\` — ${purpose.replace(/\s+/g, ' ').slice(0, 300)} (load with \`skill\`)`
      })
      catalogText = [
        'Enabled skills installed on this machine (name, purpose, how to invoke):',
        '',
        ...lines,
        '',
        'Load a skill with the `skill` tool before following it; do not infer its instructions from this summary.',
      ].join('\n')
    } catch (error) {
      logger.warn?.(`skill-manager: catalog refresh failed: ${error?.message ?? String(error)}`)
      catalogText = ''
    }
  }

  // ── Agent tools ───────────────────────────────────────────────────────────

  const tools = ctx.get('tools')
  if (tools !== undefined) {
    const gate = () => ({ when: () => config.enabled })

    const register = (definition) => {
      try {
        const dispose = tools.register(definition, gate())
        ctx.effect(() => dispose)
      } catch (error) {
        logger.warn?.(`skill-manager: cannot register ${definition.name}: ${error?.message ?? String(error)}`)
      }
    }

    const listPayload = (payload) => ({
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          enabled: { type: 'boolean' },
          skills: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string' },
                whenToUse: { type: 'string' },
                path: { type: 'string' },
                rootLabel: { type: 'string' },
                rootPath: { type: 'string' },
                scope: { type: 'string' },
                enabled: { type: 'boolean' },
                modelInvocable: { type: 'boolean' },
                loads: { type: 'number' },
                lastUsedAt: { type: 'string' },
              },
              required: ['key', 'name', 'enabled'],
              additionalProperties: true,
            },
          },
          total: { type: 'number' },
          note: { type: 'string' },
        },
        required: ['ok', 'skills', 'total'],
        additionalProperties: true,
      },
      render(_args, value) {
        const record = value !== null && typeof value === 'object' ? value : {}
        if (record.ok !== true) return text(typeof record.error === 'string' ? record.error : 'skill list unavailable')
        const rows = Array.isArray(record.skills) ? record.skills : []
        if (rows.length === 0) return text('No skills are installed in the scanned directories.')
        const lines = rows.map((row) => {
          const state = row.enabled === true ? 'enabled' : 'disabled'
          // `` is a real value that means "no whenToUse", so ?? would keep the
          // blank and render an empty purpose. Fall back on emptiness instead.
          const purpose = String(row.whenToUse ?? '').trim() || String(row.description ?? '').trim()
          return `- \`${row.name}\` (${state}, ${row.rootLabel ?? 'unknown root'}) — ${String(purpose).slice(0, 200)}`
        })
        const note = typeof record.note === 'string' ? `\n\n${record.note}` : ''
        return text(`${rows.length} skill(s):\n\n${lines.join('\n')}${note}`)
      },
    })

    register({
      name: 'skill_list',
      description:
        'List the skills installed in the four DSH skill directories, with each skill\'s purpose, origin, scope and on/off state. Use it before deciding whether a capability already exists on this machine.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Case-insensitive substring filter over name, purpose and path.' },
          root: { type: 'string', description: 'Only return skills from this root id, for example "user-dsh".' },
          enabled: {
            type: 'string',
            enum: ['all', 'enabled', 'disabled'],
            description: 'Filter by on/off state. Defaults to "all".',
          },
          neverUsed: { type: 'boolean', description: 'Only return skills with no recorded use.' },
        },
        additionalProperties: false,
      },
      output: listPayload(),
      isConcurrencySafe: () => true,
      async execute(args) {
        await stats.recordToolCall('skill_list')
        const current = await readConfig()
        if (!current.enabled) {
          return { ok: false, enabled: false, skills: [], total: 0, note: 'The skill manager plugin is turned off.' }
        }
        const { skills, roots, shadowed } = await scan()
        const state = await stats.read()
        const query = typeof args?.query === 'string' ? args.query.toLowerCase() : undefined
        const root = typeof args?.root === 'string' ? args.root : undefined
        const mode = args?.enabled === 'enabled' || args?.enabled === 'disabled' ? args.enabled : 'all'

        const filtered = skills.filter((skill) => {
          if (root !== undefined && skill.rootId !== root) return false
          if (mode === 'enabled' && !skill.enabled) return false
          if (mode === 'disabled' && skill.enabled) return false
          if (args?.neverUsed === true && (state.skills[skill.name]?.loads ?? 0) > 0) return false
          if (query !== undefined) {
            const haystack = `${skill.name} ${skill.description} ${skill.whenToUse} ${skill.path}`.toLowerCase()
            if (!haystack.includes(query)) return false
          }
          return true
        })

        return {
          ok: true,
          enabled: true,
          total: filtered.length,
          roots,
          skills: filtered.map((skill) => ({
            key: skill.key,
            name: skill.name,
            description: skill.description,
            whenToUse: skill.whenToUse,
            path: skill.path,
            rootLabel: skill.rootLabel,
            rootPath: skill.rootPath,
            scope: skill.scope,
            enabled: skill.enabled,
            modelInvocable: skill.invocation.modelInvocable,
            loads: state.skills[skill.name]?.loads ?? 0,
            // Omitted rather than null/undefined: tool results are serialised as
            // lossless JSON, which rejects undefined outright. A skill that has
            // never been used simply has no timestamp to report.
            ...(state.skills[skill.name]?.lastUsedAt === undefined
              ? {}
              : { lastUsedAt: state.skills[skill.name].lastUsedAt }),
          })),
          // Skills that exist in a second root but are shadowed by an earlier
          // one. They are reported rather than silently dropped, because the
          // user needs to know their copy is not the one DSH loads.
          shadowed: shadowed.map((entry) => ({
            name: entry.name,
            path: entry.path,
            rootLabel: entry.rootLabel,
            keptBy: entry.shadowedBy,
          })),
          note: `Loaded ${filtered.length} of ${skills.length} skills across ${roots.filter((r) => r.exists).length} root(s). ${shadowed.length} more exist in a later root and are shadowed. Load counts are approximate.`,
        }
      },
    })

    const toggleDefinition = (enabled) => ({
      name: enabled ? 'skill_enable' : 'skill_disable',
      description: enabled
        ? 'Enable one installed skill by renaming SKILL.md.disabled back to SKILL.md, so DSH discovers it again. Pass the exact name or the key returned by skill_list.'
        : 'Disable one installed skill by renaming SKILL.md to SKILL.md.disabled, so DSH stops offering it to the model. Nothing is deleted; the switch is reversible with skill_enable.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact skill name as returned by skill_list.' },
          key: { type: 'string', description: 'Skill key from skill_list; use it when two roots declare the same name.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            name: { type: 'string' },
            enabled: { type: 'boolean' },
            changed: { type: 'boolean' },
            path: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['ok'],
          additionalProperties: true,
        },
        render(_args, value) {
          const record = value !== null && typeof value === 'object' ? value : {}
          if (record.ok !== true) return text(`failed: ${record.message ?? record.error ?? 'unknown error'}`)
          return text(`${record.name} is now ${record.enabled === true ? 'enabled' : 'disabled'} (${record.path})`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args) {
        await stats.recordToolCall(enabled ? 'skill_enable' : 'skill_disable')
        const current = await readConfig()
        if (!current.enabled) return { ok: false, message: 'the skill manager plugin is turned off' }
        const { skills } = await scan()
        const wanted = typeof args?.key === 'string' && args.key.length > 0 ? args.key : args?.name
        const skill = skills.find((candidate) => candidate.key === wanted) ??
          skills.find((candidate) => candidate.name === wanted)
        if (skill === undefined) return { ok: false, message: `no installed skill matches "${wanted}"` }
        try {
          const result = await setSkillEnabled(skill, enabled)
          await audit(enabled ? 'tool-enable' : 'tool-disable', { key: skill.key, name: skill.name })
          return { ok: true, name: skill.name, enabled, changed: result.changed, path: result.path }
        } catch (error) {
          return { ok: false, message: error?.message ?? String(error) }
        }
      },
    })

    register(toggleDefinition(true))
    register(toggleDefinition(false))

    register({
      name: 'skill_bulk_toggle',
      description:
        'Enable or disable every skill under one source directory at once. Use it to silence a whole third-party collection without touching each entry.',
      parameters: {
        type: 'object',
        properties: {
          rootId: { type: 'string', description: 'Root id from skill_list, such as "user-dsh" or "project-agents".' },
          rootPath: { type: 'string', description: 'Root directory path, used when rootId is unknown.' },
          enabled: { type: 'boolean', description: 'true enables, false disables.' },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            changed: { type: 'number' },
            failed: { type: 'number' },
            total: { type: 'number' },
            errors: { type: 'array', items: { type: 'string' } },
          },
          required: ['ok'],
          additionalProperties: true,
        },
        render(_args, value) {
          const record = value !== null && typeof value === 'object' ? value : {}
          return text(`${record.changed ?? 0} of ${record.total ?? 0} skill(s) changed; ${record.failed ?? 0} failed.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args) {
        await stats.recordToolCall('skill_bulk_toggle')
        const current = await readConfig()
        if (!current.enabled) return { ok: false, message: 'the skill manager plugin is turned off' }
        if (typeof args?.enabled !== 'boolean') return { ok: false, message: 'enabled must be a boolean' }
        const { skills, roots } = await scan()
        let group = skills
        if (typeof args.rootId === 'string' && args.rootId.length > 0) {
          group = skills.filter((skill) => skill.rootId === args.rootId)
        } else if (typeof args.rootPath === 'string' && args.rootPath.length > 0) {
          const root = roots.find((candidate) => candidate.path === args.rootPath)
          if (root === undefined) return { ok: false, message: `no scanned root at ${args.rootPath}` }
          group = skills.filter((skill) => skill.rootId === root.id)
        } else {
          return { ok: false, message: 'pass rootId or rootPath' }
        }
        let changed = 0
        const errors = []
        for (const skill of group) {
          if (skill.enabled === args.enabled) continue
          try {
            await setSkillEnabled(skill, args.enabled)
            changed += 1
          } catch (error) {
            errors.push(`${skill.name}: ${error?.message ?? String(error)}`)
          }
        }
        await audit('tool-bulk-toggle', { rootId: args.rootId, changed })
        return { ok: errors.length === 0, changed, failed: errors.length, total: group.length, errors }
      },
    })

    register({
      name: 'skill_check',
      description:
        'Run the conformance checks over every installed skill: kebab-case and unique names, a usable description, valid invocation booleans, declared files that do not exist, and references that escape the skill directory. Reports findings only; it never edits skill prose.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Check one skill instead of all of them.' },
          fix: { type: 'boolean', description: 'Also apply the safe filename and directory repairs.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'object', additionalProperties: true },
            results: { type: 'array', items: { type: 'object', additionalProperties: true } },
            fixed: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
          required: ['ok'],
          additionalProperties: true,
        },
        render(_args, value) {
          const record = value !== null && typeof value === 'object' ? value : {}
          const s = record.summary ?? {}
          const lines = [`${s.total ?? 0} skill(s) checked: ${s.withErrors ?? 0} with errors, ${s.withWarnings ?? 0} with warnings.`]
          for (const row of Array.isArray(record.results) ? record.results : []) {
            const issues = Array.isArray(row.findings) ? row.findings.filter((f) => f.severity !== 'info') : []
            if (issues.length === 0) continue
            lines.push(`\n${row.name}:`)
            for (const issue of issues) lines.push(`  - [${issue.severity}] ${issue.code}: ${issue.message}`)
          }
          if (Array.isArray(record.fixed) && record.fixed.length > 0) {
            lines.push('', `Applied ${record.fixed.length} safe fix(es).`)
          }
          return text(lines.join('\n'))
        },
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        await stats.recordToolCall('skill_check')
        const current = await readConfig()
        if (!current.enabled) return { ok: false, message: 'the skill manager plugin is turned off' }
        const { skills, shadowed } = await scan()
        const scoped = typeof args?.name === 'string' && args.name.length > 0
          ? skills.filter((skill) => skill.name === args.name)
          : skills
        if (scoped.length === 0) return { ok: false, summary: { total: 0 }, results: [], message: 'no matching skill' }
        const visible = new Set(scoped.map((skill) => skill.key))
        const { results, summary } = await checkAll(scoped, {
          shadowed: shadowed.filter((entry) => visible.has(entry.shadowedBy)),
        })
        const fixed = []
        if (args?.fix === true) {
          for (const skill of scoped) {
            if (!isInside(skill.rootPath, skill.path)) continue
            const result = await applySafeFix(skill)
            if (result.applied.length > 0) fixed.push({ name: skill.name, ...result })
          }
          if (fixed.length > 0) await audit('tool-check-fix', { count: fixed.length })
        }
        return { ok: true, summary, results, fixed }
      },
    })

    register({
      name: 'skill_search_github',
      description:
        'Search GitHub for skill collections and for repositories that contain SKILL.md files. Returns repository identifiers accepted by skill_install_github; it installs nothing.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search terms, for example "pdf forms agent skill".' },
          limit: { type: 'number', description: 'Maximum repositories to return, 1-30. Defaults to 10.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            results: { type: 'array', items: { type: 'object', additionalProperties: true } },
            codeResults: { type: 'array', items: { type: 'object', additionalProperties: true } },
            warnings: { type: 'array', items: { type: 'string' } },
            message: { type: 'string' },
          },
          required: ['ok'],
          additionalProperties: true,
        },
        render(_args, value) {
          const record = value !== null && typeof value === 'object' ? value : {}
          if (record.ok !== true) return text(`search failed: ${record.message ?? 'unknown error'}`)
          const rows = Array.isArray(record.results) ? record.results : []
          const lines = rows.map((row) => `- ${row.fullName} (${row.stars}★) — ${String(row.description ?? '').slice(0, 140)}`)
          if (Array.isArray(record.codeResults) && record.codeResults.length > 0) {
            lines.push('', 'Repositories with SKILL.md files:')
            for (const row of record.codeResults) lines.push(`- ${row.fullName} (${row.path})`)
          }
          const warnings = Array.isArray(record.warnings) ? record.warnings : []
          return text([`${rows.length} result(s):`, '', ...lines, ...(warnings.length > 0 ? ['', ...warnings] : [])].join('\n'))
        },
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        await stats.recordToolCall('skill_search_github')
        const current = await readConfig()
        if (!current.enabled) return { ok: false, message: 'the skill manager plugin is turned off' }
        try {
          const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(30, args.limit)) : 10
          const result = await searchRepositories(args?.query, { token: current.githubToken, limit })
          return { ok: true, ...result }
        } catch (error) {
          const described = describeMarketError(error)
          return { ok: false, message: described.message, error: described }
        }
      },
    })

    register({
      name: 'skill_install_github',
      description:
        'Install skills from a GitHub repository into the user skill directory. Without `confirm` it only previews what would be added and what already exists. The archive goes through the same validation as a ZIP upload, and existing skills are skipped unless `overwrite` is set.',
      parameters: {
        type: 'object',
        properties: {
          repo: { type: 'string', description: 'owner/repository, optionally with @ref or a subdirectory path.' },
          subpath: { type: 'string', description: 'Install only the skills under this directory in the repository.' },
          ref: { type: 'string', description: 'Branch or tag to download. Defaults to the repository default branch.' },
          confirm: { type: 'boolean', description: 'Set true to actually write the files. Omit to preview.' },
          overwrite: { type: 'boolean', description: 'Replace a skill whose name is already installed.' },
        },
        required: ['repo'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            preview: { type: 'boolean' },
            target: { type: 'string' },
            skills: { type: 'array', items: { type: 'object', additionalProperties: true } },
            installed: { type: 'array', items: { type: 'object', additionalProperties: true } },
            skipped: { type: 'array', items: { type: 'object', additionalProperties: true } },
            problems: { type: 'array', items: { type: 'object', additionalProperties: true } },
            message: { type: 'string' },
          },
          required: ['ok'],
          additionalProperties: true,
        },
        render(_args, value) {
          const record = value !== null && typeof value === 'object' ? value : {}
          if (record.ok !== true) return text(`install failed: ${record.message ?? 'unknown error'}`)
          if (record.preview === true) {
            const rows = Array.isArray(record.skills) ? record.skills : []
            const lines = rows.map((row) => `- ${row.name} (${row.status})${row.description ? ` — ${String(row.description).slice(0, 120)}` : ''}`)
            return text(`Preview from ${record.target}:\n\n${lines.join('\n')}\n\nCall again with confirm: true to install.`)
          }
          return text(`Installed ${(record.installed ?? []).length} skill(s) into ${record.target}; ${(record.skipped ?? []).length} skipped.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args) {
        await stats.recordToolCall('skill_install_github')
        const current = await readConfig()
        if (!current.enabled) return { ok: false, message: 'the skill manager plugin is turned off' }
        const repo = typeof args?.repo === 'string' ? args.repo : ''
        if (repo.length === 0) return { ok: false, message: 'repo is required' }
        const target = installDir(current)
        try {
          const buffer = await downloadRepositoryZip(repo, { token: current.githubToken, ref: args?.ref })
          const plan = planFromRepositoryZip(buffer, {
            origin: `github:${repo}`,
            subpath: typeof args?.subpath === 'string' ? args.subpath : undefined,
          })
          const { skills } = await scan()
          const diff = diffPlan(plan, skills)
          if (args?.confirm !== true) {
            return { ok: true, preview: true, target, skills: diff, problems: plan.problems }
          }
          const byName = new Map(plan.skills.map((skill) => [skill.name, skill]))
          const installed = []
          const skipped = []
          for (const row of diff) {
            if (row.status === 'duplicate' && args?.overwrite !== true) {
              skipped.push({ name: row.name, reason: 'already installed' })
              continue
            }
            const skill = byName.get(row.name)
            if (skill === undefined) continue
            const result = await installSkill({ buffer, skill, destination: target })
            installed.push({ name: row.name, path: result.path })
          }
          await audit('tool-github-install', { repo, installed: installed.length })
          return { ok: true, preview: false, target, installed, skipped, problems: plan.problems }
        } catch (error) {
          const described = describeMarketError(error)
          return { ok: false, message: described.message, error: described }
        }
      },
    })

    register({
      name: 'skill_import_zip',
      description:
        'Install skills from a ZIP file already on this machine. Only archives under the DSH plugin data directory or the workspace are accepted. Without `confirm` it previews the detected skills and their conflicts.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path to the .zip file.' },
          confirm: { type: 'boolean', description: 'Set true to write the files. Omit to preview.' },
          overwrite: { type: 'boolean', description: 'Replace skills whose names already exist.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            preview: { type: 'boolean' },
            target: { type: 'string' },
            skills: { type: 'array', items: { type: 'object', additionalProperties: true } },
            installed: { type: 'array', items: { type: 'object', additionalProperties: true } },
            problems: { type: 'array', items: { type: 'object', additionalProperties: true } },
            message: { type: 'string' },
          },
          required: ['ok'],
          additionalProperties: true,
        },
        render(_args, value) {
          const record = value !== null && typeof value === 'object' ? value : {}
          if (record.ok !== true) return text(`import failed: ${record.message ?? 'unknown error'}`)
          const rows = Array.isArray(record.skills) ? record.skills : []
          if (record.preview === true) {
            return text(
              `Preview: ${rows.length} skill(s) detected.\n\n` +
                rows.map((row) => `- ${row.name} (${row.status})`).join('\n') +
                '\n\nCall again with confirm: true to install.',
            )
          }
          return text(`Installed ${(record.installed ?? []).length} skill(s) into ${record.target}.`)
        },
      },
      isConcurrencySafe: () => false,
      async execute(args) {
        await stats.recordToolCall('skill_import_zip')
        const current = await readConfig()
        if (!current.enabled) return { ok: false, message: 'the skill manager plugin is turned off' }
        const path = typeof args?.path === 'string' ? args.path : ''
        if (path.length === 0) return { ok: false, message: 'path is required' }

        const allowed = [home, process.cwd()]
        if (!allowed.some((base) => isInside(base, path))) {
          return {
            ok: false,
            message: `refusing to read ${path}: archives must be inside ${allowed.join(' or ')}`,
          }
        }
        const target = installDir(current)
        try {
          const buffer = await readFile(path)
          const plan = planArchive(buffer, { origin: `file:${path}` })
          const { skills } = await scan()
          const diff = diffPlan(plan, skills)
          if (args?.confirm !== true) return { ok: true, preview: true, target, skills: diff, problems: plan.problems }
          const byName = new Map(plan.skills.map((skill) => [skill.name, skill]))
          const installed = []
          for (const row of diff) {
            if (row.status === 'duplicate' && args?.overwrite !== true) continue
            const skill = byName.get(row.name)
            if (skill === undefined) continue
            const result = await installSkill({ buffer, skill, destination: target })
            installed.push({ name: row.name, path: result.path })
          }
          await audit('tool-import', { path, installed: installed.length })
          return { ok: true, preview: false, target, installed, problems: plan.problems }
        } catch (error) {
          return { ok: false, message: error?.message ?? String(error), error: { code: error?.code } }
        }
      },
    })
  }

  // ── Usage observation ─────────────────────────────────────────────────────

  /**
   * Observe loads of skills the model requests through the native `skill` tool.
   *
   * `tools/result` is the only place a completed call is visible with its
   * arguments, so it is where a load can be attributed to a skill name. This is
   * a proxy for "the model used this skill", and the UI says so.
   */
  ctx.on?.('tools/result', (exec, result) => {
    if (!config.enabled || config.statsEnabled === false) return
    const execName = exec?.name
    if (execName !== 'skill') {
      if (OWNED_TOOLS.includes(execName) && result?.isError === true) {
        void stats.recordToolCall(execName, { error: true })
      }
      return
    }
    const raw = exec?.arguments
    let name
    if (raw !== null && typeof raw === 'object') name = raw.name
    else if (typeof raw === 'string') {
      try {
        name = JSON.parse(raw)?.name
      } catch {
        name = undefined
      }
    }
    if (typeof name === 'string' && name.length > 0) void stats.recordLoad(name, { source: 'native-tool' })
  })

  // Refresh the injected catalog whenever the catalog may have changed.
  ctx.on?.('skills/change', () => {
    void refreshCatalogText()
  })

  await refreshCatalogText()

  // Flush counters and drop the timer when the plugin unloads.
  ctx.effect(() => () => {
    void stats.flush()
    stats.dispose()
  })

  logger.info?.(`skill-manager: ready (enabled=${config.enabled}, inject=${config.injectMode}, data=${home})`)
}
