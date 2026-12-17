# React Harness

The supported source launch is `npm start`, which serves the app on a local address for use in your browser. See the [setup guide](docs/setup.md).

A local Codex-inspired glassmorphic chat workspace for models served through STARK's OpenAI-compatible Chat Completions API. A single full-capability primary **agent** handles conversation, repository exploration, planning (`set_plan`), direct file editing, and command/test execution, and can spawn isolated **subagents** (`explore`, `worker`, `reviewer`) on demand via `spawn_subagent` when a task benefits from bounded context or independent review. React/TypeScript, a local Node.js 24 backend, `node:sqlite`, and a local Monaco editor preserve conversations, uncommitted changes, and editing state.

## Native & text-compatible models

The runtime supports native OpenAI-compatible `tool_calls` (streaming and non-streaming) as well as bounded JSON action fallback for text-only models. Invalid text action replies can receive up to two format corrections per turn within the configured account budget. Every action passes deterministic schema validation, path confinement, version/lease checks, and workspace approval rules before execution.

Configure `AGENT_MODEL` (and optional `SUBAGENT_MODEL`, which defaults to `AGENT_MODEL` when blank) in the checkout `.env` or the glassmorphic **Settings** menu, or switch models inline per thread from the composer bar.

## Run locally

Use Node.js 24 or newer. For a fresh checkout:

```sh
npm ci
npm start
```

After setup, run `npm start` and open the local address printed in the terminal. Startup builds missing or stale web assets. Optional Bash and PowerShell wrappers follow the same flow.

Put your provider address/key and model IDs in the checkout’s private `.env` or use **Settings**. Existing settings and legacy `ARCHITECT_MODEL` / `CODER_MODEL` entries migrate cleanly. No work credentials are needed to validate independent source/runtime behavior. Work-only STARK acceptance remains deferred.

## Work with projects and threads

Use the left glassmorphic sidebar to start a **New thread**, manage sequential **Automations** (task queue) or reusable **Skills**, or create/import project folders. Hovering threads and project folders reveals quick actions while keeping timestamps and status clean. Removing a project requires confirmation and a fresh review of its canonical path.

Chats, goals, plans, approvals, personal skills and execution receipts persist under the checkout's private `.harness/` directory. See the [setup guide](docs/setup.md) for upgrading from the former storage location.

Switch between **Code** (`execute`) and **Plan** (`plan`) directly in the floating composer pill or send `/plan ...` to explore and plan without workspace mutations. Send `/btw ...` or another message during a run to steer it at the next safe boundary. Pause, resume, and interrupt are available in the chat header and composer. Cancelling does not undo changes already applied. After a backend restart, resume explicitly; an uncertain command is reported instead of blindly replayed.

Put project conventions in a root `AGENTS.md` (see [example](docs/examples/AGENTS.md.example)). Both the primary agent and spawned subagents receive fresh guidance automatically, separately from conversation summaries. Explicit user requests take precedence; runtime permissions, approval rules, and the response protocol still apply. Scoped project guidance follows the current revision-aware discovery rules; see the [API contract](docs/api-contract.md).

Use a regular UTF-8 text file of at most 32,000 bytes. Missing or empty files are supported; invalid, oversized, symbolic-linked, or hard-linked files stop the run until repaired or removed. Changes are checked around requests and before execution, including after approval waits and on resume, without relying on file-watcher notifications. Changed guidance discards prepared proposals for reconsideration and invalidates their approvals. It does not undo completed work or stop an already running command. See the [API contract](docs/api-contract.md) for current guidance recovery and freshness limits.

## Approvals and editing

Choose an approval level inline from the composer status bar or open **Settings → Approvals & Safety** to configure the current thread or future-thread defaults. Pause active work and resolve pending proposals before changing the current chat's mode; changing a default does not alter existing chats or approve a proposal.

| Mode | Behavior |
| --- | --- |
| Full workspace autonomy | File and command proposals execute without per-action approval |
| Balanced | Routine file edits proceed; all arbitrary shell, Python, and test commands require approval |
| AI command review | The configured subagent model checks command scope. Unclear decisions and file edits go to you for approval. |
| Review every change | Reads proceed; writes and commands require approval |

