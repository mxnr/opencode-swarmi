<h1 align="center">🤖 opencode-swarmi</h1>

<p align="center">A tiny reviewer fleet for <a href="https://opencode.ai">OpenCode</a> — ten specialist reviewer robots, a core gate and a full gate, and live status in the TUI and Desktop app.</p>

<p align="center">
  <a href="https://github.com/mxnr/opencode-swarmi/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/mxnr/opencode-swarmi?style=flat-square" /></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square" /></a>
  <img alt="OpenCode 2.7+" src="https://img.shields.io/badge/OpenCode-2.7%2B-8b5cf6.svg?style=flat-square" />
  <img alt="Desktop GUI part" src="https://img.shields.io/badge/Desktop-GUI%20part-orange.svg?style=flat-square" />
</p>

<p align="center">
  <img src="docs/desktop-panel.png" alt="Swarmi in the OpenCode Desktop side panel: the full gate PASSED with 10/10 approvals" width="820" />
</p>

---

## What is Swarmi?

Swarmi puts a small swarm of independent reviewers between your agent and `git commit`.

- **`/swarmi <task>`** — an orchestrator does the task, then puts every change through the reviewer fleet before calling it done.
- **`swarmi_review` tool** — any agent can call it directly for the current uncommitted diff (staged + unstaged vs `HEAD`, plus untracked files).
- **10 reviewers, 2 gates** — a fast **core** gate (4 reviewers) first, then a **full** gate (all 10 enabled reviewers).
- **Fresh, read-only sessions** — every reviewer runs in its own fresh context with the built-in `explore` agent, cannot edit, execute or run shell commands, and only sees its own lens. The engine collects `git status`, `git diff HEAD` and the untracked file list itself and embeds the change set in the prompt.
- **Live robots everywhere** — a spinner/verdict strip in the TUI footer, a section in the TUI session sidebar, a **Swarmi** tab in the Desktop side panel, and a **Settings → Swarmi** page for models and toggles.

<p align="center">
  <img src="docs/desktop-panel-running.png" alt="Swarmi side panel while the core gate is running" width="820" />
</p>

## Install

```bash
opencode plugin add github:mxnr/opencode-swarmi
```

OpenCode installs the package and adds it to your global configuration. The server part, the TUI part and the Desktop GUI part all load from that one entry. Restart OpenCode if it does not pick the plugin up immediately.

Requires **OpenCode 2.7+**. There is no build step: the package ships plain TypeScript, which OpenCode loads directly.

<details>
<summary>Install manually with <code>opencode.json</code></summary>

Add Swarmi to `~/.config/opencode/opencode.json` (or a project's `opencode.json`), keeping your existing plugins:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:mxnr/opencode-swarmi",
      "options": {
        "defaultModel": "opencode-go/deepseek-v4.1-flash"
      }
    }
  ]
}
```

`options` is optional and takes the same keys as the [configuration](#configuration).

</details>

### Pick a model

Reviewers need a model. If none is configured, a reviewer inherits the model of the session that called `swarmi_review` (so the `/swarmi` flow works without any setup). For direct runs there are three ways to set one:

- Desktop: **Settings → Swarmi**
- TUI: `/swarmi-config correctness opencode-go/kimi-k3.2-flash`, or `/swarmi-config` for a picker
- Config: `"defaultModel": "provider/model"` or per-reviewer `"model"` in plugin options

## Usage

### The `/swarmi` workflow

Type in any session:

```
/swarmi Fix the addition bug in math.js
```

The command rewrites your prompt into an orchestrator workflow and sends it to the current agent:

1. The agent does the work itself, keeps the diff focused and runs the project's tests for the touched code.
2. **Core gate** — calls `swarmi_review` with `{"mode":"core"}` (correctness, security, tests, errors). Fixes every BLOCKER/MAJOR finding and re-runs core until it passes.
3. **Full gate** — calls `swarmi_review` with `{"mode":"full"}` once (all enabled reviewers) and fixes BLOCKER/MAJOR findings.
4. **Retries** — re-runs only failed reviewers with `{"mode":"only","only":["rv-correctness", …]}`, never reviewers that already approved.
5. When the gates pass, the agent commits the change and replies with the verdicts and commit hash. The orchestrator stops after at most 3 core rounds and at most 3 full/only rounds, and reports the open findings instead of looping.

### The `swarmi_review` tool

```json
{ "mode": "core" }
{ "mode": "full" }
{ "mode": "only", "only": ["rv-tests", "rv-perf"], "focus": "check the new cache path" }
```

| Mode | Runs |
| --- | --- |
| `core` | The reviewers listed in `core` (default: correctness, security, tests, errors) |
| `full` | All enabled reviewers, in parallel batches of `parallel` (default 4) |
| `only` | The reviewer ids you pass (`rv-correctness`, or short names like `correctness`, `tests`, `async`) |

`only` accepts reviewer ids from the summary's `FAILED:` line as-is, e.g. `rv-correctness(BLOCK)`.

### Reviewers

| Id | Name | Core | Lens |
| --- | --- | :-: | --- |
| `rv-correctness` | correctness | ✅ | Logic errors, wrong conditions, boundaries, regressions |
| `rv-security` | security | ✅ | Injection, auth gaps, secret leaks, SSRF, trust boundaries |
| `rv-tests` | tests | ✅ | Missing or vacuous tests, broken assertions |
| `rv-errors` | errors | ✅ | Error handling, cleanup, resource safety |
| `rv-adversary` | adversary | — | Adversarial red team: hostile input, bypasses, races |
| `rv-concurrency` | concurrency | — | Async, concurrency and lifecycle |
| `rv-api-compat` | api-compat | — | Contracts and backward compatibility |
| `rv-perf` | perf | — | Performance |
| `rv-simplicity` | simplicity | — | Simplicity and maintainability |
| `rv-integration` | integration | — | Cross-cutting integration and drift |

Each reviewer gets the same read-only permissions: no edit, no execute, no subagents, no web, and no shell at all — the engine runs hardened, read-only git commands itself (pinned to the worktree root, with rename/copy detection and no textconv or external diff) and embeds the change set in the reviewer prompt. Credential-like files (`*.env`, `*.env.*`, `*.pem`, `*.key`, `id_rsa*`, `*.npmrc`, `*.netrc`, `credentials.json`, `.ssh`, `.aws`, `.git/config`, …) and every symlink in the worktree (tracked, untracked or ignored) are kept out of the diff, status and untracked list and are denied for reading; `.env.example` stays visible. Reviews fail closed if symlink enumeration is incomplete or the worktree has more than 2,000 symlinks. Reviewer prompts treat the diff, file contents and the optional `focus` hint as untrusted data. Secret filtering is best-effort: it cannot detect a secret copied to an unrelated non-credential file outside git's rename/copy detection. Reviewer sessions are removed after their verdict, and are interrupted and cleaned up on timeout. A review that is still `running` after a crash or restart is reconciled to `failed` on load instead of spinning forever.

### What a run returns

```
SWARMI REVIEW · mode=only · FAIL
approve=0/1 block=1 missing=0 · run=r-mya0y8wi-ac2t5s · 9.1s
FAILED: rv-correctness(BLOCK)

