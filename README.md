# opencode-advisor

An [OpenCode](https://opencode.ai) plugin that puts one or more **reviewer models ("advisors")** next to your coding agent. After the agent works, an advisor reads what happened, can look around the repo with read-only tools, and sends short, evidence-based notes back to the agent. Advisors never edit files or run commands.

Inspired by the advisor/watchdog subsystem of oh-my-pi. Design and internals: [DESIGN.md](DESIGN.md).

## How it works

1. A run of the primary agent finishes (default) or a turn completes (`reviewMode: "turn"`).
2. The advisor gets only the new part of the transcript (secrets redacted) in a hidden child session, investigates with `read`/`grep`/`glob`, and calls the `advise` tool only for real problems. Silence is the default.
3. Notes have a severity that decides how they are delivered:

| Severity | Meaning | Delivery |
| --- | --- | --- |
| `nit` | cleanup, low risk | recorded for the next run; never wakes the agent |
| `concern` | material risk or wrong direction | wakes the agent after a final answer (`continueSeverity`), otherwise recorded |
| `blocker` | continuing wastes work or breaks output | injected into the running turn |

Repeats and empty notes are dropped, and at most `maxNotesPerUpdate` non-blocker notes are accepted per review.

## Requirements

- OpenCode 2.x (verified on 2.1.4) or OpenCode 1.x (unit-tested against a fake client only).
- Bun is only needed for development (`bun test`, `bun run build`, `bun run e2e`). To use the plugin from a checkout, `npm install` there is enough; OpenCode loads the TypeScript source with its own embedded runtime.
- A model for the advisor (can differ from the agent's model).

## Install

### npm (OpenCode 2.x)

```sh
opencode plugin add @m-mts/opencode-advisor
opencode service restart
```

To update, run `opencode plugin update`.

### Local checkout

Use this for development or OpenCode 1.x. Keeping the checkout next to your OpenCode config (outside `plugins/`, which OpenCode scans) is convenient:

```sh
mkdir -p ~/.config/opencode/plugins-source ~/.config/opencode/plugins
git clone <this repo> ~/.config/opencode/plugins-source/advisor
cd ~/.config/opencode/plugins-source/advisor && npm install --omit=dev
```

`--omit=dev` installs only the runtime dependency (`yaml`) and skips the type packages and test tooling, which is all OpenCode 2.x needs. Drop the flag for OpenCode 1.x or if you plan to run the tests; `npm audit` then reports advisories in those dev packages, none of which are in the plugin's runtime path.

#### OpenCode 2.x

OpenCode only loads plugin files placed directly in a `plugins/` directory, so add a small loader file there that points at the checkout. It is not a build: OpenCode runs on Bun, which imports the `.ts` source directly. Use the global directory (all projects) or a project's `.opencode/plugins/` (that project only):

```sh
cat > ~/.config/opencode/plugins/advisor.js <<EOF
export { default } from "$HOME/.config/opencode/plugins-source/advisor/src/index.ts"
EOF
opencode service restart
```

Notes:

- The path must be absolute (the heredoc expands `$HOME`). The checkout's `node_modules` (for `yaml`) is resolved from there.
- `git pull` in the checkout is enough to update; then restart the service.
- Plugins load only from `plugins/` directories. Declaring a local path in the `plugin`/`plugins` config keys did not load on 2.1.4.
- Plugins are cached by the background service: run `opencode service restart` after changing the plugin or its config files.
- Published-package installation (`opencode plugin add`) is untested.

#### OpenCode 1.x

Add a loader to `~/.config/opencode/plugin/advisor.ts` (global) or `.opencode/plugin/advisor.ts` (project):

```ts
export { default } from "/home/you/.config/opencode/plugins-source/advisor/src/index.ts"
```

Restart OpenCode. This path follows the OpenCode 1.x plugin docs but has not been run against a live 1.x server.

#### macOS, Linux and Windows

Verified on Linux only. The plugin uses `node:path` throughout and reads `~/.config/opencode` (or `$XDG_CONFIG_HOME/opencode`), which is where OpenCode keeps its config on macOS and Linux, so the commands above should work unchanged on macOS (bash or zsh).

On Windows, the shell snippets differ and I have not run them. Find the config directory first with `opencode debug paths` (2.x) and use it for `$cfg`. In PowerShell:

```powershell
$cfg = "$env:USERPROFILE\.config\opencode"   # replace with the config path from `opencode debug paths`
New-Item -ItemType Directory -Force "$cfg\plugins-source", "$cfg\plugins" | Out-Null
git clone <this repo> "$cfg\plugins-source\advisor"
Set-Location "$cfg\plugins-source\advisor"; npm install --omit=dev
$src = "$cfg/plugins-source/advisor/src/index.ts" -replace '\\', '/'
Set-Content "$cfg\plugins\advisor.js" "export { default } from `"file:///$src`""
opencode service restart
```

The loader uses a `file:///C:/...` URL with forward slashes because a raw `C:\...` path is not a valid import specifier. In `WATCHDOG.md` use forward slashes in `@path` imports. The end-to-end script (`bun run e2e`) assumes `/tmp` and a POSIX shell, so it runs on Linux and macOS only.

## Configure

Everything has a default, so the plugin works with no configuration. The advisor then uses OpenCode's default model; set `model` to choose another. Copy-ready examples are in [`config-examples/WATCHDOG.yml`](config-examples/WATCHDOG.yml) (a per-turn guard plus separate plan and build reviewers) and [`config-examples/advisor.json`](config-examples/advisor.json).

### `advisor.json` (options)

Read from, in increasing priority: `~/.config/opencode/advisor.json`, then `<dir>/.opencode/advisor.json` for each directory from the repo root down to the working directory. Options passed by the host (1.x plugin options) override files.

```json
{
  "model": "anthropic/claude-sonnet-4-5",
  "reviewMode": "agent-end",
  "continueSeverity": "concern"
}
```

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Start advised; toggle per session with `/advisor`. |
| `model` | host default | Advisor model as `provider/model`; OpenCode 2 also accepts `provider/model#variant`. |
| `reviewMode` | `"agent-end"` | `agent-end`: one review per finished run. `turn`: review after every step (more cost, earlier steering). |
| `reviewInterval` | `1` | Review every Nth eligible update; skipped updates are included in the next review. |
| `maxNotesPerUpdate` | `4` | Non-blocker notes accepted per review (1-32). Blockers are exempt. |
| `continueSeverity` | `"concern"` | Lowest severity that may wake the agent after a final answer (`nit`, `concern`, `blocker`). |
| `immuneTurns` | `3` | After a delivered interruption, concerns are only recorded for this many turns. Blockers are exempt. |
| `includeReasoning` | `true` | Include the agent's reasoning in what the advisor sees. |
| `scope` | `"main"` | `main`: top-level sessions, `subagent`: spawned subagent sessions, `all`. |
| `syncBacklog` | `"off"` | `off`, `1`, `3`, `5`, `strict`: make the agent wait for the advisor before its next model call. **OpenCode 1.x only**; ignored on 2.x. |
| `maxDeltaChars` | `60000` | Cap on transcript text sent per review (newest kept). |

Invalid values fall back to the default.

### `WATCHDOG.md` (review guidance)

Plain Markdown appended to the advisor's system prompt only (never shown to the main agent). Use it for project-specific risks. `@path` imports are expanded (relative to the file, or `~/`; up to 5 levels).

```markdown
Especially watch for:

- Changes that bypass the job queue in `src/jobs/`.
- Unsanitized tool output rendered in the UI.
```

### `WATCHDOG.yml` (multiple advisors)

Define several named advisors with their own model, cadence and instructions.

```yaml
instructions: |
  Everyone: prefer minimal diffs.
advisors:
  - name: Architecture
    model: anthropic/claude-sonnet-4-5
    reviewMode: turn
    instructions: |
      Watch cross-module coupling and public API growth.
  - name: Final reviewer
    model: openai/gpt-5
    reviewMode: agent-end
    includeReasoning: false
    tools: [read, grep, glob]
```

Per-advisor keys: `name` (required), `enabled`, `model`, `tools`, `reviewMode`, `reviewInterval`, `syncBacklog`, `scope`, `agents`, `includeReasoning`, `maxNotesPerUpdate`, `instructions`. Omitted keys inherit from `advisor.json`. `tools` may only contain read-only tools (`read`, `grep`, `glob`, `list`, `webfetch`); others are dropped with a warning. A same-named advisor in a more specific file replaces the earlier one.

**`agents`** limits an advisor to work done by specific primary agents (names are case-insensitive):

```yaml
advisors:
  - name: Plan reviewer
    agents: [plan]
  - name: Build reviewer
    agents: [build]
```

The agent that produced the newest work in the update decides: if it is not listed, the advisor is skipped before any model call (`/advisor status` counts these as `skipped`). A skipped update is not lost. The advisor's position does not move, so the next review it does run includes that work as context. For example, after you switch from `plan` to `build`, the build reviewer sees the earlier plan turns together with the build work and can check the work against the plan. In the other direction, switching back to `plan` hands the plan reviewer everything the build agent did meanwhile (capped by `maxDeltaChars`, newest kept). Without `agents`, an advisor reviews every agent. Any primary agent works, including custom ones: use the agent's id (its name in your config), exactly as it appears on its messages. There are no wildcards or exclusions, and an unknown name never matches, so a misspelling shows up as `skipped` growing with `reviews` at 0 in `/advisor status`.

Both files are searched in `~/.config/opencode/` and in `<dir>/.opencode/` and `<dir>/` from the repo root down to the working directory. They are read at startup only.

## Commands

| Command | Effect |
| --- | --- |
| `/advisor` | Toggle for this session. |
| `/advisor on` / `off` | Enable (starting from the current transcript) / disable and remove advisor sessions. |
| `/advisor status` | Plugin version, then state, model, review and note counts, tokens and cost per advisor. |
| `/advisor dump` | Write the advisors' transcripts to `.opencode/advisor-dump-<timestamp>.md`. |
| `/advisor version` | Version of the plugin that is loaded. |

On OpenCode 2 the reply is queued in the session inbox and shows in the transcript at the next run.

## Good to know

- **Cost**: every review is extra model calls (the transcript delta plus any tool rounds). Keep `reviewMode: "agent-end"` unless you need steering mid-run.
- **Privacy**: the advisor model receives your transcript and can read files in the project. Known secret formats are redacted from transcripts, but nothing is guaranteed; choose the advisor model accordingly. `.env` files are not readable by advisors on OpenCode 2.
- **Where advice shows up (OpenCode 2.x)**: the interface renders injected notes as a single muted `◈` line, which is the only styling available to plugins. Notes are not truncated (up to 1500 characters) and name the advisor and severity. Each note also asks the agent to acknowledge it, so its reply starts with a normal-weight line saying what it did about the advice.
- **Advisor sessions** appear as child sessions titled `[advisor] <name>`; they are removed on `/advisor off` and when the session is deleted. Advisors are never attached to them, whatever the `scope`: only your agents and their real subagents are reviewed. A child session whose title starts with `[advisor] ` counts as an advisor session.
- **Interrupting** a run (Esc) stops advisors from waking it; their notes are kept for your next message.
- **Compaction** resets what advisors have seen; the next review starts from the compacted context.
- **Failures** retry three times, then the batch is dropped; three dropped batches in a row halt that advisor until `/advisor off` then `on`.

## Troubleshooting

- Nothing happens: confirm the loader file path is absolute and exists, then restart (`opencode service restart` on 2.x). Start a session, let the agent finish a run, and run `/advisor status`.
- Warnings about invalid config or YAML are logged by the plugin (OpenCode's log on 1.x, the service's stderr on 2.x).
- Advisor never reviews: check `scope` (subagent sessions are skipped by default) and `/advisor status`.
- On OpenCode 2 the server log is `~/.local/share/opencode/log/opencode.log`.

## Development

```sh
bun install
bun run typecheck
bun test            # unit tests: core, 1.x adapter (fake client), 2.x adapter (fake context)
bun run e2e         # real OpenCode 2.x + fake LLM; restarts the background `opencode service`
bun run build       # dist/
```

## License

[MIT](LICENSE)