File approvals show the exact current-to-proposed diff and reference the file version. Stale proposals are rejected. Unsaved editor buffers have renewable ownership leases; changes in another editor or chat trigger refresh/conflict handling. Abandoned leases expire after 45 seconds.

Commands start inside the selected workspace and validate direct path arguments. AI command review receives the workspace root and working directory. Optional Linux system installs have their own approval policy. See the [command and approval guide](docs/setup.md#commands-and-approvals).

Each command starts independently. Set its working directory to a workspace-relative subfolder when needed.

Open the docked right workspace drawer (**Uncommitted changes**, **Files**, or **Terminal**) from the top-right header to review current Git diffs alongside line-addition/deletion stats, edit files in Monaco, or inspect command output. Select a recorded write in **Uncommitted changes → Agent history** to see its original diff and an explicit undo preview, then choose **Undo this write**. Pause active chats in that project first. Undo requires the file to still match the recorded result and have no dirty editor lease; it preserves Git staging and unrelated files. It restores one file's previous content or removes that one newly created file. Shell effects, old actions without snapshots, and uncertain operations have no automatic undo. See [changes and undo contracts](docs/api-contract.md) for limits and recovery.

## Models, context, and test evidence

**Settings → Models & API → Test connection** checks the provider catalog and configured `agent` (and distinct `subagent`, if set) models using small, bounded probes. Results distinguish successful, failed, and skipped checks. It uses your configured transport and account budgets without executing workspace actions or exposing raw replies. A passing check establishes basic connectivity and protocol compatibility, not task completion quality.

**Debug mode** in **Settings → Advanced** is off by default. Normal chat renders clean Markdown prose alongside compact expandable inline `Run` / `Subagent` trace rows, actionable errors, approvals, and test reports. Enable Debug to expand internal subagent transcripts and full tool traces.

Default models are configurable in `.env`:

| Role | Variable | Default model |
| --- | --- | --- |
| Primary agent | `AGENT_MODEL` | `gemini-3.5-pro` |
| Subagent (optional) | `SUBAGENT_MODEL` | *(defaults to `AGENT_MODEL`)* |

These are provisional model candidates, not live-verified IDs. Provider capabilities and limits remain unknown until checked. Connection tests use bounded requests and report supported response formats. Application token/rate budgets are conservative local settings, not claims about provider limits.

To customize role guidance without editing code, create local UTF-8 text files and set `AGENT_PROMPT_FILE` or `SUBAGENT_PROMPT_FILE` in `.env` (legacy `ARCHITECT_PROMPT_FILE` / `CODER_PROMPT_FILE` fallbacks remain supported). Relative file values resolve from the checkout; explicit process environment paths retain launch-directory semantics. Each file must be nonempty and at most 32,000 bytes. Restart after edits. Guidance is appended to the role instructions; schema validation, approvals and file checks still apply. Prompt contents and filenames are excluded from frontend settings.

Subagent frames run sequentially in isolated contexts on top of the root agent stack (`explore` and `reviewer` are strictly read-only; `worker` can edit within its assigned `paths` and run commands in `Code` mode).

Only complete validated tool calls or JSON action objects can execute; ordinary prose never executes. Model-written continuation summaries preserve original transcripts and reattach authoritative state separately. Conservative token estimates and a persistent account ledger coordinate requests across roles and chats; the scheduler reserves headroom for root agent/control turns and counts compaction calls. Configure context, output, minute, and daily limits in `.env`. These budgets cover this backend database, not other clients using the same API account.

Structured tests use fresh JUnit XML. For example, ask the agent to run:

```bash
python3 -m pytest --junitxml=.react-harness-test-results.xml
```

The `run_tests` action reads that project-relative report path and supplies individual pass/fail/skip/error results and tracebacks. A zero exit code alone is not treated as a passing structured test report.

## Validation and project status

```bash
npm run typecheck
npm test
npm run build
```

GitHub CI runs regression tests on Windows and web startup checks on Linux and Windows. Local tests use synthetic providers and temporary projects; they do not establish live STARK compatibility. Live-provider acceptance requires your credentials. Live-provider validation and installer status are tracked separately in [STATUS](docs/STATUS.md).

See [architecture](docs/architecture.md), [milestones](docs/milestones.md), and [API contract](docs/api-contract.md). Do not commit `.env`, `.harness`, generated builds, or user project contents.
