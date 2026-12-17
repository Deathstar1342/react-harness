# Architecture

`npm start` launches the Node.js 24 Fastify backend and serves the built React glassmorphic workspace on a loopback address. Browser access uses Host, Origin and request-content checks. The checkout’s private `.env` supplies provider configuration (`AGENT_MODEL` and optional `SUBAGENT_MODEL`, with backward-compatible migration for legacy keys). SQLite (`node:sqlite`) stores chats, plans, goals, approvals, file changes, skills, checkpoints, request observations and queued tasks under `.harness/`.

The provider adapter communicates via OpenAI-compatible Chat Completions using native `tool_calls` (streaming and non-streaming) with bounded JSON-action fallback for text-only endpoints. Strict JSON parsing rejects duplicate keys, partial data, unsupported tools and invalid arguments before the typed `tool-registry` dispatches them. Every attempt is accounted for in the shared persistent token scheduler.

A single full-capability primary **agent** handles conversation, repository reconnaissance, lightweight planning (`set_plan`), direct file mutations, and shell/Python/test execution. When a task benefits from context isolation, multi-file focus, or a fresh pair of eyes, the primary agent can spawn a bounded **subagent** frame (`explore`, `worker`, or `reviewer`) on demand via `spawn_subagent`. `explore` and `reviewer` subagents are strictly read-only; `worker` subagents execute within explicit path scopes (`paths`) and optional `planStep` / `goal` bindings. Role, mode (`plan` vs `execute`), path-scope, plan-step, and human-provenance checks constrain every tool call. Model prose cannot approve its own work or fabricate completion.

Workspace tools validate canonical project roots and relative file paths. File writes require current `baseHash` versions, honor editor leases and record bounded change evidence for diff preview and single-write undo. Command execution starts from the root or a checked child directory with sanitized environment variables. Literal file commands validate operands before modifying files. External programs run with the backend user’s OS permissions.

Workspace approval supports per-action human review, balanced handling, full workspace autonomy and AI command review. AI command review evaluates the proposed command, workspace root and current working directory using the configured subagent model, rejecting outside-scope access or requesting human review when uncertain. System installs use a separate policy and a narrowly scoped Linux package helper.

Durable command claims precede dispatch. Cancellation targets the owned command. Failed cleanup and lost results preserve uncertainty, and restart does not replay commands. Mutation reservations coordinate commands, editor changes, checkpoint restore and removal.

Recovery and request inspection expose bounded read-only projections of original evidence. Checkpoint restore requires an explicit preview and fresh claim, and interrupted restore remains uncertain. The sequential queue admits one human-authored task at a time after explicit Start, stops at approval or uncertainty, and restores paused after restart.

See the [API contract](api-contract.md) for the active HTTP and internal boundaries, and the [setup guide](setup.md) for running the app.
