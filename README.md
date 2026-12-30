# dsh-plugin-skill-manager

A DSH (DeepSeek Harness) plugin that manages the skills installed on your
machine: scan them, turn them on and off, import them from a ZIP or GitHub,
audit their frontmatter, and call them precisely from the message box.

中文说明见下方。

---

## What it does

- **Scans** the four skill roots DSH actually reads, and lists every skill
  with its purpose (description), origin, scope, on/off state, call count and
  last-used time.
- **Master switch.** Turning the plugin off stops the scan, contributes no
  prompt text, unregisters every agent tool, and answers `403` on every write
  route — including from a second window, without a restart.
- **Per-skill toggles** that really rename `SKILL.md` ⇄ `SKILL.md.disabled`,
  idempotent and duplicate-safe; plus a bulk toggle per source directory.
- **ZIP import** with preview first, then confirm by ticket. Path traversal,
  absolute paths, symlinks and compression bombs are rejected before anything
  is written; duplicates are offered as overwrite or skip.
- **Health check** (frontmatter, kebab-case name, description, references,
  invocation flags) with safe fixes that rename files and directories only —
  never what a skill *says*.
- **GitHub market** search (or `owner/repo` direct install) that reuses the
  same import pipeline, so a market install is previewed and audited too.
  Duplicates in the preview start as *skip* and are overwritten only when you
  pick overwrite for that row; the result line reports how many were installed
  and skipped.
- **Usage stats** attributed from completed `skill` tool calls, labelled
  approximate, filterable for never-called "zombie" skills.
- **Composer picker**: a control in the message box that inserts
  `/skill-name` for a skill you pick, so invocation is explicit instead of a
  model guess. The token is claimed by the editor as a command chip and runs
  that skill on Enter.

## Install

```bash
dsh plugin --profile web add https://github.com/3n-after/dsh-plugin-skill-manager
```

Local directory install works the same way:

```bash
dsh plugin --profile web add ./skill-manager
```

No build step, no dependencies to install: the Host half is plain ESM and the
Client half is a browser bundle served as-is. Restart DSH after installing.

## Three surfaces, one page

- **Settings → Skill manager** (`settings.section`), always registered.
- **Global panel row** (`sidebar.panellist`, opt-in via `panelEnabled`) that
  opens the same page in the main column.
- **Composer picker** (`conversation.input.left` + `shell.overlay`, on by
  default) for precise `/skill-name` invocation from the message box.

## Configuration

Persisted at `~/.dsh/plugins/skill-manager/config.json` under a cross-process
lock. Every value is editable from the settings page; writes are atomic.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | The master switch. |
| `injectCatalog` | `false` | Inject the enabled-skill catalog into the system prompt. Off by default because DSH already injects one. |
| `injectMode` | `'auto'` | `auto` injects only when the native `skill` tool is absent. |
| `extraSkillDirs` | `[]` | Extra roots scanned after the four built-ins. |
| `scopeOverrides` | `{}` | Restrict a skill to a workspace, keyed by skill key; `#workspace` suffix pins it to one directory. |
| `githubToken` | `''` | GitHub API token, raising rate limits for market searches. |
| `installDir` | `''` | Where ZIP and market installs land (default `~/.dsh/skills`). |
| `keepImportSource` | `false` | Keep the extracted package directory after an install (debugging aid). |
| `statsEnabled` | `true` | Collect usage counters. |
| `panelEnabled` | `false` | Show the global panel row. |
| `composerPicker` | `true` | Show the skill picker in the message box. |

## Agent tools

`skill_list`, `skill_enable`, `skill_disable`, `skill_bulk_toggle`,
`skill_check`, `skill_import_zip`, `skill_search_github`,
`skill_install_github` — all registered with `when: () => config.enabled`,
so turning the plugin off unregisters them. Writes append to `audit.log`
next to the config.

## Tests

```bash
npm test        # node test/run.js, single process
```

105 cases across scanning, toggling, ZIP safety (traversal, bombs, CRC),
config locking, health checks, the HTTP API (master-switch silence,
loopback/CORS guards, degradation without `ctx.skills` or `webServer`),
Client rendering (settings section, panel row, composer picker, import and
market confirmation flows, accessibility semantics), and static text checks
(key parity between languages, no hard-coded user-facing errors).

## Layout

