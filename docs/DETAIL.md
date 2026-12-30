# Skill manager

One settings page for the skills DSH loads on this machine: the project roots
(`.dsh/skills`, `.agents/skills` under the working directory) and the user
roots (`~/.dsh/skills`, `~/.agents/skills`).

Skills that other agents keep in their own directories (Codex, Manus,
WorkBuddy, Qoder, …) are deliberately not listed: DSH never reads those, so
showing them here would offer switches that cannot do anything.

The plugin is a **file manager with a UI**, not a skill runtime. It reads the
same `SKILL.md` files the native filesystem provider reads, and its only write
to a skill directory is a rename. That keeps it honest: whatever the page shows
is what the next scan of those directories will show.

## What it does

| Area | Behaviour |
| --- | --- |
| Scan | The four DSH roots, project first. Same-name skills collapse to the highest-priority one; the losers are reported as `shadowed`. |
| Master switch | Off means no scan, no catalog injection, no agent tools, and every write route answers `403 PLUGIN_DISABLED`. Files are untouched. |
| Per-skill switch | `SKILL.md` ⇄ `SKILL.md.disabled`. No content is edited, so both directions round-trip. |
| Bulk switch | Every skill under one source directory, one at a time, reporting per-skill failures instead of aborting. |
| ZIP import | Preview first, then confirm by ticket. Path traversal, absolute paths, symlinks and compression bombs are rejected before anything is written. |
| Health | Frontmatter, name shape, description, references, invocation flags. Safe fixes rename files and directories only. |
| Usage | Load counts attributed from completed `skill` tool calls. Labelled approximate in the UI. |
| Market | GitHub search, or `owner/repo`, through the same import pipeline as an uploaded ZIP. |
| Panel surface | Optionally a row in the global sidebar panel list, opening the same page in the main column. Off by default. |
| Composer picker | A control in the message box that inserts `/skill-name` for a skill you pick, so invocation is explicit instead of a model guess. On by default. |

## One page, several seats

The same `SkillManagerSection` renders in two seats:

- the **settings section** (`settings.section`), always registered, and
- the **main-column page** (`main`, keyed by `skill-manager`), also always
  registered, plus an **optional sidebar row** (`sidebar.panellist`) that points
  at it.

The row and the page have deliberately separate lifetimes. `sidebar.panellist`
builds its entries from registration metadata rather than from the component, so
a component that returns `null` still leaves a blank, clickable navigation
button. "Off" therefore has to mean "not registered", and only the disposer can
actually remove a row. The page, by contrast, is registered once and stays:
tying it to the row made the page unreachable whenever the row was off — which
is the default.

Re-registering a live `id` throws, so `syncPanelRegistration` disposes the
previous row **before** registering the next one. A throw there would be
swallowed into "no row at all", which is why the order is not cosmetic.

`panelEnabled` turns the row on. The master switch still wins: turning the
plugin off removes the row and leaves the page showing the "turned off" notice.

## The composer picker

A skill catalog tells the model what exists; it does not make the current turn
use a particular skill. The picker closes that gap: it lists the enabled,
user-invocable skills, and picking one writes `/skill-name` into the draft at
the caret.

Two seats, because neither can do both jobs:

- `conversation.input.left` gives the control its place in the composer tool row
  and the only `inputActions` handle in the plugin — that handle is how text gets
  into the draft (`captureInsertion()` for the caret span, `insertText()` for one
  undoable edit).
- `shell.overlay` draws the list. The docked composer is the containing block for
  fixed-position descendants, so a list rendered inside it would be clipped by
  the composer; the frame-wide layer is outside every column and scroll area.

The two halves talk through a module-level store, because a slot component
cannot render into another slot. The button registers the insert callback; the
overlay only calls it.

A `/name` the catalog knows is claimed by the editor as a command chip, so
pressing Enter runs that skill. The token is left as ordinary text while the
catalog is still loading — the editor rematches it when the entry arrives.

`composerPicker` turns the control off, and it renders `null` rather than an
empty cell. Turning the whole plugin off hides it too.

## The master switch is the whole switch

Every route except `GET /config` and `POST /config` calls `guard()`, which
re-reads the persisted document on each request. That is what makes "off" mean
off in a second window too, without restarting anything:

- reads answer `{ ok: true, enabled: false, ... }` with an empty payload,
- writes answer `403 PLUGIN_DISABLED`,
- the catalog section contributes no text,
- the tools are not registered at all.

`POST /config` deliberately skips the `enabled` check — otherwise turning the
plugin off would be a one-way door.