## correctness — BLOCK (9.1s)
VERDICT: BLOCK
FINDINGS:
- [BLOCKER] math.js:2 — `add` now computes `a - b` instead of `a + b` …
```

A run **passes** when no reviewer blocks **and** the approvals reach the threshold: `approve >= max(1, floor(total × minApproveRatio))` with `minApproveRatio` defaulting to `0.8` (8 of 10 for the full fleet, 3 of 4 for core). A reviewer that errors or times out counts as `missing` and is listed in the summary.

<p align="center">
  <img src="docs/desktop-panel-failed.png" alt="Swarmi side panel after a failed core gate: four BLOCK verdicts" width="820" />
</p>

## TUI

The TUI part adds:

- **Footer strip** — one robot per reviewer with a semantic-colored status glyph, updated live while a run is in progress:

  ```
  swarm 🤖✔🤖⠋🤖⠋🤖○
  ```

  `✔` approve (success), `✖` block (error), `⚠` missing (warning), braille spinner `⠋` working (info), `○` queued (faint).
- **Sidebar section** — `SWARMI · mode · status`, approval counts, and a row per reviewer with its robot, glyph, short name and duration.
- **`/swarmi-config`** — interactive picker (reviewer → model / on / off), or inline: `/swarmi-config security off`, `/swarmi-config tests opencode-go/kimi-k3.2-flash`.
- **`/swarmi-strip on|off`** — hides or shows the footer strip and sidebar section (saved in TUI storage as `swarmi.ui.enabled`).

Colours use semantic theme tokens (`text.feedback.success/error/warning/info`, `text.faint`, `text.base`) so the strip follows the active theme. Emoji keep their own colours in the terminal; the status glyph next to each robot carries the semantic colour.

<p align="center">
  <img src="docs/tui-session.png" alt="OpenCode TUI session with the Swarmi sidebar section and the robot footer strip" width="860" />
</p>

<p align="center">
  <img src="docs/tui-footer.png" alt="Swarmi footer strip: one robot per reviewer with coloured status glyphs" width="560" />
  <img src="docs/tui-sidebar.png" alt="Swarmi sidebar section: status, approve/block counts and one row per reviewer" width="250" />
</p>

## Desktop

The experimental GUI part (`gui/plugin.toml`, contract `1.22`) adds:

- **Swarmi side panel tab** — open the side panel (`+` → **Swarmi** in the tab strip next to Context / Review) to see the latest run live: status badge (`RUNNING` / `PASSED` / `FAILED`), mode, approve / block / missing counts, the `FAILED:` line, and a row per reviewer with robot, spinner or verdict glyph, name and duration. It reads the same server RPC state as the TUI, so it works in any session.
- **Settings → Swarmi** — pick a model per reviewer (`— inherit / default —` uses `defaultModel`, then the calling session's model), toggle each reviewer `on`/`off`, and mark which reviewers belong to the `core` gate. Changes are saved to the server config immediately.

<p align="center">
  <img src="docs/desktop-settings.png" alt="Swarmi settings page in the OpenCode Desktop app" width="820" />
</p>

## Configuration

Swarmi works with zero configuration. Everything can be set through plugin `options` (in `opencode.json`), the Desktop **Settings → Swarmi** page, the TUI `/swarmi-config` commands, or the `swarmi.setConfig` RPC method. Saved settings live in OpenCode plugin storage under `swarmi.config`, so UI changes overlay your plugin options.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:mxnr/opencode-swarmi",
      "options": {
        "defaultModel": "opencode-go/deepseek-v4.1-flash",
        "parallel": 4,
        "core": ["rv-correctness", "rv-security", "rv-tests", "rv-errors"],
        "reviewers": {
          "rv-security": { "model": "github-copilot/claude-opus-5.6#high" },
          "rv-perf": { "enabled": false }
        }
      }
    }
  ]
}
```

