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

  const sameDeps = (left, right) =>
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]))

  const hook = (init) => {
    const key = `${path.join('/')}#${cursor++}`
    if (!states.has(key)) states.set(key, init)
    return [states.get(key), (next) => {
      states.set(key, typeof next === 'function' ? next(states.get(key)) : next)
    }]
  }

  /** A memo slot that recomputes when its dependency list actually changes. */
  const memo = (factory, deps) => {
    const key = `${path.join('/')}#${cursor++}`
    const previous = states.get(`memo:${key}`)
    if (previous !== undefined && (deps === undefined || sameDeps(previous.deps, deps))) return previous.value
    const value = factory()
    states.set(`memo:${key}`, { deps, value })
    return value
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
    useMemo: memo,
    useCallback(fn, deps) {
      return memo(() => fn, deps)
    },
    useEffect(effect, deps) {
      const key = `${path.join('/')}#${cursor++}`
      const previous = states.get(`effect:${key}`)
      // A missing dependency list reruns after every render, as React does.
      if (previous !== undefined && deps !== undefined && sameDeps(previous.deps, deps)) return
      effects.push(() => {
        if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
        const cleanup = effect()
        states.set(`effect:${key}`, { deps, cleanup })
      })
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

// ── The market reuses the archive safety rules ──────────────────────────────

/** Mount the settings section and settle its first round of loads. */
async function mountSection(fetchImpl) {
  const { React, render, flush } = createRuntime()
  const bundle = await loadClientBundle({ React, document: { documentElement: { lang: 'en' } }, fetchImpl })
  const { registrations } = installBundle(bundle)
  const section = registrations.get('settings.section')
  const paint = () => render(section.thunk())
  let tree = paint()
  for (let pass = 0; pass < 6; pass++) {
    await flush()
    tree = paint()
  }
  return { bundle, tree, paint, flush }
}

const buttonText = (tree, text) =>
  elements(tree).find((node) => node.type === 'button' && texts(node).join('').trim() === text)

const tabNamed = (tree, text) =>
  elements(tree).find((node) => node.props?.role === 'tab' && texts(node).join('').trim() === text)

/** A GitHub preview with one skill already installed and one new skill. */
function marketPreview(repo) {
  return {
    ok: true,
    repo,
    target: 'C:/home/.dsh/skills',
    problems: [],
    skills: [
      {
        name: 'existing',
        status: 'duplicate',
        action: 'skip',
        description: 'Already on this machine.',
        existingPath: 'C:/home/.dsh/skills/existing/SKILL.md',
        folder: 'existing',
      },
      { name: 'brand-new', status: 'new', action: 'install', description: 'Not on this machine yet.', folder: 'brand-new' },
    ],
  }
}

async function openMarketPreview(harness) {
  tabNamed(harness.tree, 'Market').props.onClick()
  harness.tree = harness.paint()

  const repoInput = elements(harness.tree).find(
    (node) => node.type === 'input' && node.props?.['aria-label'] === 'or install owner/repo',
  )
  assert.ok(repoInput, 'the direct-install input needs an accessible name')
  repoInput.props.onChange({ target: { value: 'owner/repo' } })
  harness.tree = harness.paint()

  const previewButton = buttonText(harness.tree, 'Preview')
  assert.ok(previewButton, 'the repo button has to offer a preview')
  await previewButton.props.onClick()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()
}

function marketHarness() {
  const calls = []
  let listGets = 0
  const skills = [
    {
      key: 'user-dsh::existing',
      name: 'existing',
      description: 'Already on this machine.',
      path: 'C:/home/.dsh/skills/existing/SKILL.md',
      rootId: 'user-dsh',
      rootLabel: 'User .dsh',
      scope: 'global',
      enabled: true,
      invocation: { modelInvocable: true, userInvocable: true },
      loads: 0,
    },
  ]
  const fetchImpl = async (url, init) => {
    const target = String(url)
    if (target.includes('/github/install')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      calls.push(body)
      if (body.preview === true) return jsonResponse(marketPreview(body.repo))
      const installed = (body.decisions ?? [])
        .filter((row) => row.action !== 'skip')
        .map((row) => ({ name: row.name, path: `C:/home/.dsh/skills/${row.name}/SKILL.md` }))
      const skipped = (body.decisions ?? []).filter((row) => row.action === 'skip').map((row) => ({ name: row.name }))
      return jsonResponse({ ok: true, target: 'C:/home/.dsh/skills', installed, skipped })
    }
    if (target.includes('/skills/check')) return jsonResponse({ ok: true, results: [], summary: {} })
    if (target.includes('/skills/stats')) {
      return jsonResponse({ ok: true, summary: { total: 1, enabled: 1, used: 0, zombieCount: 1 }, state: { skills: {} } })
    }
    if (target.endsWith('/skills')) {
      listGets++
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills,
        roots: [{ id: 'user-dsh', label: 'User .dsh', path: 'C:/home/.dsh/skills', exists: true, count: skills.length }],
        shadowed: [],
        config: { enabled: true },
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true } })
    return jsonResponse({ ok: false, error: { code: 'NOT_FOUND' } }, 404)
  }
  return { fetchImpl, calls, listGets: () => listGets }
}

