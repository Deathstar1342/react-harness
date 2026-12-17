# Unified Single-Agent Runtime & Codex Glassmorphic UI Blueprint

## 1. Architectural Goal

Refactor the application across two tightly aligned axes:

1. **Backend — Single Primary Agent + On-Demand Subagents:** Replace the rigid three-role pipeline (`architect` -> `coder` -> `critic`) and citation-heavy admission bureaucracy with one full-capability primary chat `agent` that can directly inspect, plan, edit files, and run commands, while spawning isolated `subagent` frames (`explore`, `worker`, `reviewer`) on demand via a tool.
2. **Frontend — OpenAI Codex Desktop Aesthetic & Glassmorphic UX:** Redesign the React interface into the three-pane Codex layout featuring project-grouped sidebar threads, borderless Markdown agent prose with right-aligned user bubbles and inline run/subagent blocks, a floating glassmorphic composer with inline model/mode pickers, frosted popover menus, and a docked right-hand `Uncommitted changes` / `Files` / `Terminal` split pane.

---

## 2. Target Architecture

```mermaid
flowchart LR
  User[User in Codex UI] --> Composer[Floating Glass Composer]
  Composer --> Runtime[Durable Runtime Loop]
  Runtime --> Primary[Primary Agent Frame]
  Primary -->|Direct Workspace Tools| Tools[Confined Files, Edits, Shell, Processes, Git, Skills]
  Primary -->|Optional spawn_subagent| Subagent[Isolated Subagent Frame]
  Subagent -->|explore or reviewer: read-only| Tools
  Subagent -->|worker: scoped read/write/exec| Tools
  Subagent -->|Summary + Receipts| Primary
  Tools --> Safety[SHA-256 Hashes, Leases, Approvals, Checkpoints, Undo]
```

### What Stays vs. What Goes

| Keep (Deterministic Safety & Power Features) | Remove / Replace (Role Bureaucracy) |
| --- | --- |
| Confined workspace tools, SHA-256 `baseHash`, dirty editor leases | Forced `architect` / `coder` / `critic` split |
| `ChatMode` (`plan` read-only mode vs `execute` mode) | `delegate`, `review`, `review_result`, `request_goal_completion`, `inspect_new_plan_path` |
| `ApprovalMode` (`autonomous`, `balanced`, `review`, `ai`) + AI command/install safety checks | `server/plan-admission.ts`, `server/plan-evidence.ts` citation gates |
| Changes & per-write Undo, Checkpoints, Recovery, Process Jobs | `server/coder-context.ts`, `server/review-context.ts`, `server/review-evidence.ts`, `server/assignment-evidence.ts` |
| `AGENTS.md` project guidance, Skills, Task Queue, Context Compaction | Three-model mandatory config (`ARCHITECT_MODEL`, `CODER_MODEL`, `CRITIC_MODEL`) |

---

## 3. Phase-by-Phase Execution Plan

### Phase 1: Shared Types, Single-Model Configuration & Store Compatibility
- **Unified Agent Roles (`shared/types.ts`):**
  - Replace `AgentRole = 'architect' | 'coder' | 'critic'` with `AgentRole = 'agent' | 'subagent'`.
  - Simplify model configuration to `{ agent: string; subagent?: string }` (where `subagent` defaults to `agent` when omitted) while supporting per-chat model selection (`chat.model` / `chat.models`).
  - Normalize legacy stored messages (`architect` -> `agent`, `coder` / `critic` -> `subagent`) and legacy `RoleModels` on read in `server/store.ts` so existing `.harness/state.sqlite` databases open without data loss.
- **Environment & Provider Settings (`server/config.ts`, `server/provider-settings.ts`, `server/bootstrap.ts`, `server/diagnostics.ts`):**
  - Primary env key `AGENT_MODEL` (falling back to `ARCHITECT_MODEL` for existing `.env` files) and optional `SUBAGENT_MODEL` (falling back to `CODER_MODEL` or `AGENT_MODEL`), plus `AGENT_INPUT_TOKEN_LIMIT` / `SUBAGENT_INPUT_TOKEN_LIMIT` and `AGENT_PROMPT_FILE` / `SUBAGENT_PROMPT_FILE`.
  - Update `ConnectionDiagnostics` to probe the configured primary `agent` model (and `subagent` model only if distinct).
  - Route standalone safety helpers (`server/command-review.ts` and `server/install-review.ts`) to `subagent || agent` under the `'control'` scheduler role.

### Phase 2: Tool Registry, Prompts & Lightweight Planning
- **Unified Tool Permissions (`server/tool-registry.ts`):**
  - Grant `'agent'` full access to read, write, execute, process, git, `maintain_instructions`, skills, `set_plan`, `read_plan`, `ask_user`, `recommend_packages`, and `spawn_subagent` (filtered automatically to read-only + planning tools when `ChatMode === 'plan'`).
  - Add `spawn_subagent`:
    - Parameters: `{ task: string, mode?: 'explore' | 'worker' | 'reviewer', paths?: string[] }`
    - In `plan` chat mode, only `mode: 'explore' | 'reviewer'` is permitted.
    - In `execute` chat mode, `'worker'` subagents get workspace read/write/command/process tools (with optional `paths` confinement) and cannot recursively call `spawn_subagent`.
  - Add `complete_subtask` (`{ summary: string }`)—and also accept `action: null` with a final `message`—for subagents to return their findings to the parent frame.
  - Simplify `set_plan` to accept clean `{ phases }` (and optional step statuses) without `planEvidenceCallId` or `admission` ceremony.
