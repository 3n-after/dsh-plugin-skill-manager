/**
 * GitHub skill market: repository search, repository inspection, and ZIP install.
 *
 * Every network path here is optional and fails soft: an unreachable API, a
 * rate limit or a malformed archive returns a structured error and leaves the
 * local skill tree untouched. Installs reuse the same preview + security
 * pipeline as a local upload, so nothing reaches disk before a plan is approved.
 */

import { planArchive } from './skill-zip.js'

export const GITHUB_API = 'https://api.github.com'
export const DEFAULT_BRANCH_CANDIDATES = ['main', 'master']

export class GitHubError extends Error {
  constructor(message, code, details = {}) {
    super(message)
    this.name = 'GitHubError'
    this.code = code
    this.details = details
  }
}

function headers(token) {
  const base = {
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-plugin-skill-manager',
    'x-github-api-version': '2022-11-28',
  }
  if (typeof token === 'string' && token.length > 0) base.authorization = `Bearer ${token}`
  return base
}

async function request(path, { token, signal, timeoutMs = 15_000 } = {}) {
  const url = path.startsWith('http') ? path : `${GITHUB_API}${path}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  const composed = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  let response
  try {
    response = await fetch(url, { headers: headers(token), signal: composed })
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new GitHubError(`GitHub request to ${url} was aborted`, 'GITHUB_ABORTED')
    }
    throw new GitHubError(`cannot reach GitHub: ${error?.message ?? String(error)}`, 'GITHUB_UNREACHABLE')
  } finally {
    clearTimeout(timer)
  }

  const remaining = response.headers.get('x-ratelimit-remaining')
  const reset = response.headers.get('x-ratelimit-reset')

  if (response.status === 403 || response.status === 429) {
    if (remaining === '0') {
      const resetAt = Number(reset) * 1000
      const minutes = Number.isFinite(resetAt) ? Math.max(1, Math.ceil((resetAt - Date.now()) / 60_000)) : undefined
      throw new GitHubError(
        'GitHub rate limit reached' + (minutes === undefined ? '' : `; it resets in about ${minutes} minute(s)`) +
          '. Add a token in the Skill Manager settings to raise the limit.',
        'GITHUB_RATE_LIMITED',
        { resetAt, authenticated: typeof token === 'string' && token.length > 0 },
      )
    }
    throw new GitHubError('GitHub refused the request', 'GITHUB_FORBIDDEN', { status: response.status })
  }
  if (response.status === 404) {
    throw new GitHubError('GitHub could not find that repository or path', 'GITHUB_NOT_FOUND', { url })
  }
  if (!response.ok) {
    let body = ''
    try {
      body = (await response.text()).slice(0, 400)
    } catch {
      body = ''
    }
    throw new GitHubError(`GitHub answered ${response.status}`, 'GITHUB_HTTP_ERROR', { status: response.status, body })
  }
  return response
}

async function requestJson(path, options) {
  const response = await request(path, options)
  try {
    return await response.json()
  } catch (error) {
    throw new GitHubError(`GitHub returned malformed JSON: ${error?.message ?? String(error)}`, 'GITHUB_BAD_JSON')
  }
}

/** Split `owner/repo`, tolerating a full URL and an `@ref` suffix. */
export function parseRepoSpec(spec) {
  if (typeof spec !== 'string') return { ok: false, reason: 'repository must be a string' }
  let text = spec.trim()
  text = text.replace(/^https?:\/\/github\.com\//i, '')
  text = text.replace(/^git@github\.com:/i, '')
  text = text.replace(/\.git$/i, '')
  text = text.replace(/\/+$/, '')
  const at = text.lastIndexOf('@')
  let ref
  if (at > 0 && !text.slice(0, at).includes('/')) {
    // Nothing to split; leave as-is.
  } else if (at > 0) {
    ref = text.slice(at + 1)
    text = text.slice(0, at)
  }
  const parts = text.split('/')
  if (parts.length < 2) return { ok: false, reason: 'expected owner/repository' }
  const [owner, repo] = parts
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    return { ok: false, reason: 'owner and repository may only contain letters, digits, dot, dash and underscore' }
  }
  const subpath = parts.length > 2 ? parts.slice(2).join('/') : undefined
  return { ok: true, owner, repo, ref, subpath }
}

/**
 * Search repositories for skill collections.
 *
 * Repository search works without a token; when one is configured we also ask
 * the code search API for `filename:SKILL.md`, which finds skills inside
 * otherwise unrelated repositories. The second call is best effort: a failure
 * there never fails the first result set.
 */
export async function searchRepositories(query, { token, signal, limit = 20 } = {}) {
  const trimmed = typeof query === 'string' ? query.trim() : ''
  if (trimmed.length === 0) throw new GitHubError('a search term is required', 'GITHUB_INVALID_QUERY')

  const [, ...qualifiers] = trimmed.match(/^\s*|\s+\S+$/g) ?? []
  const encoded = encodeURIComponent(trimmed)
  const repos = await requestJson(
    `/search/repositories?q=${encoded}&sort=stars&order=desc&per_page=${Math.min(limit, 30)}`,
    { token, signal },
  )

  const results = (repos.items ?? []).map((item) => ({
    id: item.id,
    fullName: item.full_name,
    owner: item.owner?.login ?? item.full_name?.split('/')[0],
    repo: item.name,
    description: item.description ?? '',
    stars: item.stargazers_count ?? 0,
    updatedAt: item.updated_at,
    defaultBranch: item.default_branch,
    topics: item.topics ?? [],
    htmlUrl: item.html_url,
    source: 'repositories',
  }))

  const warnings = []
  let codeResults = []
  if (typeof token === 'string' && token.length > 0) {
    try {
      const code = await requestJson(
        `/search/code?q=${encodeURIComponent(`filename:SKILL.md ${trimmed}`)}&per_page=10`,
        { token, signal },
      )
      const seen = new Set(results.map((row) => row.fullName))
      codeResults = (code.items ?? [])
        .map((item) => ({
          fullName: item.repository?.full_name,
          path: item.path,
          htmlUrl: item.html_url,
          defaultBranch: item.repository?.default_branch,
          source: 'code',
        }))
        .filter((row) => typeof row.fullName === 'string' && !seen.has(row.fullName))
    } catch (error) {
      warnings.push(`code search skipped: ${error?.message ?? String(error)}`)
    }
  } else if (results.length === 0) {
    warnings.push('repository search found nothing; a GitHub token enables code search for SKILL.md')
  }

  return { query: trimmed, results, codeResults, warnings, qualifiers }
}

/** List the `SKILL.md`-bearing directories in one repository without cloning. */
export async function inspectRepository(spec, { token, signal } = {}) {
  const parsed = parseRepoSpec(spec)
  if (!parsed.ok) throw new GitHubError(parsed.reason, 'GITHUB_INVALID_SPEC')

  const repo = await requestJson(`/repos/${parsed.owner}/${parsed.repo}`, { token, signal })
  const ref = parsed.ref ?? repo.default_branch ?? 'main'
  const tree = await requestJson(
    `/repos/${parsed.owner}/${parsed.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    { token, signal },
  )

  const skills = []
  for (const node of tree.tree ?? []) {
    if (node.type !== 'blob') continue
    if (!/(^|\/)SKILL\.md(\.disabled)?$/.test(node.path)) continue
    const dir = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : ''
    // `dir.split('/').pop()` is `''` (not `undefined`) for a root-level
    // `SKILL.md`, so `??` would not fall back and the import would have no
    // folder name to write. Use the repository name for that case.
    skills.push({
      folder: dir.length === 0 ? parsed.repo : (dir.split('/').pop() ?? parsed.repo),
      dir,
      path: node.path,
      size: node.size,
      disabled: node.path.endsWith('.disabled'),
    })
  }
  skills.sort((a, b) => a.path.localeCompare(b.path))

  return {
    owner: parsed.owner,
    repo: parsed.repo,
    ref,
    defaultBranch: repo.default_branch,
    description: repo.description ?? '',
    stars: repo.stargazers_count ?? 0,
    subpath: parsed.subpath,
    truncated: tree.truncated === true,
    skills,
    zipUrl: `https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/refs/heads/${encodeURIComponent(ref)}`,
  }
}