test('a market install keeps a duplicate skill by default and reports what it skipped', async () => {
  const fixture = marketHarness()
  const harness = await mountSection(fixture.fetchImpl)
  await openMarketPreview(harness)

  const select = elements(harness.tree).find(
    (node) => node.type === 'select' && node.props?.['aria-label'] === 'existing: Import action',
  )
  assert.ok(select, 'the duplicate row needs its own skip/overwrite choice')
  assert.equal(select.props.value, 'skip', 'a duplicate must start as skip, never as a silent overwrite')
  assert.ok(texts(harness.tree).some((word) => word.includes('Duplicate')), 'the duplicate has to be labelled')

  const listBefore = fixture.listGets()
  const confirm = buttonText(harness.tree, 'Install selected')
  assert.ok(confirm, 'the preview has to offer a confirm button')
  await confirm.props.onClick()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()

  const install = fixture.calls.find((call) => call.preview !== true)
  assert.ok(install, 'confirming has to send the install request')
  assert.deepEqual(install.decisions, [
    { name: 'existing', action: 'skip' },
    { name: 'brand-new', action: 'install' },
  ])
  const status = elements(harness.tree).find((node) => node.props?.role === 'status')
  assert.ok(status, 'the result message has to live in a polite live region')
  assert.match(texts(status).join(''), /Installed: 1 · Skipped: 1/)
  assert.ok(fixture.listGets() > listBefore, 'the list reloads after a market install')
  assert.deepEqual(
    fixture.calls.map((call) => call.preview === true),
    [true, false],
    'one preview request, then one confirmed install request',
  )
})

test('choosing overwrite on a duplicate sends overwrite, not a generic install', async () => {
  const fixture = marketHarness()
  const harness = await mountSection(fixture.fetchImpl)
  await openMarketPreview(harness)

  const select = elements(harness.tree).find(
    (node) => node.type === 'select' && node.props?.['aria-label'] === 'existing: Import action',
  )
  select.props.onChange({ target: { value: 'overwrite' } })
  harness.tree = harness.paint()

  await buttonText(harness.tree, 'Install selected').props.onClick()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()

  const install = fixture.calls.find((call) => call.preview !== true)
  assert.deepEqual(install.decisions, [
    { name: 'existing', action: 'overwrite' },
    { name: 'brand-new', action: 'install' },
  ])
  assert.match(texts(harness.tree).join(''), /Installed: 2 · Skipped: 0/)
})

test('a new skill in the market preview is labelled install, not overwrite', async () => {
  const fixture = marketHarness()
  const harness = await mountSection(fixture.fetchImpl)
  await openMarketPreview(harness)

  const select = elements(harness.tree).find(
    (node) => node.type === 'select' && node.props?.['aria-label'] === 'brand-new: Import action',
  )
  assert.equal(select.props.value, 'install')
  const labels = texts(select).map((text) => String(text).trim()).filter((text) => text.length > 0)
  assert.deepEqual(labels, ['Install', 'Skip'], 'a new row offers install or skip, never the word overwrite')
})

// ── Importing writes show up without a manual refresh ───────────────────────

