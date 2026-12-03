// Renders the settings section outside a browser to prove the list really
// carries the purpose text and the health verdict. The bundle is a plain
// factory over a `require` shim, so a hand-rolled hook runtime is enough: no
// jsdom, no build step, and nothing to keep in sync with the browser.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { loadClientBundle } from './client-helpers.js'
import { tempDir, makeTree, skillDoc } from './helpers.js'

/**
 * A synchronous single-pass renderer. Hooks are keyed by the component's
 * position in the tree so re-rendering the same shape keeps state, which is
 * what makes `useState` behave well enough to assert on. Effects are collected
 * instead of run so the caller can flush the panel's data loads before deciding
 * that something is missing.
 */
function createRuntime() {
  const states = new Map()
  let path = []
  let cursor = 0
  let effects = []

  const hook = (init) => {
    const key = `${path.join('/')}#${cursor++}`
    if (!states.has(key)) states.set(key, init)
    return [states.get(key), (next) => {
      states.set(key, typeof next === 'function' ? next(states.get(key)) : next)
    }]
  }

  const React = {
    createElement(type, props, ...children) {
      const list = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
      return { type, props: { ...(props ?? {}), children: list } }
    },
    useState: hook,
    useRef(value) {
      const key = `${path.join('/')}#${cursor++}`
      if (!states.has(key)) states.set(key, { current: value })
      return states.get(key)
    },
    useMemo(factory) {
      cursor++
      return factory()
    },
    useCallback(fn) {
      cursor++
      return fn
    },
    useEffect(effect) {
      const key = `${path.join('/')}#${cursor++}`
      if (!states.has(`effect:${key}`)) {
        states.set(`effect:${key}`, true)
        effects.push(effect)
      }
    },
  }

  function render(node, renderPath = []) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((child, index) => render(child, [...renderPath, index]))
    if (typeof node.type === 'function') {
      // The component's own name is part of the hook path. Without it two
      // components rendered under the same wrapper would share hook slots and
      // one of them would silently lose its effects.
      path = [...renderPath, node.type.name ?? 'anonymous']
      cursor = 0
      const out = node.type(node.props ?? {})
      return render(out, path)
    }
    // Host elements render none of their own; their children still have to be
    // descended into or a component nested inside a wrapper is never mounted.
    const children = node.props?.children
    if (children === undefined || children === null) return node
    return { ...node, props: { ...node.props, children: render(children, renderPath) } }
  }

  /** Run the effects queued by the last render and let their promises settle. */
  async function flush() {
    for (let round = 0; round < 8 && effects.length > 0; round++) {
      const pending = effects
      effects = []
      const cleanups = pending.map((effect) => effect())
      await new Promise((resolve) => setImmediate(resolve))
      // Components that fetched in this round may have queued another effect.
      for (const cleanup of cleanups) {
        if (typeof cleanup === 'function') { /* kept alive on purpose */ }
      }
    }
  }

  return { React, render, flush }
}

/** Every string in the rendered tree, in document order. */
function texts(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out)
    return out
  }
  texts(node.props?.children, out)
  return out
}

