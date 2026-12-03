/**
 * Shared test fixtures.
 *
 * Every test builds its own home directory and skill roots under the OS temp
 * directory, so nothing here reads or writes the developer's real `~/.dsh`.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Create a throwaway directory and register it for cleanup. */
export async function tempDir(t, prefix = 'dsm-test-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/**
 * Build a skill tree from a compact description.
 *
 * `skills` maps a relative path (inside the root) to file contents; the helper
 * creates every parent directory. Returns the root path.
 */
export async function makeTree(root, files) {
  await mkdir(root, { recursive: true })
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, ...relative.split('/'))
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

/** A valid SKILL.md body with the given name and optional extra frontmatter. */
export function skillDoc({ name, description = 'A skill used by the tests.', extra = '', body = 'Body text.' }) {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}\n`
}

/**
 * An environment pointing the scanner at a throwaway home.
 *
 * `DSH_HOME` and `DSH_AGENTS_HOME` are what the native provider honours, so the
 * same overrides work for both the plugin and the real registry.
 */
export function fakeEnv(home) {
  return {
    DSH_HOME: join(home, '.dsh'),
    DSH_AGENTS_HOME: join(home, '.agents'),
    HOME: home,
    USERPROFILE: home,
  }
}

/**
 * Redirect the plugin's own data directory for the duration of one test.
 *
 * `apply` reads `SKILL_MANAGER_HOME` when it starts, so the override has to be
 * in place before `apply` runs and must be undone afterwards.
 */
export function usePluginHome(t, home) {
  const previous = process.env.SKILL_MANAGER_HOME
  process.env.SKILL_MANAGER_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.SKILL_MANAGER_HOME
    else process.env.SKILL_MANAGER_HOME = previous
  })
}

/** Point the DSH skill roots at a throwaway home for one test. */
export function useSkillHome(t, home) {
  const env = fakeEnv(home)
  const previous = {}
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key]
    process.env[key] = value
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  })
}

const ORIGIN = 'http://127.0.0.1:64770'

/**
 * A Cordis-shaped context good enough to run `apply` without a live DSH.
 *
 * Services are registered by name; `inject` calls its callback immediately with
 * the same object, which is what a satisfied injection does at runtime.
 */
export function makeContext({ services = {} } = {}) {
  const routes = new Map()
  const cleanups = []
  const registered = []
  const tools = []

  const webServer = {
    getOrigin: () => ORIGIN,
    register(spec) {
      routes.set(`${spec.kind}:${spec.path}`, spec)
      return () => routes.delete(`${spec.kind}:${spec.path}`)
    },
  }

  const toolsService = {
    get: (toolName) => tools.find((entry) => entry.name === toolName),
    register(definition, options = {}) {
      tools.push({ ...definition, options })
      return () => {
        const index = tools.findIndex((entry) => entry.name === definition.name)
        if (index !== -1) tools.splice(index, 1)
      }
    },
  }

  const base = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    on(event, handler) {
      registered.push({ event, handler })
      return () => {}
    },
    inject(names, fn) {
      // The web server is mounted unless a test removes it; the prompt and
      // registry services are opt-in because not every profile has them.
      if (names.includes('webServer') && services.webServer === false) return undefined
      if (names.includes('systemPrompt') && services.systemPrompt === undefined) return undefined
      return fn(base)
    },
    get(service) {
      if (service === 'webServer') return services.webServer === false ? undefined : webServer
      if (service === 'tools') return services.tools === false ? undefined : toolsService
      if (service === 'skills') return services.skills
      return services[service]
    },
  }

  // An injected callback receives a context that *has* the service as a
  // property, which is how the real one exposes `webCtx.webServer`.
  Object.defineProperty(base, 'webServer', {
    get: () => (services.webServer === false ? undefined : webServer),
  })
  Object.defineProperty(base, 'systemPrompt', {
    get: () => services.systemPrompt,
  })

  return { ctx: base, routes, tools, registered, cleanups, webServer, origin: ORIGIN }
}

/** A minimal `IncomingMessage` for a route handler. */
function makeRequest({ method = 'GET', url = '/', body, headers = {}, address = '127.0.0.1' } = {}) {
  const buffer = body === undefined
    ? Buffer.alloc(0)
    : Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  const req = {
    method,
    url,
    headers,
    socket: { remoteAddress: address },
    async *[Symbol.asyncIterator]() {
      if (buffer.length > 0) yield buffer
    },
  }
  return req
}

/** A minimal `ServerResponse` that records what a handler wrote. */
function makeResponse() {
  const headers = {}
  let payload = Buffer.alloc(0)
  const res = {
    statusCode: 200,
    setHeader(name, value) {
      headers[name.toLowerCase()] = value
    },
    end(chunk) {
      if (chunk !== undefined) payload = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    },
    get headers() {
      return headers
    },
    get raw() {
      return payload
    },
  }
  return res
}

/**
 * Call one registered route the way the web server would.
 *
 * Returns the parsed JSON body plus the status, so a test can assert on the
 * envelope instead of on raw bytes.
 */
export async function callRoute(harness, path, options = {}) {
  // Routes are registered without a query string; the request keeps the whole
  // URL so handlers can read `searchParams`.
  const pathname = path.split('?')[0]
  const spec = harness.routes.get(`exact:${pathname}`) ?? harness.routes.get(`prefix:${pathname}`)
  assert.ok(spec !== undefined, `no route registered for ${pathname}; have ${[...harness.routes.keys()].join(', ')}`)
  const req = makeRequest({ ...options, url: path })
  const res = makeResponse()
  await spec.handler(req, res)
  const textBody = res.raw.toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(textBody)
  } catch {
    parsed = undefined
  }
  return { status: res.statusCode, body: parsed, text: textBody, headers: res.headers }
}

/** A JSON POST body for `callRoute`, with the same-origin header set. */
export function jsonPost(payload, extra = {}) {
  return {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: payload,
    ...extra,
  }
}