- **Streamlined Prompts & Text-JSON Protocol (`server/prompts/`, `server/prompts.ts`, `server/text-replies.ts`):**
  - Replace `architect.ts`, `coder.ts`, and `critic.ts` with `server/prompts/agent.ts` and `server/prompts/subagent.ts`.
  - Update `policy.ts`, `common.ts`, and `text-replies.ts` so the primary agent acts directly on workspace tasks, uses `set_plan` only when multi-step tracking is helpful (or in `plan` mode), spawns subagents only when context isolation or focused exploration/delegation adds value, and replies naturally with `action: null` once work is verified or for conversational questions.

### Phase 3: Runtime, Context Compaction & API Endpoints
- **Single-Agent + Subagent Frame Execution (`server/runtime.ts`, `server/prompts/orchestration.ts`):**
  - Root frame starts as `'agent'` with direct workspace execution and conversational completion.
  - Calling `spawn_subagent` pushes a `'subagent'` `Frame` (`subagentMode: 'explore' | 'worker' | 'reviewer'`, optional `scope: paths`, parent tool `callId`) onto `state.frames` and records a `subagent` run event.
  - When the subagent completes, pop its frame and deliver a structured `ToolResult` (summary + touched files/commands) back to the parent `'agent'` frame's `spawn_subagent` call so the primary agent continues seamlessly.
  - Delete obsolete role-handoff modules: `server/plan-admission.ts`, `server/plan-evidence.ts`, `server/coder-context.ts`, `server/review-context.ts`, `server/review-evidence.ts`, and `server/assignment-evidence.ts`.
  - Simplify `server/goals.ts`, `server/task-continuation.ts`, `server/recovery.ts`, `server/inspector-records.ts`, and `server/scheduler.ts` to operate on `'agent' | 'subagent'`.
- **UI-Supporting Backend Enhancements (`server/app.ts`, `server/changes.ts`):**
  - Extend `PATCH /api/chats/:id` to support updating per-chat `model` and `mode` (`'plan' | 'execute'`) when the chat is not actively executing.
  - Include the current Git branch name (`branch?: string`) in `ProjectChanges` (`GET /api/projects/:id/changes`) for the Codex footer bar.

### Phase 4: OpenAI Codex Layout & Glassmorphic Design System
- **Glassmorphic Token & Motion System (`client/styles.css`):**
  - Deep neutral dark palette (`#0d0d0f` canvas, `#09090b` sidebar, `#141418` cards, `rgba(255,255,255,0.08)` borders).
  - Reusable `.glass-surface` / `.glass-popover` / `.glass-composer` primitives (`backdrop-filter: blur(24px) saturate(165%)`, translucent layered backgrounds, subtle top highlight border, smooth `cubic-bezier(0.16, 1, 0.3, 1)` transitions and keyframe entrance animations).
- **Left Navigation Rail (`client/App.tsx`):**
  - Top shortcuts: **New thread**, **Automations** (`QueuePanel`), **Skills** (`SkillsPanel`).
  - **Folder-grouped Threads:** Collapsible project folders showing nested chat threads with relative timestamps (`2m`, `22h`, `3d`), active status dots, hover overflow actions, and quick `+` new-project / new-thread triggers.
  - Pinned bottom **Settings** button.
- **Center Stream, Rich Markdown & Floating Glass Composer (`client/App.tsx`, `client/Markdown.tsx`, `client/conversation.ts`):**
  - Slim top bar with thread title, project breadcrumb, overflow menu (Recovery, Usage/Inspector, Checkpoints), and right-side workspace toggles (`Plan`, `Open` / `Files`, `Changes`, `Terminal`).
  - Right-aligned user message pills; clean borderless Markdown rendering for agent responses (headings, lists, inline code pills, syntax blocks, clickable project file links); compact collapsible inline `Run` / tool / `Subagent` activity groups.
  - Floating glassmorphic composer with `+` attachment/skill popover, inline **Model** dropdown, **Plan / Execute** & **Approval** glassmorphic dropdowns, circular send/interrupt button, and bottom status row (`Local` workspace indicator + live Git `branch`).
- **Docked Right Split Pane (`client/ChangesPanel.tsx`, `client/FilePanel.tsx`, `client/TerminalPanel.tsx`):**
  - Convert `ChangesPanel` into a docked right-hand split pane matching the Codex `Uncommitted changes` panel (`Unstaged`, `Staged`, and `Recorded writes` views, inline diff viewer, clean empty state, and one-click Undo), sharing the resizable right dock with `FilePanel` (Monaco) and `TerminalPanel`.

### Phase 5: Tests, Verification & Documentation
- Update unit and integration suites in `tests/` to reflect the unified `'agent' | 'subagent'` runtime, simplified `set_plan`, `spawn_subagent` lifecycle, updated provider settings, and new UI components.
- Update `README.md` and `docs/architecture.md`.
- Run `npm run typecheck`, `npm test`, and `npm run build` to verify zero regressions.