function importHarness(initialSkills) {
  const counters = { list: 0, stats: 0, check: 0, preview: 0, confirm: 0 }
  const state = { skills: initialSkills, statsLoads: 0, checkClean: false }
  const fetchImpl = async (url, init) => {
    const target = String(url)
    if (target.includes('/skills/import/preview')) {
      counters.preview++
      return jsonResponse({
        ok: true,
        archiveToken: 'tok-1',
        target: 'C:/home/.dsh/skills',
        problems: [],
        skills: [
          { name: 'fresh', status: 'new', action: 'install', description: 'A brand new skill.', folder: 'fresh' },
        ],
      })
    }
    if (target.includes('/skills/import/zip')) {
      counters.confirm++
      state.skills = [
        {
          key: 'user-dsh::fresh',
          name: 'fresh',
          description: 'A brand new skill.',
          path: 'C:/home/.dsh/skills/fresh/SKILL.md',
          rootId: 'user-dsh',
          rootLabel: 'User .dsh',
          scope: 'global',
          enabled: true,
          invocation: { modelInvocable: true, userInvocable: true },
          loads: 0,
        },
      ]
      return jsonResponse({
        ok: true,
        installed: [{ name: 'fresh', path: 'C:/home/.dsh/skills/fresh/SKILL.md' }],
        skipped: [],
        failed: [],
      })
    }
    if (target.includes('/skills/check')) {
      counters.check++
      const checked = state.skills[0]
      return jsonResponse(
        state.checkClean
          ? {
              // checkAll reports every scanned skill, clean ones included.
              ok: true,
              results: [{ key: checked.key, name: checked.name, findings: [], errors: 0, warnings: 0 }],
              summary: { total: state.skills.length, withErrors: 0, withWarnings: 0, clean: state.skills.length },
            }
          : {
              ok: true,
              results: [
                {
                  key: checked.key,
                  name: checked.name,
                  findings: [{ code: 'missing-description', severity: 'error', message: 'Description is empty.' }],
                  errors: 1,
                  warnings: 0,
                  fixable: [],
                },
              ],
              summary: { total: 1, withErrors: 1, withWarnings: 0 },
            },
      )
    }
    if (target.includes('/skills/stats')) {
      counters.stats++
      const firstName = state.skills[0]?.name ?? 'fresh'
      const stateRows = state.statsLoads > 0
        ? { [firstName]: { name: firstName, loads: state.statsLoads, lastUsedAt: '2026-12-30T10:00:00.000Z' } }
        : {}
      return jsonResponse({
        ok: true,
        summary: { total: state.skills.length, enabled: state.skills.length, used: 0, zombieCount: state.skills.length },
        state: { version: 1, skills: stateRows },
      })
    }
    if (target.endsWith('/skills')) {
      counters.list++
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills: state.skills,
        roots: [{ id: 'user-dsh', label: 'User .dsh', path: 'C:/home/.dsh/skills', exists: true, count: state.skills.length }],
        shadowed: [],
        config: { enabled: true },
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true } })
    return jsonResponse({ ok: false, error: { code: 'NOT_FOUND' } }, 404)
  }
  return { fetchImpl, counters, state }
}

test('confirming a ZIP import reloads the list so the new skill appears without pressing Refresh', async () => {
  const fixture = importHarness([])
  const harness = await mountSection(fixture.fetchImpl)

  tabNamed(harness.tree, 'Import').props.onClick()
  harness.tree = harness.paint()

  const fileInput = elements(harness.tree).find((node) => node.type === 'input' && node.props?.type === 'file')
  assert.equal(fileInput.props?.['aria-label'], 'Choose a .zip file', 'the file control needs an accessible name')
  fileInput.props.onChange({ target: { files: [{ name: 'skills.zip', size: 9 }] } })
  harness.tree = harness.paint()

  await buttonText(harness.tree, 'Preview').props.onClick()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()
  assert.equal(fixture.counters.preview, 1)

  const listBefore = fixture.counters.list
  await buttonText(harness.tree, 'Install selected').props.onClick()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()

  assert.equal(fixture.counters.confirm, 1)
  assert.ok(fixture.counters.list > listBefore, 'a finished import has to reload the inventory')
  assert.match(texts(harness.tree).join(''), /Installed: 1 · Skipped: 0 · Failed: 0/)

  // Going back to the list now shows the freshly written skill.
  tabNamed(harness.tree, 'Skills').props.onClick()
  harness.tree = harness.paint()
  for (let pass = 0; pass < 3; pass++) {
    await harness.flush()
    harness.tree = harness.paint()
  }
  const words = texts(harness.tree)
  assert.ok(words.includes('fresh'), 'the imported skill shows up on the list tab without a manual refresh')
  assert.ok(words.includes('A brand new skill.'), 'its purpose is shown, not just its name')
})