```
lib/index.js          Host entry: apply(ctx, config), routes, tools, prompt section
lib/skill-files.js    The four roots, frontmatter parsing, scanning, renaming
lib/skill-zip.js      Zero-dependency ZIP reader/writer with safety checks
lib/skill-check.js    Health findings and safe fixes
lib/skill-stats.js    Usage counters
lib/config-store.js   Persisted config, cross-process lock, audit log
lib/github-market.js  GitHub search/inspect/download
client.js             Browser bundle: settings section, panel page, composer picker
locale/               Display metadata (title/description/detail) per language
docs/DETAIL.md         The detail-page document
docs/PRINCIPLES.md     The durable decision rules this plugin follows
docs/GOALS.md          What "good" means here, with baselines and results
docs/RESEARCH.md       Pre-change findings and what the tests measured
test/                 The test suite
```

## Security notes

- ZIP entries are validated before extraction: no `..`, no absolute paths, no
  symlinks, no encrypted entries, per-entry and total size caps, compression
  ratio cap.
- Every skill write goes through a staging directory and an atomic rename.
- The HTTP API serves loopback only; writes additionally require a matching
  Origin.
- `ctx.skills` and `ctx.webServer` are capability-detected; the plugin
  degrades to file management plus UI when either is absent.

## Not in scope

No prompt rewriting, no automatic description improvement, no skill content
diagnosis, no cloud account. The plugin never edits what a skill *says*.

---

# dsh-plugin-skill-manager（中文）

管理本机 DSH skill 的插件：扫描、开关、ZIP/GitHub 导入、规范体检，以及从输入框精确调用。

## 功能

- **扫描** DSH 实际读取的四个 skill 根目录，列出每个 skill 的作用说明、来源、作用域、开关状态、调用次数与最后使用时间。
- **总开关**：关闭后停止扫描、不注入提示词、注销全部 Agent 工具、写路由一律 403——第二个窗口同样立即生效，无需重启。
- **单 Skill 开关**：真正重命名 `SKILL.md` ⇄ `SKILL.md.disabled`，幂等且重复安全；另有按来源目录的批量开关。
- **ZIP 导入**：先预览、再凭票确认；路径穿越、绝对路径、符号链接与压缩炸弹在写入前被拒绝；重复项可选覆盖或跳过。
- **规范体检**：frontmatter、kebab-case 名称、描述、引用文件、调用开关；安全修复只改文件名/目录名，绝不改 skill 正文。
- **GitHub 市场**：关键词搜索或 `owner/repo` 直装，复用同一导入管线，因此市场安装同样经过预览与安全校验。
  预览里的重复项默认**跳过**，只有逐行选择覆盖才会覆盖；结果行会写明安装与跳过的数量。
- **使用统计**：按已完成的 `skill` 工具调用归因，标注为「近似统计」，可筛选从未调用的僵尸 Skill。
- **输入框技能选择器**：在输入框旁插入 `/技能名`，被编辑器认领为命令芯片，回车即执行该技能——精准调用而非让模型猜。

## 安装

```bash
dsh plugin --profile web add https://github.com/3n-after/dsh-plugin-skill-manager
```

本地目录安装同理：`dsh plugin --profile web add ./skill-manager`。无构建步骤、无需安装依赖；Host 半是纯 ESM，Client 半是浏览器 bundle 原样提供。安装后重启 DSH。

## 三个界面，一页

- **设置 → Skill 管理器**（`settings.section`），常驻注册。
- **全局面板行**（`sidebar.panellist`，由 `panelEnabled` 开关），点击后在主列打开同一页面。
- **输入框技能选择器**（`conversation.input.left` + `shell.overlay`，默认开），用于在输入框里精准插入 `/技能名`。

## 配置

持久化于 `~/.dsh/plugins/skill-manager/config.json`，跨进程锁保护，写入原子。全部可在设置页编辑，字段含义见上方表格。

## 测试

```bash
npm test        # node test/run.js，单进程运行
```

105 个用例：扫描、开关、ZIP 安全（穿越、炸弹、CRC）、配置锁、体检、HTTP API（总开关静默、loopback/跨源守卫、无 `ctx.skills` 或 `webServer` 时降级）、Client 渲染（设置分区、面板行、输入框选择器、导入与市场确认流程、可访问性语义），以及静态文案检查（两种语言键一致、无硬编码错误）。