/** Every element in the rendered tree, flattened. */
function elements(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) elements(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  elements(node.props?.children, out)
  return out
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Let the bundle's fire-and-forget seed read settle before asserting on it. */
async function settle() {
  for (let pass = 0; pass < 4; pass++) await new Promise((resolve) => setImmediate(resolve))
}

/**
 * Install the bundle into a fake slot host and return what it registered.
 *
 * The real `inject` installs an effect that runs `register` for the lifetime of
 * the declaring seat; running it immediately is the same observable shape for a
 * test that never unmounts a seat, and it keeps the assertions free of effect
 * bookkeeping. Cleanups are collected rather than run, because a seat that is
 * disposed on install would test nothing.
 */
function installBundle(bundle, { get = () => undefined } = {}) {
  const registrations = new Map()
  const cleanups = []
  const ctx = {
    slots: {
      inject: (key, register) => {
        const dispose = register()
        cleanups.push(dispose)
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      },
      register: (spec, thunk) => {
        registrations.set(spec.name, { spec, thunk })
        return () => registrations.delete(spec.name)
      },
    },
    effect: (fn) => {
      const dispose = fn()
      cleanups.push(dispose)
    },
    get,
  }
  bundle.apply(ctx)
  return { registrations, ctx, cleanups }
}

test('the list shows each skill purpose and its health verdict', async (t) => {
  const root = await tempDir(t, 'dsm-render-')
  const home = `${root}/home`

  // Two skills: one healthy, one whose name is not kebab-case.
  const good = `${home}/.dsh/skills`
  await makeTree(good, {
    'healthy-one/SKILL.md': skillDoc({
      name: 'healthy-one',
      description: 'Turns a spreadsheet into a slide deck.',
    }),
    'Bad_Name/SKILL.md': skillDoc({
      name: 'Bad_Name',
      description: 'A deliberately malformed name for the health column.',
    }),
  })

  const skills = [
    {
      key: 'user-dsh::healthy-one',
      name: 'healthy-one',
      description: 'Turns a spreadsheet into a slide deck.',
      whenToUse: 'Use when a spreadsheet has to become slides.',
      path: `${good}/healthy-one/SKILL.md`,
      rootId: 'user-dsh',
      rootLabel: 'User .dsh',
      scope: 'global',
      enabled: true,
      invocation: { modelInvocable: true, userInvocable: true },
      loads: 3,
    },
    {
      key: 'user-dsh::Bad_Name',
      name: 'Bad_Name',
      description: 'A deliberately malformed name for the health column.',
      path: `${good}/Bad_Name/SKILL.md`,
      rootId: 'user-dsh',
      rootLabel: 'User .dsh',
      scope: 'global',
      enabled: true,
      invocation: { modelInvocable: true, userInvocable: true },
      loads: 0,
    },
  ]

  const check = {
    ok: true,
    results: [
      {
        key: 'user-dsh::healthy-one',
        name: 'healthy-one',
        path: skills[0].path,
        findings: [],
        errors: 0,
        warnings: 0,
        fixable: [],
      },
      {
        key: 'user-dsh::Bad_Name',
        name: 'Bad_Name',
        path: skills[1].path,
        findings: [
          { code: 'name-not-kebab', severity: 'error', message: 'Skill names must be kebab-case.' },
        ],
        errors: 1,
        warnings: 0,
        fixable: [],
      },
    ],
    summary: { total: 2, withErrors: 1, withWarnings: 0, clean: 1 },
  }

  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/skills/check')) return jsonResponse(check)
    if (target.includes('/skills/stats')) {
      return jsonResponse({
        ok: true,
        summary: { total: 2, enabled: 2, used: 1, neverUsed: 1, zombieCount: 1, approximate: true },
        state: { version: 1, skills: { 'healthy-one': { name: 'healthy-one', loads: 3, lastUsedAt: '2026-12-01T10:00:00.000Z' } } },
      })
    }
    if (target.includes('/skills')) {
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills,
        roots: [{ id: 'user-dsh', label: 'User .dsh', path: good, exists: true, count: 2 }],
        shadowed: [],
        config: { enabled: true },
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true } })
    return jsonResponse({ ok: false, error: { code: 'NOT_FOUND' } }, 404)
  }

  const { React, render, flush } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })

  const { registrations } = installBundle(bundle)

  const section = registrations.get('settings.section')
  assert.ok(section, 'the settings section has to be registered')
  assert.equal(registrations.has('main'), true, 'the main-column page is registered unconditionally')

  // Each pass can mount one more layer of components (the section, then the
  // skills panel), and a mounted layer queues its own data loads. Repeating
  // render → flush lets both layers finish before anything is asserted.
  let tree = render(section.thunk())
  for (let pass = 0; pass < 5; pass++) {
    await flush()
    tree = render(section.thunk())
  }
  const words = texts(tree)

  assert.ok(
    bundle.requests.some((request) => request.url.includes('/skill-manager/skills/check')),
    'the list has to ask for the health report, otherwise the column would be empty',
  )

  // The purpose is what a list of skills is for; a name alone tells nothing.
  // `whenToUse` wins when present, and the description carries the row when it
  // is absent, so both paths are asserted.
  assert.ok(
    words.some((word) => word.includes('Use when a spreadsheet has to become slides.')),
    'the declared when-to-use text has to be the row purpose',
  )
  assert.ok(
    words.some((word) => word.includes('A deliberately malformed name for the health column.')),
    'a skill without when-to-use has to fall back to its description',
  )
  assert.ok(words.includes('healthy-one'))
  assert.ok(words.includes('Bad_Name'))

  // Health must be visible in the list, not only in the Health tab.
  assert.ok(words.includes('clean'), 'a healthy skill has to be marked clean')
  assert.ok(words.some((word) => word.includes('errors: 1')), 'the failing skill has to show its error count')

  // Calls and last use are columns the task asks for by name.
  assert.ok(words.some((word) => word.startsWith('Loads: ')), 'call count missing')
  assert.ok(words.some((word) => word.startsWith('Last used: ')), 'last-used column missing')
  assert.ok(words.includes('Global'))

  // One master switch, one panel opt-in, one composer opt-in, one per skill,
  // and every skill row starts enabled. The panel switch starts OFF because the
  // config in this fixture does not enable it, so it is the one switch that
  // reads false.
  const switches = elements(tree).filter((node) => node.props?.role === 'switch')
  assert.equal(switches.length, 5, 'the master switch, the two surface switches and one per skill')
  const chromeLabels = new Set([
    'Enable skill manager',
    'Show in the global panel list',
    'Show a skill picker in the message box',
  ])
  const skillSwitches = switches.filter((node) => !chromeLabels.has(node.props['aria-label']))
  assert.equal(skillSwitches.length, 2, 'each skill needs its own toggle')
  assert.ok(skillSwitches.every((node) => node.props['aria-checked'] === 'true'))
  const masterSwitch = switches.find((node) => node.props['aria-label'] === 'Enable skill manager')
  assert.equal(masterSwitch.props['aria-checked'], 'true', 'the master switch reflects the config')
  const panelSwitch = switches.find((node) => node.props['aria-label'] === 'Show in the global panel list')
  assert.equal(panelSwitch.props['aria-checked'], 'false', 'the panel row is opt-in')
})