test('an oversized archive is refused with a translated message in an alert', async () => {
  const fixture = importHarness([])
  const harness = await mountSection(fixture.fetchImpl)
  tabNamed(harness.tree, 'Import').props.onClick()
  harness.tree = harness.paint()
  const fileInput = elements(harness.tree).find((node) => node.type === 'input' && node.props?.type === 'file')
  fileInput.props.onChange({ target: { files: [{ name: 'huge.zip', size: 64 * 1024 * 1024 + 1 }] } })
  harness.tree = harness.paint()

  const alert = elements(harness.tree).find((node) => node.props?.role === 'alert')
  assert.ok(alert, 'an input error has to be announced')
  assert.equal(texts(alert).join(''), 'huge.zip is larger than the 64 MiB limit.')
  assert.equal(fixture.counters.preview, 0, 'an oversized file never reaches the upload')
})

test('Refresh in the list re-reads health and statistics, not only the names', async () => {
  const initial = [
    {
      key: 'user-dsh::taken',
      name: 'taken',
      description: 'An existing skill.',
      path: 'C:/home/.dsh/skills/taken/SKILL.md',
      rootId: 'user-dsh',
      rootLabel: 'User .dsh',
      scope: 'global',
      enabled: true,
      invocation: { modelInvocable: true, userInvocable: true },
      loads: 0,
    },
  ]
  const fixture = importHarness(initial)
  const harness = await mountSection(fixture.fetchImpl)
  assert.equal(fixture.counters.stats, 1)
  assert.equal(fixture.counters.check, 1)
  assert.ok(texts(harness.tree).some((word) => word.includes('errors: 1')))
  assert.ok(texts(harness.tree).some((word) => word.includes('Loads: 0')))

  // The same skill changes on disk: it is now clean and has been loaded.
  fixture.state.statsLoads = 3
  fixture.state.checkClean = true
  await buttonText(harness.tree, 'Refresh').props.onClick()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()
  await harness.flush()
  harness.tree = harness.paint()

  assert.equal(fixture.counters.stats, 2, 'Refresh has to re-read usage counts even when the skill count is unchanged')
  assert.equal(fixture.counters.check, 2, 'Refresh has to re-read the health verdict even when the skill count is unchanged')
  const words = texts(harness.tree)
  assert.ok(words.some((word) => word.includes('Loads: 3')))
  assert.ok(words.includes('clean'), 'the stale error badge has to be replaced by the fresh verdict')
  assert.equal(words.some((word) => word.includes('errors: 1')), false)
})

// ── Keyboard and screen-reader structure of the settings section ────────────

function accessibilityHarness() {
  const skills = [
    {
      key: 'user-dsh::taken',
      name: 'taken',
      description: 'An existing skill.',
      path: 'C:/home/.dsh/skills/taken/SKILL.md',
      rootId: 'user-dsh',
      rootLabel: 'User .dsh',
      scope: 'global',
      enabled: true,
      invocation: { modelInvocable: true, userInvocable: true },
      loads: 0,
    },
  ]
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes('/skills/check')) return jsonResponse({ ok: true, results: [], summary: {} })
    if (target.includes('/skills/stats')) {
      return jsonResponse({ ok: true, summary: { total: 1, enabled: 1, used: 0, zombieCount: 1 }, state: { skills: {} } })
    }
    if (target.endsWith('/skills')) {
      return jsonResponse({
        ok: true,
        enabled: true,
        registryAvailable: true,
        skills,
        roots: [{ id: 'user-dsh', label: 'User .dsh', path: 'C:/home/.dsh/skills', exists: true, count: 1 }],
        shadowed: [],
        config: { enabled: true },
      })
    }
    if (target.includes('/config')) return jsonResponse({ ok: true, config: { enabled: true } })
    return jsonResponse({ ok: false, error: { code: 'NOT_FOUND' } }, 404)
  }
  return fetchImpl
}

