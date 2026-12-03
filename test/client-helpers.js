// Loads the browser bundle in Node so the settings section can be rendered
// without a browser. The bundle is a plain factory over `require`, which is
// exactly what the module loader hands it in the app, so the shims below only
// have to cover the globals the bundle actually touches.

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const BUNDLE = join(here, '..', 'client.js')

let source

/**
 * Evaluate `client.js` against the supplied globals and return `{ apply, inject }`.
 *
 * `fetchImpl` is installed on the shared `window` so the bundle's own
 * `fetch(...)` calls resolve to it; the returned object also exposes the
 * request log, because "did the panel ask the right endpoint" is worth
 * asserting on its own.
 */
export async function loadClientBundle({ React, document: documentStub, fetchImpl } = {}) {
  if (source === undefined) source = await readFile(BUNDLE, 'utf8')

  const requests = []
  let captured

  const style = () => ({
    id: '',
    textContent: '',
    setAttribute() {},
    remove() {},
  })

  // A document the panel can attach key handlers to. The registry is real so a
  // test can dispatch Escape and see the panel close by itself.
  const listeners = new Map()

  const doc = {
    head: { appendChild() {} },
    baseURI: 'http://127.0.0.1:64770/',
    createElement: () => style(),
    getElementById: () => null,
    documentElement: { lang: 'en' },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler)
    },
    dispatch(type, event = {}) {
      for (const handler of listeners.get(type) ?? []) handler(event)
    },
    ...(documentStub ?? {}),
  }

  const win = {
    __ModuleLoader__: {
      load(module) {
        captured = module
      },
    },
    fetch: async (url, init) => {
      requests.push({ url: String(url), init })
      if (typeof fetchImpl !== 'function') throw new Error(`unexpected fetch: ${url}`)
      return fetchImpl(String(url), init)
    },
  }

  // eslint-disable-next-line no-new-func -- the bundle is a browser script, not a module.
  const run = new Function('window', 'document', 'navigator', 'fetch', source)
  run(win, doc, { language: doc.documentElement.lang }, win.fetch)

  if (captured === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')

  const exported = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`the bundle required an unexpected module: ${name}`)
  })

  return { ...exported, id: captured.id, requests, document: doc }
}