The switch is served by `POST /config` and re-read from disk on every request, so
the panel never holds a mirror of the Host's state that can drift: the toggle
flips, the next `guard()` reads what was just written.

## Disabling a skill means renaming it

```
SKILL.md          enabled
SKILL.md.disabled disabled
```

The native filesystem provider watches these directories, so the change lands
without a restart of anything. The plugin never rewrites `SKILL.md`, which means
the frontmatter's own `disable-model-invocation` and `user-invocable` flags stay
visible next to the switch. Those are a *different* axis: a skill can be present
and still not model-invocable. The list shows both, so "why isn't the model
using this?" has an answer on the page instead of in a config file.

## Import is two steps on purpose

`POST /skills/import/preview` parses the archive and stages the bytes under a
random UUID in `<plugin-data>/uploads/`. The response carries an
`archiveToken`; the confirm call spends it.

Nothing is written into a skill directory until the confirm call, and the token
is a server-generated UUID, so a client cannot ask the Host to read an arbitrary
path. Staged archives are swept after 30 minutes and deleted on successful
import.

Duplicates are matched by skill name against the current scan. A duplicate
defaults to *skip*; choosing overwrite replaces the existing directory
atomically (staging directory, then rename).

### What the archive reader rejects

- absolute paths, drive letters, leading `/`, `~`
- `..` in any position, empty segments, backslashes
- NUL, control characters, `<>:"|?*`
- symlink entries (`S_IFLNK` in the external attributes)
- encrypted entries, ZIP64, more than 4000 entries
- more than 256 MiB of total uncompressed data, more than 32 MiB in one entry
- a compression ratio above 200:1
- a CRC32 mismatch on extraction

Every rejection names the entry, so a rejected archive produces a report rather
than a stack trace.

## Scope

A skill marked *project* is dropped from the projection for any other working
directory. The file is not moved — moving files between roots is a decision the
user should make deliberately, not a side effect of a dropdown.

`scopeOverrides` in the config maps a skill key to `global` or `project`, plus
`<key>#workspace` for the directory that owns it.

## GitHub

`GET /github/search?q=` runs the repository search, and adds a code search for
`filename:SKILL.md` when a token is configured. Without a token GitHub's
anonymous limits are low; the page says so instead of failing obscurely.

`POST /github/install` with `preview: true` downloads the archive through
`codeload.github.com` (which is not rate-limited like the API), plans it, and
returns the same shape as a ZIP preview. The confirm call installs from a fresh
download and carries the per-row choices from the preview: a duplicate starts
as *skip*, and only a row the user switched to *overwrite* replaces anything.
The result reports the installed and skipped counts, and the page reloads the
inventory so the new skills appear without pressing Refresh.

A network failure, a rate limit, or a repository with no `SKILL.md` yields a
structured error and leaves every local skill exactly as it was.

## Degradation

`ctx.skills` is optional. When it is absent, the page still scans, toggles and
imports; only the "present in the native registry" cross-check disappears. The
tools still work — they just stop claiming anything about the registry.

The same is true of `ctx.systemPrompt`: without it, catalog injection is simply
not attempted.

## Configuration

Stored at `~/.dsh/plugins/skill-manager/config.json`, written through a
directory lock (`mkdir` as the mutex, with staleness detection) so two DSH
windows cannot interleave a read-modify-write. Writes are temporary-file +
rename, so a crash leaves the previous document intact.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. |
| `injectCatalog` | `false` | Add a catalog section to the system prompt. Off by default because the native `skill` tool already injects one. |
| `injectMode` | `auto` | `auto` also skips injection when the native skill tool is visible. |
| `extraSkillDirs` | `[]` | Additional roots, scanned after the built-in ones. |
| `scopeOverrides` | `{}` | Per-skill scope. |
| `githubToken` | `""` | Raises the GitHub rate limit. |
| `installDir` | `~/.dsh/skills` | Where imports land. |
| `statsEnabled` | `true` | Collect usage counters. |
| `keepImportSource` | `false` | Keep the staged archive after import. |
| `panelEnabled` | `false` | Show a row in the global sidebar panel list that opens the page in the main column. |
| `composerPicker` | `true` | Show the skill picker in the message box. Picking one inserts `/skill-name`. |

## Agent tools

`skill_list`, `skill_enable`, `skill_disable`, `skill_bulk_toggle`,
`skill_check`, `skill_import_zip`, `skill_search_github`, `skill_install_github`.

All of them are registered with `when: () => config.enabled`, so turning the
plugin off unregisters them. Writes append to `audit.log` next to the config.

## Not in scope

No prompt rewriting, no automatic description improvement, no skill content
diagnosis, no cloud account. The plugin never edits what a skill *says*.