test('the panel row appears only while the config asks for it', async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/skills/check')) return jsonResponse({ ok: true, results: [], summary: {} })
    if (target.includes('/skills')) {
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills: [],
        roots: [],
        shadowed: [],
        config: { enabled: true, panelEnabled: true },
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true, panelEnabled: true } })
    return jsonResponse({ ok: false }, 404)
  }

  const { React } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })
  const { registrations } = installBundle(bundle)

  // The page never depends on the switch: it is the row that comes and goes.
  assert.ok(registrations.has('main'), 'the page is registered before any config is read')
  assert.equal(registrations.has('sidebar.panellist'), false, 'no row until the host says so')

  await settle()

  assert.ok(registrations.has('sidebar.panellist'), 'an enabled panel setting has to add the row')
  const row = registrations.get('sidebar.panellist').spec
  assert.equal(row.id, 'skill-manager')
  assert.equal(typeof row.label, 'function', 'the label is a thunk so it follows a language switch')
  assert.equal(row.label(), 'Skills')
})

test('a switched-off plugin registers no panel row even when the panel setting is on', async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: false, panelEnabled: true } })
    return jsonResponse({ ok: true, enabled: false, skills: [], roots: [], shadowed: [], config: { enabled: false, panelEnabled: true } })
  }

  const { React } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })
  const { registrations } = installBundle(bundle)
  await settle()

  assert.equal(
    registrations.has('sidebar.panellist'),
    false,
    'the master switch wins over the panel setting: a silent plugin has no navigation row',
  )
  // The page itself stays registered so a stale deep link cannot 404 into a
  // blank column; it renders the "turned off" notice instead.
  assert.ok(registrations.has('main'))
})