/**
 * Download a repository as a ZIP.
 *
 * `codeload.github.com` is used instead of the API so an install does not spend
 * the API rate limit; the archive then goes through the normal import pipeline.
 */
export async function downloadRepositoryZip(spec, { token, signal, ref } = {}) {
  const parsed = parseRepoSpec(spec)
  if (!parsed.ok) throw new GitHubError(parsed.reason, 'GITHUB_INVALID_SPEC')

  // The archive URL needs the real default branch: repositories created before
  // GitHub renamed `master` to `main` still answer 404 for the wrong guess, and
  // a 404 here is indistinguishable from a missing repository.
  const candidates = []
  if (ref !== undefined) candidates.push(ref)
  if (parsed.ref !== undefined) candidates.push(parsed.ref)
  if (candidates.length === 0) {
    const defaultBranch = await resolveDefaultBranch(parsed, { token, signal })
    if (defaultBranch !== undefined) candidates.push(defaultBranch)
    for (const branch of DEFAULT_BRANCH_CANDIDATES) {
      if (!candidates.includes(branch)) candidates.push(branch)
    }
  }

  let firstError
  for (const branch of candidates) {
    const url = `https://codeload.github.com/${parsed.owner}/${parsed.repo}/zip/refs/heads/${encodeURIComponent(branch)}`
    try {
      const response = await request(url, { token, signal, timeoutMs: 60_000 })
      const declared = Number(response.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > 200 * 1024 * 1024) {
        throw new GitHubError(`repository archive is ${declared} bytes; refusing to download it`, 'GITHUB_ARCHIVE_TOO_LARGE')
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    } catch (error) {
      // Only a missing branch is worth retrying; rate limits and network
      // failures would fail identically for every candidate.
      if (error?.code !== 'GITHUB_NOT_FOUND') throw error
      firstError ??= error
    }
  }
  throw firstError ?? new GitHubError('GitHub could not find that repository or path', 'GITHUB_NOT_FOUND')
}

/**
 * Ask the API for `default_branch`.
 *
 * Returns `undefined` instead of throwing when the lookup fails: the caller
 * then falls back to the well-known branch names, so a rate-limited or
 * token-less environment can still install from a `main`/`master` repository.
 */
async function resolveDefaultBranch(parsed, { token, signal }) {
  try {
    const repo = await requestJson(`/repos/${parsed.owner}/${parsed.repo}`, { token, signal })
    return typeof repo?.default_branch === 'string' && repo.default_branch.length > 0 ? repo.default_branch : undefined
  } catch {
    return undefined
  }
}

/**
 * Plan an install from GitHub using the shared preview pipeline.
 *
 * `subpath` narrows the archive to one directory, which is how a monorepo skill
 * collection installs a single skill at a time.
 */
export function planFromRepositoryZip(buffer, { origin, subpath, repo } = {}) {
  // Callers tag the origin as `github:owner/repo`; deriving the name there keeps
  // the three call sites from having to repeat it.
  const repoName = repo ?? (typeof origin === 'string' ? origin.split('/').pop()?.split(':').pop() : undefined)
  const plan = stripArchiveRoot(planArchive(buffer, { origin }), repoName)
  if (typeof subpath !== 'string' || subpath.length === 0) return plan

  const prefix = subpath.replace(/^\/+|\/+$/g, '')
  const kept = plan.skills.filter((skill) => skill.dir === prefix || skill.dir.startsWith(`${prefix}/`))
  const dropped = plan.skills.filter((skill) => !kept.includes(skill))
  return {
    ...plan,
    skills: kept,
    droppedFromOtherPaths: dropped.map((skill) => skill.name),
  }
}

/**
 * Remove the `repo-branch/` wrapper a GitHub archive always adds.
 *
 * Without this the installed folder would be called `book-to-skill-master`, and
 * a `subpath` typed by the user (`skills/pdf`) would never match the archive
 * (`repo-main/skills/pdf`). The strip only happens when every accepted entry
 * lives under one shared top-level directory: an archive holding several
 * top-level directories has no wrapper to remove, so it is left untouched and
 * the skill folders keep their own names.
 */
function stripArchiveRoot(plan, repo) {
  const files = plan.skills.flatMap((skill) => skill.files)
  if (files.length === 0) return plan
  const firsts = new Set(files.map((file) => file.path.split('/')[0]))
  if (firsts.size !== 1) return plan
  if (!files.every((file) => file.path.split('/').length >= 2)) return plan

  const wrapper = `${[...firsts][0]}/`
  for (const skill of plan.skills) {
    for (const file of skill.files) {
      file.path = file.path.slice(wrapper.length)
      file.name = file.path
    }
    // Repository plumbing is not skill content: copying `.gitattributes` into an
    // installed skill would just be noise the model could read.
    const kept = skill.files.filter((file) => !file.path.startsWith('.git'))
    skill.files = kept
    skill.fileCount = kept.length
    skill.dir = skill.dir.startsWith(wrapper) ? skill.dir.slice(wrapper.length) : ''
    // A skill at the repository root keeps the repository name; anything else
    // is named after its own directory, which is now free of the wrapper.
    skill.folder = skill.dir === '' ? (repo ?? skill.folder) : (skill.dir.split('/').pop() ?? skill.folder)
  }
  return plan
}

/** Human-readable reason for a failed market operation. */
export function describeMarketError(error) {
  if (error instanceof GitHubError) return { code: error.code, message: error.message, details: error.details }
  return { code: 'GITHUB_UNKNOWN', message: error?.message ?? String(error) }
}