test('the tabs are wired to their panel and respond to arrow, Home and End keys', async () => {
  const harness = await mountSection(accessibilityHarness())
  const tabs = elements(harness.tree).filter((node) => node.props?.role === 'tab')
  assert.equal(tabs.length, 5)
  for (const tab of tabs) {
    assert.ok(typeof tab.props.id === 'string' && tab.props.id.length > 0, 'every tab needs an id')
    assert.ok(typeof tab.props['aria-controls'] === 'string', 'every tab needs to name its panel')
    assert.ok(tab.props.tabIndex === 0 || tab.props.tabIndex === -1, 'inactive tabs stay reachable by keyboard, not by Tab')
  }
  const active = tabs.find((tab) => tab.props['aria-selected'] === 'true')
  assert.equal(texts(active).join(''), 'Skills')
  assert.equal(active.props.tabIndex, 0)
  assert.equal(tabs.filter((tab) => tab.props.tabIndex === 0).length, 1, 'only the selected tab is a tab stop')

  let panel = elements(harness.tree).find((node) => node.props?.role === 'tabpanel')
  assert.ok(panel)
  assert.equal(panel.props.id, active.props['aria-controls'])
  assert.equal(panel.props['aria-labelledby'], active.props.id)
  assert.ok(elements(panel).some((node) => node.type === 'input'), 'the selected panel actually holds the list controls')

  let prevented = false
  active.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true } })
  assert.equal(prevented, true, 'the tab strip claims the arrow key')
  harness.tree = harness.paint()
  let now = elements(harness.tree).find((node) => node.props?.role === 'tab' && node.props['aria-selected'] === 'true')
  assert.equal(texts(now).join(''), 'Import')
  panel = elements(harness.tree).find((node) => node.props?.role === 'tabpanel')
  assert.equal(panel.props.id, now.props['aria-controls'])

  now.props.onKeyDown({ key: 'End', preventDefault: () => {} })
  harness.tree = harness.paint()
  now = elements(harness.tree).find((node) => node.props?.role === 'tab' && node.props['aria-selected'] === 'true')
  assert.equal(texts(now).join(''), 'Usage')

  now.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => {} })
  harness.tree = harness.paint()
  now = elements(harness.tree).find((node) => node.props?.role === 'tab' && node.props['aria-selected'] === 'true')
  assert.equal(texts(now).join(''), 'Skills', 'ArrowRight wraps from the last tab to the first')

  now.props.onKeyDown({ key: 'Home', preventDefault: () => {} })
  harness.tree = harness.paint()
  now = elements(harness.tree).find((node) => node.props?.role === 'tab' && node.props['aria-selected'] === 'true')
  assert.equal(texts(now).join(''), 'Skills')
})

test('every input and select in every tab has an accessible name', async () => {
  const harness = await mountSection(accessibilityHarness())
  const labels = { Skills: 'Skills', Import: 'Import', Health: 'Health', Market: 'Market', Usage: 'Usage' }
  for (const [label, id] of Object.entries(labels)) {
    const tab = tabNamed(harness.tree, label)
    assert.ok(tab, `tab ${id} missing`)
    tab.props.onClick()
    harness.tree = harness.paint()
    for (let pass = 0; pass < 3; pass++) {
      await harness.flush()
      harness.tree = harness.paint()
    }
    const fields = elements(harness.tree).filter(
      (node) => node.type === 'input' || node.type === 'select' || (node.type === 'button' && node.props?.role === 'switch'),
    )
    for (const field of fields) {
      const name = field.props?.['aria-label']
      assert.ok(typeof name === 'string' && name.trim().length > 0, `${label} tab: unnamed ${field.type} (${field.props?.type ?? field.props?.role})`)
    }
  }
})