test('the panel page renders the same controls as the settings section', async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/skills/check')) return jsonResponse({ ok: true, results: [], summary: {} })
    if (target.includes('/skills')) {
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills: [],
        roots: [],
        shadowed: [],
        config: { enabled: true, panelEnabled: true },
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true, panelEnabled: true } })
    return jsonResponse({ ok: false }, 404)
  }

  const { React, render, flush } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })
  const { registrations } = installBundle(bundle)
  await settle()

  const page = registrations.get('main')
  let tree = render(page.thunk())
  for (let pass = 0; pass < 4; pass++) {
    await flush()
    tree = render(page.thunk())
  }
  const words = texts(tree)

  assert.ok(words.includes('Skill manager'), 'the page carries its own title')
  assert.ok(words.includes('Skills'), 'the skills tab is reachable from the page too')
  assert.ok(words.includes('Back to conversation'), 'a page needs a way back to the default panel')
  // The panel row's own opt-in switch belongs to the settings section only;
  // repeating it on the page would be a switch that hides the page it is on.
  assert.equal(
    words.includes('Show in the global panel list'),
    false,
    'the page must not offer to remove itself',
  )
})

test('the composer offers a picker that inserts the slash name of a chosen skill', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/skills')) {
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills: [
          {
            key: 'user-dsh::demo-writer',
            name: 'demo-writer',
            description: 'Draft product copy.',
            enabled: true,
            invocation: { modelInvocable: true, userInvocable: true },
          },
          {
            key: 'user-dsh::demo-audit',
            name: 'demo-audit',
            description: 'Review a diff.',
            enabled: true,
            invocation: { modelInvocable: true, userInvocable: true },
          },
        ],
        roots: [],
        shadowed: [],
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true, composerPicker: true } })
    return jsonResponse({ ok: false }, 404)
  }

  const { React, render, flush } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })
  const { registrations } = installBundle(bundle)

  // Both halves have to exist: the session-scoped button and the frame-wide
  // overlay that is not clipped by the composer's containing block.
  assert.equal(registrations.get('conversation.input.left')?.spec.id, 'skill-manager-picker')
  assert.equal(registrations.get('shell.overlay')?.spec.id, 'skill-manager-picker')

  const inputActions = {
    captureInsertion: () => ({ revision: 1 }),
    insertText: (text) => calls.push(text),
  }
  const buttonThunk = registrations.get('conversation.input.left').thunk

  let tree = render(buttonThunk({ inputActions }))
  for (let pass = 0; pass < 4; pass++) {
    await flush()
    tree = render(buttonThunk({ inputActions }))
  }
  const trigger = elements(tree).find((node) => node.type === 'button' && node.props?.['aria-label'] === 'Invoke a skill')
  assert.ok(trigger, 'the composer has to show the picker control while the setting is on')

  trigger.props.onClick()

  const panelThunk = registrations.get('shell.overlay').thunk
  let panel = render(panelThunk())
  for (let pass = 0; pass < 4; pass++) {
    await flush()
    panel = render(panelThunk())
  }
  const rows = elements(panel).filter((node) => node.props?.className === 'dsm-picker-row')
  assert.equal(rows.length, 2, 'every user-invocable skill is offered')

  rows[0].props.onClick()

  assert.deepEqual(calls, ['/demo-writer '], 'the pick inserts a claimable slash token at the caret')
})

test('the picker control disappears when the config turns it off', async () => {
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/skills')) return jsonResponse({ ok: true, enabled: true, skills: [], roots: [], shadowed: [] })
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true, composerPicker: false } })
    return jsonResponse({ ok: false }, 404)
  }

  const { React, render, flush } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })
  const { registrations } = installBundle(bundle)

  const buttonThunk = registrations.get('conversation.input.left').thunk
  let tree = render(buttonThunk({ inputActions: {} }))
  for (let pass = 0; pass < 4; pass++) {
    await flush()
    tree = render(buttonThunk({ inputActions: {} }))
  }

  assert.equal(tree, null, 'a switched-off picker leaves no empty cell in the composer row')
})