| Key | Default | Description |
| --- | --- | --- |
| `defaultModel` | `null` | Model for reviewers without their own model. Falls back to the calling session's model. |
| `agent` | `"explore"` | Agent for reviewer sessions. `explore` is read-only; extra read-only permissions are always applied. |
| `parallel` | `4` | How many reviewer sessions run at once (1–10). |
| `timeoutMs` | `300000` | Per-reviewer timeout in ms (1 000–1 800 000). Timed-out reviewers count as `missing`. |
| `minApproveRatio` | `0.8` | Minimum share of approvals (0–1) needed to pass when some reviewers are missing or fewer than all run. |
| `core` | correctness, security, tests, errors | Reviewer ids started by `mode: "core"`. Must not be empty. |
| `reviewers.<id>.enabled` | `true` | Switch a reviewer off to exclude it from `full`, `core` and the UI. |
| `reviewers.<id>.model` | `null` | Per-reviewer model override. |

**Model format** — `"provider/model"`, `"provider/model#variant"`, an object `{ "providerID": "...", "id": "...", "variant": "..." }`, or `null`. Models are chosen per reviewer, so cheap fast models can run the core gate while a stronger model handles security or integration.

## RPC API

The server part exposes a `swarmi` RPC contract that the TUI, the Desktop GUI and scripts can call. Payloads are JSON strings so the contract stays tiny.

| Method | Input | Output |
| --- | --- | --- |
| `getState` | `{}` | `{ state }` — latest `RunState` JSON or `"null"` |
| `getConfig` | `{}` | `{ config }` — merged `SwarmiConfig` JSON |
| `setConfig` | `{ config }` — partial config JSON | `{ config }` — merged config JSON |
| `review` | `{ mode, only?, focus?, sessionID?, directory? }` | `{ summary, state }` |
| event `changed` | — | `{ version }` — fired whenever run state changes |

```bash
# latest run
opencode api POST /api/rpc/swarmi/getState --data '{"input":{}}'

# run the core gate on a directory
opencode api POST /api/rpc/swarmi/review \
  --data '{"input":{"mode":"core","directory":"/path/to/repo"}}'

# give one reviewer its own model
opencode api POST /api/rpc/swarmi/setConfig \
  --data '{"input":{"config":"{\"reviewers\":{\"rv-security\":{\"model\":\"opencode-go/kimi-k3.2-flash\"}}}"}}'
```

## Development

```bash
git clone https://github.com/mxnr/opencode-swarmi
ln -s "$PWD/opencode-swarmi" ~/.config/opencode/plugins/swarmi
```

OpenCode watches `~/.config/opencode/plugins/` and reloads the plugin on change. Nothing needs to be built; edit files in `src/` or `gui/` and check the log (`~/.local/share/opencode/log/opencode.log`) if a part does not load.

Run the test suite (Node 22.7+, no dependencies to install):

```bash
npm test
```

```
src/
  index.ts      server plugin: RPC, /swarmi command, swarmi_review tool
  engine.ts     SwarmiEngine: batching, reviewer sessions, verdict parsing, state
  changes.ts    collects git status, diff and untracked files for reviewer prompts
  reviewers.ts  reviewer definitions, prompts, verdict parser
  config.ts     config defaults, validation, storage
  state.ts      RunState types
  rpc.ts        shared RPC contract
  workflow.ts   orchestrator prompt for /swarmi
  tui.tsx       TUI plugin: footer strip, sidebar section, commands
gui/
  plugin.toml   Desktop GUI plugin manifest (contract 1.22)
  init.ts       side panel + settings page
  icons/        panel icon
tests/          node:test suites for reviewers, config, changes, workflow and engine
docs/           screenshots
```

`package.json` exports: `.` (server), `./tui`, `./rpc`, and `./gui-experimental` → `gui/plugin.toml`.

## License

[MIT](LICENSE)
