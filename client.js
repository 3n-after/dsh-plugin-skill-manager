/**
 * dsh-plugin-skill-manager — Client half.
 *
 * One settings section. Everything it shows comes from the plugin's own HTTP
 * API (`/skill-manager/*`), because the page is a static web bundle: it has no
 * direct handle on the Host services that own the skill directories.
 *
 * Two constraints worth knowing before editing:
 *
 * 1. The section is a normal `settings.section` slot occupant. It renders inside
 *    the settings panel, uses only `--dsw-alias-*` theme tokens, and never
 *    touches the document outside its own subtree (except one `<style>` node,
 *    removed by the effect that added it).
 * 2. The master switch must stay usable while the plugin is off. Turning the
 *    plugin off is what disables everything else, so the switch itself posts to
 *    `/config`, the one route that keeps answering.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-skill-manager',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const API_ROOT = '/skill-manager'
    const NS = 'dsm'
    const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024

    // ── Strings ─────────────────────────────────────────────────────────────

    /**
     * The dictionary lives here rather than in `locale/*.json` because those
     * files describe the plugin to the registry (title, description, detail).
     * The locale service supplies the *active language*, which is what actually
     * has to switch at runtime.
     */
    const DICT = {
      en: {
        sectionTitle: 'Skill manager',
        sectionSubtitle: 'Scan, toggle, import and audit the skills DSH loads from this machine.',
        master: 'Enable skill manager',
        masterHint: 'Off = no scanning, no catalog injection, no agent tools, no write API.',
        on: 'On',
        off: 'Off',
        offNotice: 'The skill manager is turned off. Existing files and data are untouched; turn it on to scan again.',
        tabSkills: 'Skills',
        tabImport: 'Import',
        tabHealth: 'Health',
        tabMarket: 'Market',
        tabStats: 'Usage',
        search: 'Search by name, description or path',
        filterAll: 'All',
        filterEnabled: 'Enabled only',
        filterDisabled: 'Disabled only',
        filterZombie: 'Never used',
        refresh: 'Refresh',
        empty: 'No skills found in any scanned directory.',
        emptyFiltered: 'No skill matches this filter.',
        colName: 'Name',
        colPurpose: 'What it does',
        colSource: 'Source',
        colScope: 'Scope',
        colCalls: 'Loads',
        colLast: 'Last used',
        colHealth: 'Health',
        enable: 'Enable',
        disable: 'Disable',
        enableAll: 'Enable all',
        disableAll: 'Disable all',
        never: 'Never',
        global: 'Global',
        project: 'Project',
        invocationModel: 'model',
        invocationUser: 'user',
        invocationNone: 'not invocable',
        approximate: 'approximate',
        scopeGlobal: 'Global scope',
        scopeProject: 'This workspace only',
        saveScope: 'Save',
        modelFlag: 'disable-model-invocation',
        userFlag: 'user-invocable',
        importPick: 'Choose a .zip file',
        importLimit: 'Up to 64 MiB. A bundle per skill directory, or flat .md files.',
        preview: 'Preview',
        previewing: 'Reading archive…',
        importTarget: 'Installs into',
        importNew: 'New',
        importDuplicate: 'Duplicate',
        importSkip: 'Skip',
        importInstall: 'Install',
        importOverwrite: 'Overwrite',
        confirmImport: 'Install selected',
        importDone: 'Installed',
        importSkipped: 'Skipped',
        importFailed: 'Failed',
        problems: 'Archive notes',
        tokenExpired: 'The preview expired — upload the file again.',
        healthRun: 'Run checks',
        healthRunning: 'Checking…',
        healthClean: 'clean',
        healthErrors: 'errors',
        healthWarnings: 'warnings',
        healthFix: 'Apply safe fixes',
        healthFixed: 'Safe fixes applied',
        healthNone: 'No problems found.',
        more: 'more',
        shadowedTitle: 'Shadowed skills',
        shadowedHint: 'These exist in a later root and are not the copy DSH loads. Only the winning copy is listed above.',
        shadowedEmpty: 'No shadowed skills.',
        marketQuery: 'Search GitHub for skills',
        marketPlaceholder: 'pdf forms agent skill',
        marketRepo: 'or install owner/repo',
        marketToken: 'GitHub token (optional, raises the rate limit)',
        marketSaveToken: 'Save token',
        marketSearch: 'Search',
        marketInstall: 'Preview',
        marketStars: 'stars',
        marketNoToken: 'Without a token GitHub limits anonymous searches to a few per minute.',
        statsTotal: 'Skills',
        statsEnabled: 'Enabled',
        statsUsed: 'Used at least once',
        statsZombies: 'Never used',
        statsNote: 'Counts are approximate: they are attributed from completed `skill` tool calls.',
        statsTools: 'Manager tool calls',
        errorGeneric: 'Something went wrong',
        retry: 'Retry',
        saved: 'Saved',
        panelLabel: 'Skills',
        panelToggle: 'Show in the global panel list',
        panelHint: 'Adds a row to the sidebar panel list that opens this page in the main column.',
        panelRemove: 'Remove from panel list',
        pageTitle: 'Skill manager',
        backToConversation: 'Back to conversation',
        composerPicker: 'Show a skill picker in the message box',
        composerHint: 'Adds a control beside the composer that inserts /skill-name, so one skill is invoked on purpose instead of being guessed from the message.',
        pickerLabel: 'Skill',
        pickerTitle: 'Invoke a skill',
        pickerSearch: 'Search skills',
        pickerNoMatch: 'No skill matches that search.',
        pickerEmpty: 'No enabled skill is user-invocable yet.',
        pickerHint: 'Picking one inserts /name into the message; Enter then runs that skill.',
        close: 'Close',
        noDescription: 'No description in its frontmatter.',
        loading: 'Loading…',
        importTooLarge: '{name} is larger than the 64 MiB limit.',
        importAction: 'Import action',
        filterLabel: 'Filter skills',
        statsFailed: 'failed',
      },
      zh: {
        sectionTitle: 'Skill 管理器',
        sectionSubtitle: '扫描、开关、导入与体检本机 DSH 会加载的 Skill。',
        master: '启用 Skill 管理器',
        masterHint: '关闭后不扫描、不注入清单、不注册 Agent 工具、不提供写接口。',
        on: '开',
        off: '关',
        offNotice: 'Skill 管理器已关闭。已有文件与数据保持不变，重新开启即可再次扫描。',
        tabSkills: 'Skill 列表',
        tabImport: '导入',
        tabHealth: '体检',
        tabMarket: '市场',
        tabStats: '统计',
        search: '按名称、作用说明或路径搜索',
        filterAll: '全部',
        filterEnabled: '仅启用',
        filterDisabled: '仅停用',
        filterZombie: '从未调用',
        refresh: '刷新',
        empty: '所有已扫描目录中都没有 Skill。',
        emptyFiltered: '没有符合当前筛选的 Skill。',
        colName: '名称',
        colPurpose: '作用说明',
        colSource: '来源',
        colScope: '作用域',
        colCalls: '调用次数',
        colLast: '最后使用',
        colHealth: '体检',
        enable: '启用',
        disable: '停用',
        enableAll: '全部启用',
        disableAll: '全部停用',
        never: '从未',
        global: '全局',
        project: '项目',
        invocationModel: '模型可调用',
        invocationUser: '用户可调用',
        invocationNone: '不可调用',
        approximate: '近似统计',
        scopeGlobal: '全局作用域',
        scopeProject: '仅当前工作区',
        saveScope: '保存',
        modelFlag: 'disable-model-invocation',
        userFlag: 'user-invocable',
        importPick: '选择 .zip 文件',
        importLimit: '最大 64 MiB。支持每个 Skill 一个目录，或平铺的 .md 批量 Skill。',
        preview: '预览',
        previewing: '正在读取压缩包…',
        importTarget: '安装到',
        importNew: '新建',
        importDuplicate: '重复',
        importSkip: '跳过',
        importInstall: '安装',
        importOverwrite: '覆盖',
        confirmImport: '安装所选',
        importDone: '已安装',
        importSkipped: '已跳过',
        importFailed: '失败',
        problems: '压缩包检查结果',
        tokenExpired: '预览已过期，请重新上传文件。',
        healthRun: '开始体检',
        healthRunning: '体检中…',
        healthClean: '无问题',
        healthErrors: '错误',
        healthWarnings: '警告',
        healthFix: '应用安全修复',
        healthFixed: '已应用安全修复',
        healthNone: '未发现问题。',
        more: '项',
        shadowedTitle: '被遮蔽的 Skill',
        shadowedHint: '这些 Skill 存在于更晚的根目录，不是 DSH 实际加载的那份。上方列表只显示胜出的一份。',
        shadowedEmpty: '没有被遮蔽的 Skill。',
        marketQuery: '在 GitHub 上搜索 Skill',
        marketPlaceholder: 'pdf forms agent skill',
        marketRepo: '或直接安装 owner/repo',
        marketToken: 'GitHub token（可选，用于提高限流额度）',
        marketSaveToken: '保存 token',
        marketSearch: '搜索',
        marketInstall: '预览',
        marketStars: '星',
        marketNoToken: '未配置 token 时，GitHub 对匿名搜索有很低的频率限制。',
        statsTotal: 'Skill 总数',
        statsEnabled: '已启用',
        statsUsed: '至少用过一次',
        statsZombies: '从未调用',
        statsNote: '统计为近似值：来源是已完成的 `skill` 工具调用。',
        statsTools: '管理器工具调用',
        errorGeneric: '操作失败',
        retry: '重试',
        saved: '已保存',
        panelLabel: 'Skill',
        panelToggle: '显示在全局面板列表中',
        panelHint: '在侧边栏面板列表增加一行，点击后在本列打开这个页面。',
        panelRemove: '从面板列表移除',
        pageTitle: 'Skill 管理器',
        backToConversation: '返回会话',
        composerPicker: '在输入框显示技能选择器',
        composerHint: '在输入框旁加一个控件，点击后插入 /技能名，让某个技能被明确调用，而不是靠模型猜。',
        pickerLabel: '技能',
        pickerTitle: '调用技能',
        pickerSearch: '搜索技能',
        pickerNoMatch: '没有匹配的技能。',
        pickerEmpty: '还没有可被用户调用的已启用技能。',
        pickerHint: '选择后会插入 /名称，回车即由该技能执行。',
        close: '关闭',
        noDescription: 'frontmatter 里没有描述。',
        loading: '加载中…',
        importTooLarge: '{name} 超过了 64 MiB 的上限。',
        importAction: '导入方式',
        filterLabel: '筛选 Skill',
        statsFailed: '次失败',
      },
    }

    function normalizeLocale(id) {
      const value = String(id ?? '').toLowerCase()
      if (value.startsWith('zh')) return 'zh'
      return 'en'
    }

    // ── HTTP ────────────────────────────────────────────────────────────────

    /**
     * Resolved base path for the plugin API.
     *
     * A reverse-proxied deployment mounts the app under a prefix, and the page
     * has no reliable way to know it up front. The first successful JSON answer
     * wins and is remembered, so the extra probe happens at most once.
     */
    let apiBase = null

    function candidateBases() {
      const bases = [API_ROOT]
      try {
        const dir = new URL('.', document.baseURI).pathname.replace(/\/+$/, '')
        if (dir.length > 0 && dir !== '/') bases.push(`${dir}${API_ROOT}`)
      } catch {
        // A missing or odd baseURI simply means "site root", already covered.
      }
      return [...new Set(bases)]
    }

    async function api(path, init) {
      const bases = apiBase === null ? candidateBases() : [apiBase]
      let lastError = null
      for (const base of bases) {
        try {
          const response = await fetch(`${base}${path}`, { cache: 'no-store', ...(init ?? {}) })
          const contentType = String(response.headers.get('content-type') ?? '')
          if (!contentType.includes('application/json')) {
            // A 404 page rather than the API: try the next candidate.
            lastError = new Error(`no skill manager API at ${base}`)
            continue
          }
          apiBase = base
          const data = await response.json()
          return { ok: response.ok, status: response.status, data }
        } catch (error) {
          lastError = error
        }
      }
      throw lastError ?? new Error('network error')
    }

    const postJson = (path, body) =>
      api(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })

    /** Turn any failure shape into something a human can read. */
    function describeFailure(result) {
      const error = result?.data?.error
      if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
      return result?.data?.message ?? `HTTP ${result?.status ?? 0}`
    }

    // ── Small presentational pieces ─────────────────────────────────────────

    function Switch({ checked, disabled, label, onChange }) {
      return h(
        'button',
        {
          type: 'button',
          className: `${NS}-switch${checked ? ` ${NS}-switch-on` : ''}`,
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          'aria-label': label,
          title: label,
          disabled: disabled === true,
          onClick: () => onChange(!checked),
        },
        h('span', { className: `${NS}-switch-knob` }),
      )
    }

    function Badge({ tone, children, title }) {
      return h('span', { className: `${NS}-badge ${NS}-badge-${tone}`, title }, children)
    }

    function Button({ children, onClick, disabled, kind, title }) {
      return h(
        'button',
        {
          type: 'button',
          className: `${NS}-btn${kind ? ` ${NS}-btn-${kind}` : ''}`,
          onClick,
          disabled: disabled === true,
          title,
        },
        children,
      )
    }

    function Field({ label, children }) {
      return h(
        'label',
        { className: `${NS}-field` },
        h('span', { className: `${NS}-field-label` }, label),
        children,
      )
    }

    function Notice({ tone, children }) {
      // Errors interrupt the flow of a screen reader; everything else is a
      // polite status so a success message is never announced mid-sentence.
      const live =
        tone === 'error'
          ? { role: 'alert' }
          : { role: 'status', 'aria-live': 'polite' }
      return h('div', { className: `${NS}-notice ${NS}-notice-${tone}`, ...live }, children)
    }

    /** Fill `{name}` style placeholders in a translated string. */
    function fillTemplate(template, values) {
      return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) =>
        Object.hasOwn(values ?? {}, key) ? String(values[key]) : match,
      )
    }

    function Empty({ children }) {
      return h('div', { className: `${NS}-empty` }, children)
    }

    function formatWhen(value, never) {
      if (typeof value !== 'string' || value.length === 0) return never
      try {
        return new Date(value).toLocaleString()
      } catch {
        return value
      }
    }

    /**
     * One line saying why a skill is flagged, so the badge is never a dead end:
     * the list has to name the problem without making the user open the report.
     */
    function healthTitle(report, t) {
      const findings = Array.isArray(report?.findings) ? report.findings : []
      if (findings.length === 0) return t('healthNone')
      const lines = findings.slice(0, 4).map((finding) => `- ${finding?.message ?? finding?.code ?? ''}`)
      if (findings.length > 4) lines.push(`- … ${findings.length - 4} ${t('more')}`)
      return lines.join('\n')
    }

    /** `ctx.get(...)` throws for an unknown key; every optional service is read this way. */
    function softGet(ctx, key) {
      try {
        return ctx.get(key)
      } catch {
        return undefined
      }
    }

    /** Resolve one string in the active language, falling back to English. */
    function resolveText(ctx, key) {
      try {
        const active = softGet(ctx, 'locale')?.getLocale?.()?.active
        const dict = DICT[normalizeLocale(active)]
        return dict[key] ?? DICT.en[key] ?? key
      } catch {
        return DICT.en[key] ?? key
      }
    }

    // ── Global panel surface ────────────────────────────────────────────────
    //
    // The sidebar row and the main-column page have deliberately separate
    // lifetimes:
    //
    // * The row is rendered from ENTRY METADATA, not from the component. A
    //   component that returns null still leaves a clickable, blank navigation
    //   button, so "off" has to mean "not registered" — the disposer is the
    //   only thing that actually removes a row.
    // * The page is registered unconditionally. Tying it to the row once made
    //   the page unreachable whenever the row was off, which is the default.
    // * Re-registering a live `id`/`key` throws, so the previous row has to be
    //   disposed before the next one is registered, never after.

    const PANEL_ID = 'skill-manager'

    /**
     * Whether the sidebar row should exist right now.
     *
     * Module scope rather than component state because the registration effect
     * lives in `apply`, outside any component: a settings-panel re-render must
     * not be what keeps the row alive.
     */
    let panelWanted = false
    const panelWatchers = new Set()

    function subscribePanelWanted(watcher) {
      panelWatchers.add(watcher)
      return () => {
        panelWatchers.delete(watcher)
      }
    }

    function setPanelWanted(next) {
      const wanted = next === true
      if (panelWanted === wanted) return
      panelWanted = wanted
      for (const watcher of [...panelWatchers]) {
        try {
          watcher()
        } catch (error) {
          console.error('[skill-manager] panel row sync failed:', error)
        }
      }
    }

    /** Read the panel decision back out of a config document. */
    function panelDesired(config) {
      return config?.enabled === true && config?.panelEnabled === true
    }

    /**
     * The panel row glyph. The host passes a numeric `size`; every other
     * presentation detail belongs to the sidebar.
     */
    function PanelIcon(props) {
      const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
          className: `${NS}-panel-icon`,
        },
        h('path', { d: 'M4.5 8.2 12 4.3l7.5 3.9L12 12.1 4.5 8.2Z' }),
        h('path', { d: 'M4.5 12.2 12 16.1l7.5-3.9' }),
        h('path', { d: 'M4.5 15.9 12 19.8l7.5-3.9' }),
      )
    }

    /** The main-column surface: the same page, framed as an app panel. */
    function SkillManagerPage({ context }) {
      const layout = softGet(context, 'layout')
      const close = () => {
        try {
          // `null` asks the layout to fall back to the default panel; picking a
          // conversation id here would tie the page to one session.
          layout?.selectPanel?.(null)
        } catch (error) {
          console.error('[skill-manager] could not leave the panel page:', error)
        }
      }
      return h(SkillManagerSection, { context, surface: 'page', onClose: close })
    }

    // ── Composer skill picker ───────────────────────────────────────────────
    //
    // Two slots again, for the same reason as the panel: the button lives in
    // the composer tool row and owns `inputActions`, while the list has to
    // float above the card. The composer is a containing block for fixed
    // descendants, so a dropdown rendered inside the row would be clipped;
    // `shell.overlay` is the frame-wide layer that is not.
    //
    // The two halves talk through this store instead of sharing a component,
    // because a slot component cannot render into another slot.

    let pickerOpen = false
    let pickerInsert = null
    const pickerWatchers = new Set()

    function setPickerOpen(next) {
      const wanted = next === true
      if (pickerOpen === wanted) return
      pickerOpen = wanted
      for (const watcher of [...pickerWatchers]) {
        try {
          watcher()
        } catch (error) {
          console.error('[skill-manager] skill picker sync failed:', error)
        }
      }
    }

    function subscribePicker(watcher) {
      pickerWatchers.add(watcher)
      return () => {
        pickerWatchers.delete(watcher)
      }
    }

    /**
     * Offer the insertion callback from the session-scoped half to the
     * root-scoped one. Only the composer button receives `inputActions`.
     */
    function setPickerInsert(handler) {
      pickerInsert = typeof handler === 'function' ? handler : null
    }

    /**
     * A slash name is the native precise-invocation form: once the skill
     * catalog holds it, the editor turns `/name` into a claimed command chip
     * and Enter sends the skill rather than an ordinary message.
     */
    function skillToken(name) {
      return `/${name} `
    }

    /** Insert `/name` at the current draft caret, undoably. */
    function insertSkillToken(inputActions, name) {
      const token = skillToken(name)
      try {
        if (typeof inputActions?.captureInsertion === 'function') {
          const span = inputActions.captureInsertion()
          if (typeof inputActions?.insertText === 'function') {
            inputActions.insertText(token, span)
            return true
          }
        } else if (typeof inputActions?.insertText === 'function') {
          inputActions.insertText(token, undefined)
          return true
        }
      } catch (error) {
        console.error('[skill-manager] could not insert the skill token:', error)
      }
      // No editor to write into: leave the token on the clipboard so the
      // click still does something the user can act on.
      try {
        void navigator.clipboard?.writeText?.(token)
      } catch {
        // Clipboard access is optional; the picker still closes below.
      }
      return false
    }

    /** Skills the composer may claim: present, enabled and user-invocable. */
    function pickableSkills(skills) {
      return (Array.isArray(skills) ? skills : []).filter(
        (skill) => skill?.enabled === true && skill?.invocation?.userInvocable !== false,
      )
    }

    /**
     * The composer control. Renders nothing until the config says the picker
     * is on, so a disabled plugin leaves no empty cell behind.
     */
    function SkillPickerButton({ context, inputActions }) {
      const inventory = useInventory()
      const locale = normalizeLocale(
        softGet(context, 'locale')?.getLocale?.()?.active ?? document.documentElement.lang,
      )
      const t = (key) => DICT[locale]?.[key] ?? DICT.en[key] ?? key
      const [open, setOpen] = React.useState(pickerOpen)

      React.useEffect(() => subscribePicker(() => setOpen(pickerOpen)), [])

      const allowed = inventory.enabled === true && inventory.config?.composerPicker !== false
      const skills = pickableSkills(inventory.skills)

      React.useEffect(() => {
        if (!allowed) return undefined
        setPickerInsert((name) => {
          insertSkillToken(inputActions, name)
          setPickerOpen(false)
        })
        return () => setPickerInsert(null)
      }, [allowed, inputActions])

      if (!allowed) return null

      const toggle = () => {
        // Re-read on open so a switch flipped in settings shows up here
        // without a page reload.
        if (!pickerOpen) void inventory.reload()
        setPickerOpen(!pickerOpen)
      }

      return h(
        'button',
        {
          type: 'button',
          className: `${NS}-picker-trigger${open ? ` ${NS}-picker-trigger-on` : ''}`,
          title: t('pickerTitle'),
          'aria-label': t('pickerTitle'),
          'aria-expanded': open ? 'true' : 'false',
          onMouseDown: (event) => event.preventDefault(),
          onClick: toggle,
        },
        h(
          'svg',
          {
            width: 14,
            height: 14,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          h('path', { d: 'm12 3 2.2 5.3L19.5 10.5l-5.3 2.2L12 18l-2.2-5.3L4.5 10.5l5.3-2.2L12 3Z' }),
        ),
        h('span', { className: `${NS}-picker-trigger-label` }, t('pickerLabel')),
        skills.length > 0 ? h('span', { className: `${NS}-picker-count` }, String(skills.length)) : null,
      )
    }

    /** The floating list, rendered in the frame-wide overlay layer. */
    function SkillPickerPanel({ context }) {
      const [open, setOpen] = React.useState(pickerOpen)
      const [state, setState] = React.useState({ loading: false, skills: [], error: null })
      const [query, setQuery] = React.useState('')
      const locale = normalizeLocale(
        softGet(context, 'locale')?.getLocale?.()?.active ?? document.documentElement.lang,
      )
      const t = (key) => DICT[locale]?.[key] ?? DICT.en[key] ?? key

      React.useEffect(() => subscribePicker(() => setOpen(pickerOpen)), [])

      React.useEffect(() => {
        if (!open) return undefined
        let live = true
        // `prev` is read defensively: this renderer may publish the first
        // update before the component's own initial state is visible.
        setState((prev) => ({
          loading: true,
          error: null,
          skills: Array.isArray(prev?.skills) ? prev.skills : [],
        }))
        void (async () => {
          try {
            const [list, config] = await Promise.all([api('/skills'), api('/config')])
            if (!live) return
            const enabled = list.ok && list.data?.enabled !== false
            const composerPicker = config.ok ? config.data?.config?.composerPicker !== false : true
            if (!enabled || !composerPicker) {
              // The switch flipped between the click and the read.
              setPickerOpen(false)
              return
            }
            setState({
              loading: false,
              error: null,
              skills: pickableSkills(list.ok ? list.data.skills : []),
            })
          } catch (error) {
            if (!live) return
            setState({ loading: false, skills: [], error: error?.message ?? String(error) })
          }
        })()
        return () => {
          live = false
        }
      }, [open])

      // Escape closes: a floating list that traps the keyboard is worse than
      // no list.
      React.useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') setPickerOpen(false)
        }
        document.addEventListener?.('keydown', onKey)
        return () => document.removeEventListener?.('keydown', onKey)
      }, [open])

      if (!open) return null

      const needle = query.trim().toLowerCase()
      const available = Array.isArray(state.skills) ? state.skills : []
      const rows = available.filter(
        (skill) =>
          needle.length === 0 ||
          String(skill.name).toLowerCase().includes(needle) ||
          String(skill.description ?? '').toLowerCase().includes(needle),
      )

      return h(
        'div',
        { className: `${NS}-picker-layer` },
        h('div', {
          className: `${NS}-picker-scrim`,
          onClick: () => setPickerOpen(false),
          'aria-hidden': 'true',
        }),
        h(
          'div',
          { className: `${NS}-picker`, role: 'dialog', 'aria-label': t('pickerTitle') },
          h(
            'div',
            { className: `${NS}-picker-head` },
            h('span', { className: `${NS}-picker-title` }, t('pickerTitle')),
            h(Button, { onClick: () => setPickerOpen(false), title: t('close'), kind: 'ghost' }, t('close')),
          ),
          h('input', {
            className: `${NS}-input ${NS}-picker-search`,
            type: 'search',
            'aria-label': t('pickerSearch'),
            placeholder: t('pickerSearch'),
            value: query,
            autoFocus: true,
            onChange: (event) => setQuery(event.target.value),
          }),
          h(
            'div',
            { className: `${NS}-picker-list` },
            state.loading
              ? h(Empty, null, t('loading'))
              : rows.length === 0
                ? h(Empty, null, needle.length > 0 ? t('pickerNoMatch') : t('pickerEmpty'))
                : rows.map((skill) =>
                    h(
                      'button',
                      {
                        key: skill.key,
                        type: 'button',
                        className: `${NS}-picker-row`,
                        onClick: () => {
                          if (pickerInsert) pickerInsert(skill.name)
                          else setPickerOpen(false)
                        },
                      },
                      h('span', { className: `${NS}-picker-row-name` }, skill.name),
                      h(
                        'span',
                        { className: `${NS}-picker-row-desc` },
                        skill.description || t('noDescription'),
                      ),
                    ),
                  ),
          ),
          h('div', { className: `${NS}-picker-foot` }, t('pickerHint')),
        ),
      )
    }

    // ── Data hooks ──────────────────────────────────────────────────────────

    function useLocaleId() {
      const read = () => {
        try {
          return normalizeLocale(document.documentElement.lang || navigator.language)
        } catch {
          return 'en'
        }
      }
      const [locale, setLocale] = React.useState(read)
      return [locale, setLocale]
    }

    /**
     * One shared loader for the skill inventory plus the plugin config.
     *
     * Returns a refresh function so every panel can re-read after a write
     * instead of maintaining its own copy and drifting.
     */
    function useInventory() {
      const [state, setState] = React.useState({ loading: true, error: null, skills: [], roots: [], shadowed: [], config: null, enabled: true })
      const mounted = React.useRef(true)

      React.useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
        }
      }, [])

      const load = React.useCallback(async () => {
        setState((prev) => ({ ...prev, loading: true, error: null }))
        try {
          const [list, config] = await Promise.all([api('/skills'), api('/config')])
          if (!mounted.current) return
          if (!list.ok) {
            setState((prev) => ({ ...prev, loading: false, error: describeFailure(list) }))
            return
          }
          setState({
            loading: false,
            error: null,
            skills: Array.isArray(list.data.skills) ? list.data.skills : [],
            roots: Array.isArray(list.data.roots) ? list.data.roots : [],
            shadowed: Array.isArray(list.data.shadowed) ? list.data.shadowed : [],
            config: config.ok ? config.data.config : null,
            enabled: list.data.enabled !== false,
            registryAvailable: list.data.registryAvailable === true,
          })
        } catch (error) {
          if (!mounted.current) return
          setState((prev) => ({ ...prev, loading: false, error: error?.message ?? String(error) }))
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      return { ...state, reload: load, setState }
    }

    // ── Panels ──────────────────────────────────────────────────────────────

    function SkillRow({ skill, t, locale, busy, onToggle, onScope, stats, health }) {
      const purpose = String(skill.whenToUse ?? '').trim() || String(skill.description ?? '').trim()
      const invocation = skill.invocation ?? {}
      const invocations = []
      if (invocation.modelInvocable) invocations.push(t('invocationModel'))
      if (invocation.userInvocable) invocations.push(t('invocationUser'))
      const loads = stats?.[skill.name]?.loads ?? skill.loads ?? 0
      const lastUsed = stats?.[skill.name]?.lastUsedAt ?? skill.lastUsedAt
      // `undefined` means the report has not arrived yet; `null` would read as
      // "clean" and quietly vouch for a skill nobody has looked at.
      const healthBadge =
        health === undefined || health === null
          ? null
          : health.errors > 0
            ? h(Badge, { tone: 'error', title: healthTitle(health, t) }, `${t('healthErrors')}: ${health.errors}`)
            : health.warnings > 0
              ? h(Badge, { tone: 'warn', title: healthTitle(health, t) }, `${t('healthWarnings')}: ${health.warnings}`)
              : h(Badge, { tone: 'ok', title: healthTitle(health, t) }, t('healthClean'))

      return h(
        'div',
        { className: `${NS}-row${skill.enabled ? '' : ` ${NS}-row-off`}` },
        h(
          'div',
          { className: `${NS}-row-main` },
          h(
            'div',
            { className: `${NS}-row-title` },
            h('code', { className: `${NS}-name` }, skill.name),
            skill.scope === 'project'
              ? h(Badge, { tone: 'scope', title: t('scopeProject') }, t('project'))
              : h(Badge, { tone: 'muted', title: t('scopeGlobal') }, t('global')),
            invocations.length === 0
              ? h(Badge, { tone: 'warn', title: `${t('modelFlag')}: ${String(invocation.modelFlagRaw ?? '—')}` }, t('invocationNone'))
              : null,
            healthBadge,
          ),
          h('div', { className: `${NS}-row-purpose` }, purpose.length > 0 ? purpose : h('em', null, '—')),
          h(
            'div',
            { className: `${NS}-row-meta` },
            h('span', { className: `${NS}-meta` }, skill.rootLabel ?? skill.rootId),
            h('span', { className: `${NS}-meta ${NS}-path`, title: skill.path }, skill.path),
            h('span', { className: `${NS}-meta` }, `${t('colCalls')}: ${loads}`),
            h('span', { className: `${NS}-meta` }, `${t('colLast')}: ${formatWhen(lastUsed, t('never'))}`),
            h('span', { className: `${NS}-meta` }, invocations.join(' · ') || t('invocationNone')),
          ),
        ),
        h(
          'div',
          { className: `${NS}-row-actions` },
          h(Switch, {
            checked: skill.enabled === true,
            disabled: busy,
            label: skill.enabled ? t('disable') : t('enable'),
            onChange: (next) => onToggle(skill, next),
          }),
            h(
              'select',
              {
                className: `${NS}-select`,
                'aria-label': `${skill.name}: ${t('colScope')}`,
                value: skill.scope === 'project' ? 'project' : 'global',
                disabled: busy,
                title: t('colScope'),
                onChange: (event) => onScope(skill, event.target.value),
              },
            h('option', { value: 'global' }, t('global')),
            h('option', { value: 'project' }, t('project')),
          ),
        ),
      )
    }

    function SkillsPanel({ t, locale, inventory }) {
      const [query, setQuery] = React.useState('')
      const [filter, setFilter] = React.useState('all')
      const [busyKey, setBusyKey] = React.useState('')
      const [error, setError] = React.useState('')
      const [stats, setStats] = React.useState(null)
      const [health, setHealth] = React.useState(null)

      React.useEffect(() => {
        // Nothing to annotate until the inventory has arrived; skipping here
        // avoids a throwaway pair of requests on every page open.
        if (inventory.skills.length === 0) return undefined
        let alive = true
        void (async () => {
          try {
            const result = await api('/skills/stats')
            if (!alive) return
            const rows = result.data?.state?.skills
            if (rows !== null && typeof rows === 'object') setStats(rows)
          } catch {
            // Statistics are decoration here; the list still works without them.
          }
        })()
        return () => {
          alive = false
        }
      }, [inventory.skills])

      // The health column is part of the list, not only of the Health tab: a
      // broken skill has to be visible while scanning the inventory, otherwise
      // the user has to run a separate report to learn about it.
      React.useEffect(() => {
        if (inventory.skills.length === 0) return undefined
        let alive = true
        void (async () => {
          try {
            const result = await api('/skills/check')
            if (!alive) return
            const rows = result.data?.results
            if (!Array.isArray(rows)) return
            const byKey = new Map()
            for (const row of rows) {
              if (typeof row?.key === 'string') byKey.set(row.key, row)
            }
            setHealth(byKey)
          } catch {
            // A failing check must not take the inventory list down with it.
          }
        })()
        return () => {
          alive = false
        }
      }, [inventory.skills])

      const matches = React.useMemo(() => {
        const needle = query.trim().toLowerCase()
        return inventory.skills.filter((skill) => {
          if (filter === 'enabled' && !skill.enabled) return false
          if (filter === 'disabled' && skill.enabled) return false
          if (filter === 'zombie') {
            const loads = stats?.[skill.name]?.loads ?? skill.loads ?? 0
            if (!skill.enabled || loads > 0) return false
          }
          if (needle.length === 0) return true
          return [skill.name, skill.description, skill.whenToUse, skill.path, skill.rootLabel]
            .filter((value) => typeof value === 'string')
            .some((value) => value.toLowerCase().includes(needle))
        })
      }, [inventory.skills, query, filter, stats])

      const groups = React.useMemo(() => {
        const byRoot = new Map()
        for (const skill of matches) {
          const id = skill.rootId ?? 'unknown'
          if (!byRoot.has(id)) byRoot.set(id, { id, label: skill.rootLabel ?? id, path: skill.rootPath, skills: [] })
          byRoot.get(id).skills.push(skill)
        }
        return [...byRoot.values()]
      }, [matches])

      const call = async (path, body) => {
        const result = await postJson(path, body)
        if (!result.ok || result.data?.ok === false) throw new Error(describeFailure(result))
        return result.data
      }

      const toggle = async (skill, enabled) => {
        setBusyKey(skill.key)
        setError('')
        try {
          await call('/skills/toggle', { key: skill.key, enabled })
          await inventory.reload()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusyKey('')
        }
      }

      const bulk = async (rootId, enabled) => {
        setBusyKey(`bulk:${rootId}`)
        setError('')
        try {
          await call('/skills/bulk-toggle', { rootId, enabled })
          await inventory.reload()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusyKey('')
        }
      }

      const changeScope = async (skill, scope) => {
        const current = inventory.config ?? {}
        const overrides = { ...(current.scopeOverrides ?? {}), [skill.key]: scope }
        if (scope === 'global') delete overrides[skill.key]
        setBusyKey(skill.key)
        setError('')
        try {
          await call('/config', { config: { ...current, scopeOverrides: overrides } })
          await inventory.reload()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusyKey('')
        }
      }

      const shadowed = Array.isArray(inventory.shadowed) ? inventory.shadowed : []

      return h(
        'div',
        { className: `${NS}-panel` },
        h(
          'div',
          { className: `${NS}-toolbar` },
          h('input', {
            className: `${NS}-input ${NS}-grow`,
            type: 'search',
            'aria-label': t('search'),
            value: query,
            placeholder: t('search'),
            onChange: (event) => setQuery(event.target.value),
          }),
          h(
            'select',
            {
              className: `${NS}-select`,
              'aria-label': t('filterLabel'),
              value: filter,
              onChange: (event) => setFilter(event.target.value),
            },
            h('option', { value: 'all' }, t('filterAll')),
            h('option', { value: 'enabled' }, t('filterEnabled')),
            h('option', { value: 'disabled' }, t('filterDisabled')),
            h('option', { value: 'zombie' }, t('filterZombie')),
          ),
          h(Button, { onClick: inventory.reload, disabled: inventory.loading }, t('refresh')),
        ),
        error.length > 0 ? h(Notice, { tone: 'error' }, error) : null,
        inventory.skills.length === 0
          ? h(Empty, null, t('empty'))
          : groups.length === 0
            ? h(Empty, null, t('emptyFiltered'))
            : groups.map((group) =>
                h(
                  'section',
                  { className: `${NS}-group`, key: group.id },
                  h(
                    'header',
                    { className: `${NS}-group-head` },
                    h('span', { className: `${NS}-group-label`, title: group.path }, `${group.label} · ${group.skills.length}`),
                    h(
                      'span',
                      { className: `${NS}-group-actions` },
                      h(
                        Button,
                        { kind: 'ghost', disabled: busyKey === `bulk:${group.id}`, onClick: () => bulk(group.id, true) },
                        t('enableAll'),
                      ),
                      h(
                        Button,
                        { kind: 'ghost', disabled: busyKey === `bulk:${group.id}`, onClick: () => bulk(group.id, false) },
                        t('disableAll'),
                      ),
                    ),
                  ),
                  group.skills.map((skill) =>
                    h(SkillRow, {
                      key: skill.key,
                      skill,
                      t,
                      locale,
                      stats,
                      health: health?.get(skill.key),
                      busy: busyKey === skill.key,
                      onToggle: toggle,
                      onScope: changeScope,
                    }),
                  ),
                ),
              ),
        shadowed.length > 0
          ? h(
              'section',
              { className: `${NS}-group`, key: 'shadowed' },
              h('header', { className: `${NS}-group-head` }, [
                h('span', { className: `${NS}-group-label` }, `${t('shadowedTitle')} · ${shadowed.length}`),
                h('span', { className: `${NS}-hint` }, t('shadowedHint')),
              ]),
              shadowed.map((entry) =>
                h(
                  'div',
                  { className: `${NS}-row ${NS}-row-off`, key: entry.path },
                  h(
                    'div',
                    { className: `${NS}-row-main` },
                    h(
                      'div',
                      { className: `${NS}-row-title` },
                      h('code', { className: `${NS}-name` }, entry.name),
                    ),
                    h(
                      'div',
                      { className: `${NS}-row-meta` },
                      h('span', { className: `${NS}-meta` }, entry.rootLabel ?? ''),
                      h('span', { className: `${NS}-meta ${NS}-path`, title: entry.path }, entry.path),
                    ),
                  ),
                ),
              ),
            )
          : null,
      )
    }

    function ImportPanel({ t, inventory }) {
      const [file, setFile] = React.useState(null)
      const [preview, setPreview] = React.useState(null)
      const [decisions, setDecisions] = React.useState({})
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [result, setResult] = React.useState(null)
      const inputRef = React.useRef(null)
      /** Re-read the skill list so the new skills show up on this page. */
      const refreshInventory = async () => {
        if (typeof inventory?.reload === 'function') await inventory.reload()
      }

      const choose = (event) => {
        const picked = event.target.files?.[0] ?? null
        setPreview(null)
        setResult(null)
        setError('')
        setDecisions({})
        if (picked !== null && picked.size > MAX_ARCHIVE_BYTES) {
          setError(fillTemplate(t('importTooLarge'), { name: picked.name }))
          setFile(null)
          return
        }
        setFile(picked)
      }

      const runPreview = async () => {
        if (file === null) return
        setBusy('preview')
        setError('')
        setResult(null)
        try {
          const response = await fetch(
            `${apiBase ?? API_ROOT}/skills/import/preview`,
            { method: 'POST', headers: { 'content-type': 'application/zip' }, body: file },
          )
          const data = await response.json()
          if (!response.ok) throw new Error(data?.error?.message ?? `HTTP ${response.status}`)
          setPreview(data)
          const next = {}
          for (const row of data.skills ?? []) {
            next[row.name] = row.action ?? (row.status === 'duplicate' ? 'skip' : 'install')
          }
          setDecisions(next)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      const runInstall = async () => {
        if (preview === null) return
        setBusy('install')
        setError('')
        try {
          const payload = {
            decisions: Object.entries(decisions).map(([name, action]) => ({ name, action })),
          }
          if (typeof preview.archiveToken === 'string') payload.archiveToken = preview.archiveToken
          const response = await postJson('/skills/import/zip', payload)
          if (!response.ok) throw new Error(describeFailure(response))
          setResult(response.data)
          if (response.data?.error?.code === 'NO_SKILLS') setError(response.data.error.message)
          setPreview(null)
          setDecisions({})
          // A successful write has to be visible without a manual refresh:
          // reload the inventory list, statistics and health badges together.
          if (response.data?.error === undefined || response.data?.error === null) {
            await refreshInventory()
          }
        } catch (failure) {
          const message = String(failure?.message ?? failure)
          setError(/expired/i.test(message) ? t('tokenExpired') : message)
        } finally {
          setBusy('')
        }
      }

      return h(
        'div',
        { className: `${NS}-panel` },
        h(
          'div',
          { className: `${NS}-import-head` },
          h('input', {
            ref: inputRef,
            type: 'file',
            accept: '.zip,application/zip',
            'aria-label': t('importPick'),
            className: `${NS}-file`,
            onChange: choose,
          }),
          h(Button, { onClick: runPreview, disabled: file === null || busy !== '' }, busy === 'preview' ? t('previewing') : t('preview')),
        ),
        h('p', { className: `${NS}-hint` }, t('importLimit')),
        error.length > 0 ? h(Notice, { tone: 'error' }, error) : null,
        preview !== null
          ? h(
              'div',
              { className: `${NS}-card` },
              h('p', { className: `${NS}-hint` }, `${t('importTarget')}: ${preview.target ?? '—'}`),
              Array.isArray(preview.problems) && preview.problems.length > 0
                ? h(
                    'details',
                    { className: `${NS}-details` },
                    h('summary', null, `${t('problems')} (${preview.problems.length})`),
                    h(
                      'ul',
                      null,
                      preview.problems.slice(0, 50).map((problem, index) =>
                        h('li', { key: index }, `${problem.code ?? 'note'}: ${problem.message ?? String(problem)}`),
                      ),
                    ),
                  )
                : null,
              h(
                'table',
                { className: `${NS}-table` },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', null, t('colName')),
                    h('th', null, t('colPurpose')),
                    h('th', null, t('colSource')),
                    h('th', null, t('colScope')),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  (preview.skills ?? []).map((row) =>
                    h(
                      'tr',
                      { key: row.name },
                      h(
                        'td',
                        null,
                        h('code', null, row.name),
                        h(
                          'div',
                          { className: `${NS}-cell-sub` },
                          row.status === 'duplicate'
                            ? h(Badge, { tone: 'warn', title: row.existingPath }, t('importDuplicate'))
                            : h(Badge, { tone: 'ok' }, t('importNew')),
                        ),
                      ),
                      h('td', { className: `${NS}-cell-desc` }, row.description ?? ''),
                      h('td', { className: `${NS}-cell-path` }, row.existingPath ?? row.folder ?? ''),
                      h(
                        'td',
                        null,
                        h(
                          'select',
                          {
                            className: `${NS}-select`,
                            'aria-label': `${row.name}: ${t('importAction')}`,
                            value: decisions[row.name] ?? 'install',
                            onChange: (event) =>
                              setDecisions((prev) => ({ ...prev, [row.name]: event.target.value })),
                          },
                          h('option', { value: 'install' }, row.status === 'duplicate' ? t('importOverwrite') : t('importInstall')),
                          h('option', { value: 'skip' }, t('importSkip')),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: `${NS}-actions` },
                h(Button, { kind: 'primary', onClick: runInstall, disabled: busy !== '' }, t('confirmImport')),
              ),
            )
          : null,
        result !== null
          ? h(
              'div',
              { className: `${NS}-card` },
              h('p', { className: `${NS}-hint` }, `${t('importDone')}: ${(result.installed ?? []).length} · ${t('importSkipped')}: ${(result.skipped ?? []).length} · ${t('importFailed')}: ${(result.failed ?? []).length}`),
              (result.installed ?? []).length > 0
                ? h('ul', null, result.installed.map((row) => h('li', { key: row.name }, `${row.name} → ${row.path}`)))
                : null,
              (result.failed ?? []).length > 0
                ? h('ul', null, result.failed.map((row) => h('li', { key: row.name, className: `${NS}-err` }, `${row.name}: ${row.error}`)))
                : null,
            )
          : null,
      )
    }

    function HealthPanel({ t, inventory }) {
      const [report, setReport] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')

      const run = async () => {
        setBusy('check')
        setError('')
        try {
          const result = await api('/skills/check')
          if (!result.ok) throw new Error(describeFailure(result))
          setReport(result.data)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      const fix = async (key) => {
        setBusy(key)
        setError('')
        try {
          const result = await postJson('/skills/check/fix', { key })
          if (!result.ok) throw new Error(describeFailure(result))
          await run()
          await inventory.reload()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      return h(
        'div',
        { className: `${NS}-panel` },
        h(
          'div',
          { className: `${NS}-toolbar` },
          h(Button, { kind: 'primary', onClick: run, disabled: busy !== '' }, busy === 'check' ? t('healthRunning') : t('healthRun')),
        ),
        error.length > 0 ? h(Notice, { tone: 'error' }, error) : null,
        report !== null
          ? h(
              'div',
              { className: `${NS}-card` },
              h(
                'div',
                { className: `${NS}-summary` },
                h('span', null, `${report.summary?.total ?? 0} / ${t('healthClean')}`),
                h('span', null, `${report.summary?.withErrors ?? 0} ${t('healthErrors')}`),
                h('span', null, `${report.summary?.withWarnings ?? 0} ${t('healthWarnings')}`),
              ),
              (report.results ?? []).filter((row) => (row.findings ?? []).length > 0).length === 0
                ? h(Empty, null, t('healthNone'))
                : (report.results ?? [])
                    .filter((row) => (row.findings ?? []).length > 0)
                    .map((row) =>
                      h(
                        'div',
                        { className: `${NS}-finding-group`, key: row.key },
                        h(
                          'div',
                          { className: `${NS}-finding-head` },
                          h('code', null, row.name),
                          h('span', { className: `${NS}-meta ${NS}-path`, title: row.path }, row.path),
                          row.fixable === true
                            ? h(
                                Button,
                                { kind: 'ghost', disabled: busy !== '', onClick: () => fix(row.key) },
                                t('healthFix'),
                              )
                            : null,
                        ),
                        h(
                          'ul',
                          { className: `${NS}-findings` },
                          (row.findings ?? []).map((finding, index) =>
                            h(
                              'li',
                              { key: index, className: `${NS}-finding ${NS}-finding-${finding.severity}` },
                              h('span', { className: `${NS}-sev` }, finding.severity),
                              h('span', null, finding.message),
                            ),
                          ),
                        ),
                      ),
                    ),
            )
          : null,
      )
    }

    function MarketPanel({ t, inventory }) {
      const [query, setQuery] = React.useState('')
      const [repo, setRepo] = React.useState('')
      const [token, setToken] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [results, setResults] = React.useState(null)
      const [preview, setPreview] = React.useState(null)
      const [decisions, setDecisions] = React.useState({})
      const [status, setStatus] = React.useState('')

      const saveToken = async () => {
        setBusy('token')
        setError('')
        setStatus('')
        try {
          const current = inventory.config ?? {}
          const result = await postJson('/config', { config: { ...current, githubToken: token.trim() } })
          if (!result.ok) throw new Error(describeFailure(result))
          await inventory.reload()
          setStatus(t('saved'))
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      const search = async () => {
        setBusy('search')
        setError('')
        setPreview(null)
        try {
          const result = await api(`/github/search?q=${encodeURIComponent(query)}`)
          if (!result.ok) throw new Error(describeFailure(result))
          if (result.data?.ok === false) throw new Error(result.data?.error?.message ?? t('errorGeneric'))
          setResults(result.data)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      const inspect = async (spec) => {
        setBusy('inspect')
        setError('')
        setResults(null)
        setStatus('')
        setPreview(null)
        try {
          const result = await postJson('/github/install', { repo: spec, preview: true })
          if (!result.ok) throw new Error(describeFailure(result))
          const data = result.data
          // The market reuses the archive pipeline, so its preview already
          // follows the same rule: new skills are installed, duplicates wait
          // for the user to pick skip or overwrite.
          const next = {}
          for (const row of data.skills ?? []) {
            next[row.name] = row.action ?? (row.status === 'duplicate' ? 'skip' : 'install')
          }
          setDecisions(next)
          setPreview({ ...data, spec })
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      const install = async () => {
        if (preview === null) return
        setBusy('install')
        setError('')
        setStatus('')
        try {
          const rows = preview.skills ?? []
          const result = await postJson('/github/install', {
            repo: preview.spec,
            decisions: rows.map((row) => ({
              name: row.name,
              action:
                decisions[row.name] ?? row.action ?? (row.status === 'duplicate' ? 'skip' : 'install'),
            })),
          })
          if (!result.ok) throw new Error(describeFailure(result))
          const installed = (result.data.installed ?? []).length
          const skipped = (result.data.skipped ?? []).length
          setStatus(`${t('importDone')}: ${installed} · ${t('importSkipped')}: ${skipped}`)
          setPreview(null)
          setDecisions({})
          await inventory.reload()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy('')
        }
      }

      return h(
        'div',
        { className: `${NS}-panel` },
        h(
          'div',
          { className: `${NS}-toolbar` },
          h('input', {
            className: `${NS}-input ${NS}-grow`,
            type: 'search',
            'aria-label': t('marketQuery'),
            value: query,
            placeholder: t('marketPlaceholder'),
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && query.trim().length > 0) void search()
            },
          }),
          h(Button, { kind: 'primary', onClick: search, disabled: busy !== '' || query.trim().length === 0 }, t('marketSearch')),
        ),
        h(
          'div',
          { className: `${NS}-toolbar` },
          h('input', {
            className: `${NS}-input ${NS}-grow`,
            type: 'text',
            'aria-label': t('marketRepo'),
            value: repo,
            placeholder: t('marketRepo'),
            onChange: (event) => setRepo(event.target.value),
          }),
          h(Button, { onClick: () => inspect(repo.trim()), disabled: busy !== '' || repo.trim().length === 0 }, t('marketInstall')),
        ),
        h(
          'div',
          { className: `${NS}-toolbar` },
          h('input', {
            className: `${NS}-input ${NS}-grow`,
            type: 'password',
            'aria-label': t('marketToken'),
            value: token,
            placeholder: t('marketToken'),
            onChange: (event) => setToken(event.target.value),
          }),
          h(Button, { onClick: saveToken, disabled: busy !== '' }, t('marketSaveToken')),
        ),
        h('p', { className: `${NS}-hint` }, t('marketNoToken')),
        error.length > 0 ? h(Notice, { tone: 'error' }, error) : null,
        status.length > 0 ? h(Notice, { tone: 'ok' }, status) : null,
        results !== null
          ? h(
              'div',
              { className: `${NS}-card` },
              (results.results ?? []).length === 0
                ? h(Empty, null, t('emptyFiltered'))
                : h(
                    'ul',
                    { className: `${NS}-results` },
                    (results.results ?? []).map((row) =>
                      h(
                        'li',
                        { key: row.fullName },
                        h('code', null, row.fullName),
                        h('span', { className: `${NS}-meta` }, ` ${row.stars} ${t('marketStars')}`),
                        h('div', { className: `${NS}-cell-desc` }, String(row.description ?? '').slice(0, 200)),
                        h(Button, { kind: 'ghost', onClick: () => inspect(row.fullName), disabled: busy !== '' }, t('marketInstall')),
                      ),
                    ),
                  ),
              Array.isArray(results.warnings) && results.warnings.length > 0
                ? h('p', { className: `${NS}-hint` }, results.warnings.join(' · '))
                : null,
            )
          : null,
        preview !== null
          ? h(
              'div',
              { className: `${NS}-card` },
              h('p', { className: `${NS}-hint` }, `${preview.spec} → ${preview.target ?? '—'}`),
              h(
                'ul',
                null,
                (preview.skills ?? []).map((row) =>
                  h(
                    'li',
                    { key: row.name },
                    h('code', null, row.name),
                    ' ',
                    row.status === 'duplicate' ? h(Badge, { tone: 'warn' }, t('importDuplicate')) : h(Badge, { tone: 'ok' }, t('importNew')),
                    ' ',
                    h(
                      'select',
                      {
                        className: `${NS}-select`,
                        'aria-label': `${row.name}: ${t('importAction')}`,
                        value: decisions[row.name] ?? row.action ?? 'skip',
                        onChange: (event) =>
                          setDecisions((prev) => ({ ...prev, [row.name]: event.target.value })),
                      },
                      h(
                        'option',
                        { value: row.status === 'duplicate' ? 'overwrite' : 'install' },
                        row.status === 'duplicate' ? t('importOverwrite') : t('importInstall'),
                      ),
                      h('option', { value: 'skip' }, t('importSkip')),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: `${NS}-actions` },
                h(Button, { kind: 'primary', onClick: install, disabled: busy !== '' }, t('confirmImport')),
              ),
            )
          : null,
      )
    }

    function StatsPanel({ t }) {
      const [summary, setSummary] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        setBusy(true)
        setError('')
        try {
          const result = await api('/skills/stats')
          if (!result.ok) throw new Error(describeFailure(result))
          setSummary(result.data?.summary ?? null)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy(false)
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      return h(
        'div',
        { className: `${NS}-panel` },
        h(
          'div',
          { className: `${NS}-toolbar` },
          h(Button, { onClick: load, disabled: busy }, t('refresh')),
        ),
        error.length > 0 ? h(Notice, { tone: 'error' }, error) : null,
        summary === null
          ? h(Empty, null, t('statsNote'))
          : h(
              'div',
              null,
              h(
                'div',
                { className: `${NS}-summary` },
                h('span', null, `${t('statsTotal')}: ${summary.total ?? 0}`),
                h('span', null, `${t('statsEnabled')}: ${summary.enabled ?? 0}`),
                h('span', null, `${t('statsUsed')}: ${summary.used ?? 0}`),
                h('span', null, `${t('statsZombies')}: ${summary.zombieCount ?? 0}`),
              ),
              h('p', { className: `${NS}-hint` }, t('statsNote')),
              (summary.zombies ?? []).length > 0
                ? h(
                    'div',
                    { className: `${NS}-card` },
                    h('strong', null, t('statsZombies')),
                    h(
                      'ul',
                      null,
                      summary.zombies.slice(0, 100).map((row) => h('li', { key: row.key ?? row.name }, h('code', null, row.name))),
                    ),
                  )
                : null,
              Array.isArray(summary.toolCalls) && summary.toolCalls.length > 0
                ? h(
                    'div',
                    { className: `${NS}-card` },
                    h('strong', null, t('statsTools')),
                    h(
                      'ul',
                      null,
                      summary.toolCalls.map((row) =>
                        h(
                          'li',
                          { key: row.name },
                          `${row.name}: ${row.calls}${row.errors > 0 ? ` (${row.errors} ${t('statsFailed')})` : ''}`,
                        ),
                      ),
                    ),
                  )
                : null,
            ),
      )
    }

    // ── Section ─────────────────────────────────────────────────────────────

    function SkillManagerSection({ context, surface, onClose }) {
      const [locale] = useLocaleId()
      const t = React.useCallback(
        (key) => {
          const dict = DICT[normalizeLocale(locale)]
          return dict[key] ?? DICT.en[key] ?? key
        },
        [locale],
      )
      const inventory = useInventory()
      const [tab, setTab] = React.useState('skills')
      const [switching, setSwitching] = React.useState(false)
      const [switchError, setSwitchError] = React.useState('')

      const setMaster = async (next) => {
        setSwitching(true)
        setSwitchError('')
        try {
          const current = inventory.config ?? {}
          const result = await postJson('/config', { config: { ...current, enabled: next } })
          if (!result.ok) throw new Error(describeFailure(result))
          // The sidebar row is Host state, so it cannot wait for the poll: the
          // same write that turns the plugin off has to take the row away.
          setPanelWanted(panelDesired(result.data?.config))
          await inventory.reload()
        } catch (failure) {
          setSwitchError(failure?.message ?? String(failure))
        } finally {
          setSwitching(false)
        }
      }

      const setPanel = async (next) => {
        setSwitching(true)
        setSwitchError('')
        try {
          const current = inventory.config ?? {}
          const result = await postJson('/config', { config: { ...current, panelEnabled: next } })
          if (!result.ok) throw new Error(describeFailure(result))
          setPanelWanted(panelDesired(result.data?.config))
          await inventory.reload()
        } catch (failure) {
          setSwitchError(failure?.message ?? String(failure))
        } finally {
          setSwitching(false)
        }
      }

      const setComposer = async (next) => {
        setSwitching(true)
        setSwitchError('')
        try {
          const current = inventory.config ?? {}
          const result = await postJson('/config', { config: { ...current, composerPicker: next } })
          if (!result.ok) throw new Error(describeFailure(result))
          await inventory.reload()
        } catch (failure) {
          setSwitchError(failure?.message ?? String(failure))
        } finally {
          setSwitching(false)
        }
      }

      const tabs = [
        ['skills', t('tabSkills')],
        ['import', t('tabImport')],
        ['health', t('tabHealth')],
        ['market', t('tabMarket')],
        ['stats', t('tabStats')],
      ]

      const masterOn = inventory.config?.enabled !== false && inventory.enabled !== false
      const panelOn = inventory.config?.panelEnabled === true
      const composerOn = inventory.config?.composerPicker !== false
      const isPage = surface === 'page'
      const tabRefs = React.useRef({})

      // Roving focus for the tab strip: Left/Right wrap, Home/End jump. The
      // panel is mounted right after, so keyboard users get the same reach as
      // a mouse click without leaving the tablist.
      const moveTab = (event, index) => {
        const key = event?.key
        let nextIndex = -1
        if (key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
        else if (key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
        else if (key === 'Home') nextIndex = 0
        else if (key === 'End') nextIndex = tabs.length - 1
        if (nextIndex < 0) return
        event.preventDefault?.()
        const id = tabs[nextIndex][0]
        setTab(id)
        const node = tabRefs.current[id]
        if (node && typeof node.focus === 'function') node.focus()
      }

      return h(
        'div',
        { className: `${NS}-root${isPage ? ` ${NS}-page` : ''}` },
        h(
          'header',
          { className: `${NS}-head` },
          h(
            'div',
            { className: `${NS}-head-text` },
            h('h2', { className: `${NS}-title` }, isPage ? t('pageTitle') : t('sectionTitle')),
            isPage ? null : h('p', { className: `${NS}-subtitle` }, t('sectionSubtitle')),
          ),
          h(
            'div',
            { className: `${NS}-head-switch` },
            h('span', { className: `${NS}-switch-label` }, masterOn ? t('on') : t('off')),
            h(Switch, {
              checked: masterOn,
              disabled: switching || inventory.config === null,
              label: t('master'),
              onChange: setMaster,
            }),
          ),
        ),
        isPage
          ? null
          : h(
              'div',
              { className: `${NS}-panel-row` },
              h(
                'div',
                { className: `${NS}-panel-row-text` },
                h('span', { className: `${NS}-panel-row-label` }, t('panelToggle')),
                h('span', { className: `${NS}-hint` }, t('panelHint')),
              ),
              h(Switch, {
                checked: panelOn && masterOn,
                disabled: switching || !masterOn,
                label: t('panelToggle'),
                onChange: setPanel,
              }),
            ),
        isPage
          ? null
          : h(
              'div',
              { className: `${NS}-panel-row` },
              h(
                'div',
                { className: `${NS}-panel-row-text` },
                h('span', { className: `${NS}-panel-row-label` }, t('composerPicker')),
                h('span', { className: `${NS}-hint` }, t('composerHint')),
              ),
              h(Switch, {
                checked: composerOn && masterOn,
                disabled: switching || !masterOn,
                label: t('composerPicker'),
                onChange: setComposer,
              }),
            ),
        h('p', { className: `${NS}-hint` }, t('masterHint')),
        switchError.length > 0 ? h(Notice, { tone: 'error' }, switchError) : null,
        inventory.error !== null ? h(Notice, { tone: 'error' }, inventory.error) : null,
        masterOn
          ? h(
              'div',
              { className: `${NS}-body` },
              h(
                'nav',
                { className: `${NS}-tabs`, role: 'tablist', 'aria-label': t('sectionTitle') },
                tabs.map(([id, label], index) =>
                  h(
                    'button',
                    {
                      key: id,
                      id: `${NS}-tab-${id}`,
                      type: 'button',
                      role: 'tab',
                      'aria-selected': tab === id ? 'true' : 'false',
                      'aria-controls': `${NS}-tabpanel-${id}`,
                      tabIndex: tab === id ? 0 : -1,
                      ref: (node) => {
                        tabRefs.current[id] = node
                      },
                      className: `${NS}-tab${tab === id ? ` ${NS}-tab-active` : ''}`,
                      onClick: () => setTab(id),
                      onKeyDown: (event) => moveTab(event, index),
                    },
                    label,
                  ),
                ),
              ),
              h(
                'div',
                {
                  id: `${NS}-tabpanel-${tab}`,
                  role: 'tabpanel',
                  'aria-labelledby': `${NS}-tab-${tab}`,
                  className: `${NS}-tabpanel`,
                },
                tab === 'skills' ? h(SkillsPanel, { t, locale, inventory }) : null,
                tab === 'import' ? h(ImportPanel, { t, inventory }) : null,
                tab === 'health' ? h(HealthPanel, { t, inventory }) : null,
                tab === 'market' ? h(MarketPanel, { t, inventory }) : null,
                tab === 'stats' ? h(StatsPanel, { t }) : null,
              ),
            )
          : h(Notice, { tone: 'off' }, t('offNotice')),
        isPage && typeof onClose === 'function'
          ? h(
              'div',
              { className: `${NS}-actions` },
              h(Button, { kind: 'ghost', onClick: onClose }, t('backToConversation')),
            )
          : null,
      )
    }

    // ── Styles ──────────────────────────────────────────────────────────────

    const STYLE = `
.${NS}-root { display:flex; flex-direction:column; gap:10px; color:var(--dsw-alias-label-primary); font-family:var(--dsw-font-family); font-size:13px; }
.${NS}-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; }
.${NS}-title { margin:0; font-size:15px; font-weight:600; }
.${NS}-subtitle { margin:2px 0 0; font-size:12px; color:var(--dsw-alias-label-tertiary); }
.${NS}-head-switch { display:flex; align-items:center; gap:8px; flex-shrink:0; }
.${NS}-switch-label { font-size:12px; color:var(--dsw-alias-label-tertiary); }
.${NS}-hint { margin:0; font-size:12px; color:var(--dsw-alias-label-tertiary); }
.${NS}-switch { position:relative; width:36px; height:20px; padding:0; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); cursor:pointer; transition:background .15s ease, border-color .15s ease; }
.${NS}-switch:disabled { opacity:.5; cursor:default; }
.${NS}-switch-on { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
.${NS}-switch-knob { position:absolute; top:2px; left:2px; width:14px; height:14px; border-radius:50%; background:#fff; transition:transform .15s ease; }
.${NS}-switch-on .${NS}-switch-knob { transform:translateX(16px); }
.${NS}-body { display:flex; flex-direction:column; gap:10px; }
.${NS}-tabs { display:flex; gap:4px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.${NS}-tab { padding:6px 10px; border:0; border-bottom:2px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; cursor:pointer; }
.${NS}-tab-active { color:var(--dsw-alias-brand-primary); border-bottom-color:var(--dsw-alias-brand-primary); }
.${NS}-tab:focus-visible, .${NS}-btn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-2px; }
.${NS}-tabpanel { display:flex; flex-direction:column; gap:10px; }
.${NS}-panel { display:flex; flex-direction:column; gap:10px; }
.${NS}-toolbar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.${NS}-grow { flex:1 1 200px; min-width:120px; }
.${NS}-input, .${NS}-select { padding:5px 8px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:12px; font-family:inherit; }
.${NS}-input:focus, .${NS}-select:focus { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-1px; }
.${NS}-btn { padding:5px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:12px; cursor:pointer; }
.${NS}-btn:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
.${NS}-btn:disabled { opacity:.5; cursor:default; }
.${NS}-btn-primary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:#fff; }
.${NS}-btn-ghost { border-color:transparent; background:transparent; color:var(--dsw-alias-label-secondary); }
.${NS}-group { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; overflow:hidden; background:var(--dsw-alias-bg-layer-1); }
.${NS}-group-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 10px; background:var(--dsw-alias-bg-layer-2); border-bottom:1px solid var(--dsw-alias-border-l1); }
.${NS}-group-label { font-size:12px; font-weight:600; color:var(--dsw-alias-label-secondary); }
.${NS}-group-actions { display:flex; gap:4px; }
.${NS}-row { display:flex; gap:10px; align-items:flex-start; padding:8px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.${NS}-row:last-child { border-bottom:0; }
.${NS}-row-off { opacity:.62; }
.${NS}-row-main { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:3px; }
.${NS}-row-title { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.${NS}-name { font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
.${NS}-row-purpose { font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.45; }
.${NS}-row-meta { display:flex; gap:8px; flex-wrap:wrap; font-size:11px; color:var(--dsw-alias-label-tertiary); }
.${NS}-meta { white-space:nowrap; }
.${NS}-path { overflow:hidden; text-overflow:ellipsis; max-width:340px; }
.${NS}-row-actions { display:flex; align-items:center; gap:6px; flex-shrink:0; }
.${NS}-badge { display:inline-block; padding:0 6px; border-radius:999px; font-size:10px; line-height:16px; border:1px solid transparent; }
.${NS}-badge-ok { color:var(--dsw-alias-state-success-primary); border-color:var(--dsw-alias-state-success-primary); }
.${NS}-badge-warn { color:var(--dsw-alias-state-warn-primary); border-color:var(--dsw-alias-state-warn-primary); }
.${NS}-badge-error { color:var(--dsw-alias-state-error-primary); border-color:var(--dsw-alias-state-error-primary); }
.${NS}-badge-muted { color:var(--dsw-alias-label-tertiary); border-color:var(--dsw-alias-border-l2); }
.${NS}-badge-scope { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
.${NS}-badge-vendor { color:var(--dsw-alias-label-secondary); border-color:var(--dsw-alias-border-l2); }
.${NS}-notice { padding:8px 10px; border-radius:6px; font-size:12px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
.${NS}-notice-error { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.${NS}-notice-ok { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
.${NS}-notice-off { color:var(--dsw-alias-label-tertiary); }
.${NS}-empty { padding:16px; text-align:center; font-size:12px; color:var(--dsw-alias-label-tertiary); }
.${NS}-card { display:flex; flex-direction:column; gap:8px; padding:10px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.${NS}-summary { display:flex; gap:16px; flex-wrap:wrap; font-size:12px; color:var(--dsw-alias-label-secondary); }
.${NS}-table { width:100%; border-collapse:collapse; font-size:12px; }
.${NS}-table th, .${NS}-table td { text-align:left; padding:5px 6px; border-bottom:1px solid var(--dsw-alias-border-l1); vertical-align:top; }
.${NS}-cell-sub { margin-top:3px; }
.${NS}-cell-desc { color:var(--dsw-alias-label-secondary); }
.${NS}-cell-path { color:var(--dsw-alias-label-tertiary); font-size:11px; word-break:break-all; }
.${NS}-actions { display:flex; gap:8px; justify-content:flex-end; }
.${NS}-page { padding:16px 18px; gap:12px; max-width:960px; }
.${NS}-panel-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.${NS}-panel-row-text { display:flex; flex-direction:column; gap:2px; min-width:0; }
.${NS}-panel-row-label { font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
.${NS}-panel-icon { display:block; }
.${NS}-finding-group { display:flex; flex-direction:column; gap:4px; padding:8px 0; border-top:1px solid var(--dsw-alias-border-l1); }
.${NS}-finding-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.${NS}-findings { margin:0; padding-left:16px; display:flex; flex-direction:column; gap:2px; }
.${NS}-finding { font-size:12px; color:var(--dsw-alias-label-secondary); }
.${NS}-finding-error { color:var(--dsw-alias-state-error-primary); }
.${NS}-finding-warn { color:var(--dsw-alias-state-warn-primary); }
.${NS}-sev { display:inline-block; min-width:44px; font-size:10px; text-transform:uppercase; letter-spacing:.04em; }
.${NS}-results { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:8px; }
.${NS}-results li { display:flex; flex-direction:column; gap:3px; }
.${NS}-details summary { cursor:pointer; font-size:12px; color:var(--dsw-alias-label-secondary); }
.${NS}-err { color:var(--dsw-alias-state-error-primary); }
.${NS}-file { font-size:12px; }
.${NS}-import-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.${NS}-picker-trigger { display:inline-flex; align-items:center; gap:4px; height:24px; padding:0 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; cursor:pointer; white-space:nowrap; }
.${NS}-picker-trigger:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.${NS}-picker-trigger-on { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.${NS}-picker-count { font-size:10px; opacity:.7; }
.${NS}-picker-layer { position:fixed; inset:0; z-index:60; display:flex; align-items:center; justify-content:center; }
.${NS}-picker-scrim { position:absolute; inset:0; background:rgba(0,0,0,.28); }
.${NS}-picker { position:relative; width:min(560px, calc(100vw - 32px)); max-height:min(70vh, 560px); display:flex; flex-direction:column; gap:10px; padding:14px; border-radius:14px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)); box-shadow:0 18px 48px rgba(0,0,0,.32); font-family:var(--dsw-font-family); }
.${NS}-picker-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.${NS}-picker-title { font-size:14px; font-weight:600; color:var(--dsw-alias-label-primary); }
.${NS}-picker-search { width:100%; }
.${NS}-picker-list { display:flex; flex-direction:column; gap:2px; overflow:auto; min-height:0; }
.${NS}-picker-row { display:flex; flex-direction:column; gap:2px; text-align:left; padding:8px 10px; border:0; border-radius:8px; background:transparent; color:inherit; font:inherit; cursor:pointer; }
.${NS}-picker-row:hover { background:var(--dsw-alias-bg-layer-2); }
.${NS}-picker-row-name { font-size:13px; color:var(--dsw-alias-label-primary); }
.${NS}-picker-row-desc { font-size:12px; color:var(--dsw-alias-label-tertiary); overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
.${NS}-picker-foot { font-size:11px; color:var(--dsw-alias-label-tertiary); }
`

    // ── Entry ───────────────────────────────────────────────────────────────

    function apply(ctx) {
      if (ctx.effect && typeof document !== 'undefined') {
        ctx.effect(() => {
          const element = document.createElement('style')
          element.id = `${NS}-style`
          element.textContent = STYLE
          document.head.appendChild(element)
          return () => {
            try {
              element.remove()
            } catch {
              // The node may already be gone with the panel; nothing to undo.
            }
          }
        })
      }

      if (ctx.slots) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: PANEL_ID,
              order: 520,
              // A thunk so the navigation label follows a language switch.
              label: () => resolveText(ctx, 'sectionTitle'),
            },
            () => h(SkillManagerSection, { context: ctx }),
          ),
        )

        // The main-column page is registered once and stays: its reachability
        // from the sidebar is the row's job, not the page's. Wrapping both in
        // one registration made the page unroutable whenever the row was off,
        // which is the default state.
        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID }, () =>
              h(SkillManagerPage, { context: ctx }),
            ),
          )
        } catch (error) {
          console.error('[skill-manager] main panel failed to register:', error)
        }

        // Composer picker. The two halves sit in different slots on purpose:
        // the button is session-scoped because only session slots receive
        // `inputActions`, and the list is root-scoped because a floating card
        // inside the docked composer would be clipped by its containing block.
        try {
          ctx.slots.inject('conversation.input.left', () =>
            ctx.slots.register(
              { name: 'conversation.input.left', id: `${PANEL_ID}-picker`, order: 40 },
              (props) => h(SkillPickerButton, { context: ctx, inputActions: props?.inputActions }),
            ),
          )
        } catch (error) {
          console.error('[skill-manager] composer picker failed to register:', error)
        }

        try {
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: `${PANEL_ID}-picker`, order: 900 },
              () => h(SkillPickerPanel, { context: ctx }),
            ),
          )
        } catch (error) {
          console.error('[skill-manager] skill picker overlay failed to register:', error)
        }

        // Only the row comes and goes, so it owns its disposers apart from the
        // rest — flipping the switch must not remount the page below it.
        let panelDisposers = []

        const syncPanelRegistration = () => {
          // Dispose first: a live `id` cannot be registered twice, and the
          // throw would be swallowed into "no row at all" while the previous
          // row is already gone.
          for (const dispose of panelDisposers) {
            try {
              dispose()
            } catch {
              // Already gone with the seat; nothing to clean up.
            }
          }
          panelDisposers = []
          if (!panelWanted) return
          try {
            panelDisposers = [
              ctx.slots.inject('sidebar.panellist', () =>
                ctx.slots.register(
                  {
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 520,
                    label: () => resolveText(ctx, 'panelLabel'),
                  },
                  PanelIcon,
                ),
              ),
            ]
          } catch (error) {
            console.error('[skill-manager] sidebar panel row failed to register:', error)
          }
        }

        ctx.effect(() => subscribePanelWanted(syncPanelRegistration))

        // Seed the switch from the Host. A failed read is not an error to
        // surface: OFF is the default answer anyway, so an unreachable API
        // simply leaves the row absent.
        void (async () => {
          try {
            const result = await api('/config')
            if (result?.ok !== true) return
            setPanelWanted(panelDesired(result.data?.config))
            syncPanelRegistration()
          } catch {
            // Nothing to report: the row is optional by design.
          }
        })()
      }
    }

    return { apply, inject: ['slots'] }
  },
})
