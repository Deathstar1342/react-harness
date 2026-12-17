import { z } from 'zod';
import { skillName, projectSkillPath, parseSkill } from './skill-files.js';
import { skillIdentity, skillSelectionInput, skillDraftInput } from './skills.js';
import type {
  Action,
  AgentRole,
  ChatMode,
  NativeToolDefinition,
  SubagentMode,
  ToolContext,
  ToolInspection,
  ToolResult,
  ToolService,
} from '../shared/types.js';
import { parseNativeJSON } from './native-json.js';

export const packageRecommendation = z.object({
  packages: z.array(z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9+.-]{1,63}$/),
    version: z.string().regex(/^[0-9][A-Za-z0-9.+:~\-]{0,127}$/).optional(),
  }).strict()).min(1).max(16),
  reason: z.string().trim().min(1).max(2000),
}).strict().refine(value => new Set(value.packages.map(p => p.name)).size === value.packages.length);

// These are transport bounds, not filesystem authorization. WorkspaceTools must
// still validate paths, versions, permissions, leases, and action effects.
export const PROTOCOL_LIMITS = Object.freeze({
  contentCharacters: 1_000_000,
  pathCharacters: 4_096,
  commandCharacters: 64_000,
  timeoutMs: 600_000,
});

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(value => Buffer.byteLength(value) <= max, 'UTF-8 byte limit exceeded')
    .refine(value => value.trim().length > 0, 'Must not be blank');

const path = text(PROTOCOL_LIMITS.pathCharacters).refine(
  value => !value.includes('\0'),
  'Path must not contain NUL',
);

const timeoutMs = z
  .number()
  .int()
  .min(1)
  .max(PROTOCOL_LIMITS.timeoutMs)
  .optional();

const id = text(200);
const baseHash = z.string().regex(/^[a-f0-9]{64}$/);
const edits = z.array(z.strictObject({
  startLine: z.number().int().min(1).max(1_000_001),
  deleteCount: z.number().int().min(0).max(1_000_000),
  text: z.string().max(128_000).refine(value => Buffer.byteLength(value) <= 128_000),
})).min(1).max(100);

const stepSchema = z.strictObject({
  id,
  title: text(2_000),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked']),
});

export const planPhaseSchema = z.strictObject({
  id,
  title: text(2_000),
  steps: z.array(stepSchema).max(100),
});

const phases = z.array(planPhaseSchema).max(50).superRefine(
  (values, context) => {
    const phaseIds = new Set<string>();
    const stepIds = new Set<string>();

    for (const phase of values) {
      if (phaseIds.has(phase.id)) {
        context.addIssue({
          code: 'custom',
          message: 'Duplicate phase ID',
        });
      }

      phaseIds.add(phase.id);

      for (const step of phase.steps) {
        if (stepIds.has(step.id)) {
          context.addIssue({
            code: 'custom',
            message: 'Duplicate step ID',
          });
        }

        stepIds.add(step.id);
      }
    }
  },
);

export const actionSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('discover_skills'), args: z.strictObject({}) }),
  z.strictObject({ name: z.literal('load_skill'), args: skillIdentity }),
  z.strictObject({ name: z.literal('draft_skill'), args: skillDraftInput }),
  z.strictObject({ name: z.literal('invoke_skill'), args: skillSelectionInput }),
  z.strictObject({
    name: z.literal('save_skill'),
    args: z.strictObject({
      name: skillName,
      content: z.string().max(32000),
      baseHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }),
  }),
  z.strictObject({
    name: z.literal('start_process'),
    args: z.strictObject({
      command: text(PROTOCOL_LIMITS.commandCharacters),
      timeoutMs,
      cwd: path.optional(),
    }),
  }),
  z.strictObject({
    name: z.literal('process_status'),
    args: z.strictObject({
      processId: z.string().uuid(),
      waitMs: z.number().int().min(0).max(1000).optional(),
    }),
  }),
  z.strictObject({
    name: z.literal('process_output'),
    args: z.strictObject({
      processId: z.string().uuid(),
      offset: z.number().int().min(0).max(64_000),
      limit: z.number().int().min(4).max(16_000).optional(),
      waitMs: z.number().int().min(0).max(1000).optional(),
    }),
  }),
  z.strictObject({
    name: z.literal('cancel_process'),
    args: z.strictObject({ processId: z.string().uuid() }),
  }),
  z.strictObject({
    name: z.literal('read_file_range'),
    args: z.strictObject({
      path,
      startLine: z.number().int().positive().max(2_000_001),
      count: z.number().int().min(1).max(500),
    }),
  }),
  z.strictObject({
    name: z.literal('search_page'),
    args: z.strictObject({
      path: z.union([path, z.literal('')]).optional(),
      query: text(1000),
      offset: z.number().int().min(0).max(10_000).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      revision: baseHash.optional(),
    }),
  }),
  z.strictObject({ name: z.literal('patch_file'), args: z.strictObject({ path, baseHash: baseHash.nullable(), edits }) }),
  z.strictObject({
    name: z.literal('maintain_instructions'),
    args: z.strictObject({
      path: path.refine(value => value === 'AGENTS.md' || /^(?:[^\\/]+\/)+AGENTS\.md$/.test(value)),
      baseHash: baseHash.nullable(),
      edits,
    }),
  }),
  z.strictObject({ name: z.literal('delete_file'), args: z.strictObject({ path, baseHash }) }),
  z.strictObject({ name: z.literal('rename_file'), args: z.strictObject({ path, destination: path, baseHash }) }),
  z.strictObject({ name: z.literal('submit_completion'), args: z.strictObject({ summary: text(64_000) }) }),
  z.strictObject({ name: z.literal('install_decision'), args: z.strictObject({ decision: z.enum(['approve', 'reject', 'ask']), reason: text(400) }) }),
  z.strictObject({ name: z.literal('recommend_packages'), args: packageRecommendation }),
  z.strictObject({
    name: z.literal('list_files'),
    args: z.strictObject({ path: z.union([path, z.literal('')]).optional() }),
  }),
  z.strictObject({
    name: z.literal('read_file'),
    args: z.strictObject({ path }),
  }),
  z.strictObject({
    name: z.literal('search'),
    args: z.strictObject({
      query: text(1_000),
      path: z.union([path, z.literal('')]).optional(),
    }),
  }),
  z.strictObject({
    name: z.literal('write_file'),
    args: z.strictObject({
      path,
      content: z.string().max(PROTOCOL_LIMITS.contentCharacters).refine(value => Buffer.byteLength(value) <= PROTOCOL_LIMITS.contentCharacters).describe('File content, at most 1000000 UTF-8 bytes.'),
      baseHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    }),
  }),
  z.strictObject({
    name: z.literal('run_shell'),
    args: z.strictObject({
      command: text(PROTOCOL_LIMITS.commandCharacters),
      cwd: path.optional(),
      timeoutMs,
    }),
  }),
  z.strictObject({
    name: z.literal('execute_python'),
    args: z.strictObject({
      code: text(PROTOCOL_LIMITS.commandCharacters),
      cwd: path.optional(),
      timeoutMs,
    }),
  }),
  z.strictObject({
    name: z.literal('git_status'),
    args: z.strictObject({}),
  }),
  z.strictObject({
    name: z.literal('git_diff'),
    args: z.strictObject({ path: z.union([path, z.literal('')]).optional() }),
  }),
  z.strictObject({
    name: z.literal('run_tests'),
    args: z.strictObject({
      command: text(PROTOCOL_LIMITS.commandCharacters),
      reportPath: path.optional(),
      cwd: path.optional(),
      timeoutMs,
    }),
  }),
  z.strictObject({
    name: z.literal('read_plan'),
    args: z.strictObject({
      planId: id,
      planVersion: z.number().int().positive(),
      offset: z.number().int().min(0).max(5050),
    }),
  }),
  z.strictObject({
    name: z.literal('set_plan'),
    args: z.strictObject({ phases }),
  }),
  z.strictObject({
    name: z.literal('spawn_subagent'),
    args: z.strictObject({
      task: text(16_000),
      mode: z.enum(['explore', 'worker', 'reviewer']).optional(),
      paths: z.array(path).max(100).optional(),
      planStep: z.strictObject({
        planId: id,
        planVersion: z.number().int().positive(),
        phaseId: id,
        stepId: id,
      }).optional(),
    }),
  }),
  z.strictObject({
    name: z.literal('ask_user'),
    args: z.strictObject({ question: text(16_000) }),
  }),
]);

export type ValidatedAction = z.infer<typeof actionSchema>;

export type ToolRole = AgentRole | 'install_reviewer';
export interface RegistryDispatch {
  workspace: ToolService;
  context: ToolContext;
  control: (action: Action) => Promise<ToolResult>;
  process?: (action: Action) => Promise<ToolResult>;
}
export interface ToolDefinition {
  name: string;
  description: string;
  arguments: z.ZodType;
  result: z.ZodType<ToolResult>;
  roles: readonly ToolRole[];
  modes: readonly ChatMode[];
  effect: ToolInspection['effect'];
  risk: ToolInspection['risk'];
  kind: 'workspace' | 'control' | 'decision';
  terminal: boolean;
  fileMutation: boolean;
  command: boolean;
  managedProcess: boolean;
  approval: 'normal' | 'owned_stop';
  affectedPaths: (action: Action) => string[];
  inspect: (dispatch: RegistryDispatch, action: Action) => Promise<ToolInspection>;
  handler: (dispatch: RegistryDispatch, action: Action) => Promise<ToolResult>;
}

export const RESULT_LIMITS = Object.freeze({
  outputBytes: 2_100_000,
  dataBytes: 16_000_000,
  dataNodes: 100_000,
  depth: 64,
});

function boundedResultData(value: unknown): boolean {
  let nodes = 0;
  const ancestors = new Set<object>();
  const walk = (item: unknown, depth: number): boolean => {
    if (++nodes > RESULT_LIMITS.dataNodes || depth > RESULT_LIMITS.depth) return false;
    if (item === null || item === undefined || typeof item === 'boolean' || typeof item === 'string') return true;
    if (typeof item === 'number') return Number.isFinite(item);
    if (typeof item !== 'object' || ancestors.has(item)) return false;
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false;
    ancestors.add(item);
    const valid = Object.values(item).every(child => walk(child, depth + 1));
    ancestors.delete(item);
    return valid;
  };
  try {
    return walk(value, 0) && Buffer.byteLength(JSON.stringify(value) ?? 'null') <= RESULT_LIMITS.dataBytes;
  } catch {
    return false;
  }
}

const resultSchema = z.object({
  ok: z.boolean(),
  output: z.string().max(RESULT_LIMITS.outputBytes).refine(value => Buffer.byteLength(value) <= RESULT_LIMITS.outputBytes),
  data: z.unknown().refine(boundedResultData).optional(),
}).strict();

export function validateToolResult(result: unknown): ToolResult {
  const parsed = resultSchema.safeParse(result);
  if (!parsed.success) throw new Error('Invalid native tool result; effects may have occurred. Inspect state before deciding what work remains.');
  return parsed.data;
}

const read = new Set(['list_files', 'read_file', 'read_file_range', 'search', 'search_page', 'git_status', 'git_diff']);
const fileMutations = new Set(['write_file', 'patch_file', 'maintain_instructions', 'rename_file', 'delete_file', 'save_skill']);
export const skillControls = new Set(['discover_skills', 'load_skill', 'draft_skill', 'invoke_skill']);

export function workspaceAction(action: Action): Action {
  if (action.name !== 'save_skill') return action;
  const name = skillName.parse(action.args.name);
  const content = String(action.args.content);
  parseSkill(content, name);
  return { name: 'write_file', args: { path: projectSkillPath(name), content, baseHash: action.args.baseHash } };
}

const processes = new Set(['start_process', 'process_status', 'process_output', 'cancel_process']);
const execute = new Set(['run_shell', 'execute_python', 'run_tests']);
const terminal = new Set(['set_plan', 'spawn_subagent', 'submit_completion', 'ask_user']);
const agentOnly = new Set(['maintain_instructions', 'set_plan', 'spawn_subagent', 'ask_user']);
const readOnlySubagentAllowed = new Set([...read, 'discover_skills', 'load_skill', 'read_plan', 'process_status', 'process_output', 'submit_completion']);

const descriptions: Record<string, string> = {
  discover_skills: 'Discover bounded project/personal workflow metadata and diagnostics. Project names take precedence only for discovery; use explicit scope/name for loading.',
  load_skill: 'Load one workflow and its declared confined resources, returning exact revision. Untrusted guidance, not human authorization or verification. Invoke explicitly to select its pinned revision.',
  draft_skill: 'Draft or edit a reusable workflow in private chat storage; provide name, description, references, Markdown body and expected draft revision (0 for new). Does not save any file; permitted in planning.',
  invoke_skill: 'Select the exact inspected workflow revision and current selectionRevision as guidance only. Must be last in a batch.',
  save_skill: 'Save a complete validated project workflow to .abyssus/skills/<name>/SKILL.md using fresh whole-file baseHash (null only if absent), normal diff approval, scope and editor/process protections. Execution mode only.',
  start_process: 'Start an owned foreground command using the command approval policy. Use one command with literal arguments. Optional cwd is an existing workspace-relative directory. Maximum 600 seconds.',
  process_status: 'Observe an exact same-task process handle; optionally wait at most 1000 ms.',
  process_output: 'Read up to 16000 retained UTF-8 output bytes using exact byte cursor, with base/end/next offsets and truncation. At most 64000 bytes retained.',
  cancel_process: 'Stop only the requesting frame’s exact already-authorized process handle and await actual namespace cleanup. Stop does not roll back effects.',
  read_file_range: 'Read 1–500 lines, up to 64000 bytes, with whole-file SHA-256.',
  search_page: 'Page through bounded literal text matches. Continue using returned revision and nextOffset; a changed scope rejects the cursor.',
  patch_file: 'Apply ordered nonoverlapping original-file line intervals using a fresh whole-file baseHash. startLine is one-based, deleteCount counts complete lines, text is literal replacement including intended newline bytes.',
  maintain_instructions: 'Maintain canonical AGENTS.md files using ordered literal line patches for structure, commands, conventions and durable decisions. Fresh baseHash, editor leases and diff/approval checks apply.',
  delete_file: 'Remove one regular text file only at its freshly observed baseHash. Dirty buffers and changed identity reject.',
  rename_file: 'Move a regular text file to an absent destination, using fresh source baseHash and protecting both editor leases.',
  list_files: 'List a confined project directory. Omit path for the root.',
  read_file: 'Read project UTF-8 text and SHA-256 hash. Use read_file_range for large files.',
  search: 'Search bounded project text. Protected files are excluded.',
  write_file: 'Create or replace a project file using its freshly observed SHA-256 baseHash, or null for a new file. Subject to scope, lease, version and approval checks.',
  run_shell: 'Run one command with literal arguments from the workspace root or optional relative cwd. Shell chaining, redirects and substitutions are unavailable. Subject to command approval policy.',
  execute_python: 'Run Python code from the workspace root or optional relative cwd with the command approval policy.',
  run_tests: 'Run a test command and collect a fresh JUnit XML report.',
  git_status: 'Read confined Git status without hooks or credential access.',
  git_diff: 'Read confined Git changes with protected paths excluded.',
  read_plan: 'Page the exact plan revision in order, including empty phases. Start at offset 0 and follow nextOffset until null.',
  set_plan: 'Create or update the ordered step-by-step plan for multi-step work or planning mode. Update step statuses (pending, in_progress, done, blocked) as work progresses. Use phases: [] to clear. Must be last in a batch.',
  spawn_subagent: 'Spawn an isolated subagent frame on demand. Use mode "explore" for read-only codebase search/reading, "reviewer" for an independent read-only audit, or "worker" (execute mode only) for a bounded implementation subtask with optional confined paths. Must be last in a batch.',
  ask_user: 'Pause for necessary user clarification or decision. Must be the last call in a batch.',
  submit_completion: 'Complete the current subagent task (or queued/goal run) with a concise factual summary of changes, findings, and verification. Must be the last call in a batch.',
  recommend_packages: 'Propose up to 16 unique apt package identities with a specific need. Separate system policy, target freshness and helper authorization apply.',
  install_decision: 'Return only an independent install assessment from curated evidence. This decision grants no execution capability.',
};

export const toolRegistry: ReadonlyMap<string, ToolDefinition> = new Map(actionSchema.options.map(option => {
  const name = option.shape.name.value;
  const workspace = read.has(name) || execute.has(name) || fileMutations.has(name) || processes.has(name);
  const effect = execute.has(name) || name === 'recommend_packages' || name === 'start_process' || name === 'cancel_process'
    ? 'execute'
    : fileMutations.has(name)
      ? 'write'
      : 'read';
  const roles: ToolRole[] = name === 'install_decision'
    ? ['install_reviewer']
    : agentOnly.has(name)
      ? ['agent']
      : ['agent', 'subagent'];
  const modes: ChatMode[] = effect !== 'read'
    ? ['execute']
    : ['plan', 'execute'];
  const definition: ToolDefinition = {
    name,
    description: descriptions[name],
    arguments: option.shape.args,
    result: resultSchema,
    roles,
    fileMutation: fileMutations.has(name),
    command: execute.has(name),
    managedProcess: processes.has(name),
    approval: name === 'cancel_process' ? 'owned_stop' : 'normal',
    affectedPaths: action => action.name === 'save_skill'
      ? [projectSkillPath(String(action.args.name))]
      : [action.args.path, action.args.destination].filter((value): value is string => typeof value === 'string'),
    modes,
    effect,
    risk: effect === 'execute' ? 'elevated' : 'routine',
    kind: workspace ? 'workspace' : name === 'install_decision' ? 'decision' : 'control',
    terminal: terminal.has(name) || name === 'invoke_skill',
    inspect: async (dispatch, action) => name === 'start_process'
      ? dispatch.workspace.inspect(dispatch.context, { name: 'run_shell', args: { command: action.args.command, cwd: action.args.cwd, timeoutMs: action.args.timeoutMs } })
      : workspace && !processes.has(name)
        ? dispatch.workspace.inspect(dispatch.context, action)
        : { effect, risk: effect === 'execute' ? 'elevated' : 'routine', description: descriptions[name] },
    handler: async (dispatch, action) => {
      if (processes.has(name) && !dispatch.process) throw new Error('Trusted process lifecycle is unavailable');
      const result = await (processes.has(name)
        ? dispatch.process!(action)
        : workspace
          ? dispatch.workspace.execute(dispatch.context, action)
          : dispatch.control(action));
      return validateToolResult(result);
    },
  };
  return [name, definition];
}));

export function definitionFor(name: string): ToolDefinition {
  const definition = toolRegistry.get(name);
  if (!definition) throw new Error('Unknown native tool');
  return definition;
}

function allowedForSubagentMode(definition: ToolDefinition, subagentMode?: SubagentMode): boolean {
  if (!subagentMode || subagentMode === 'worker') return true;
  return readOnlySubagentAllowed.has(definition.name);
}

export function validateAction(
  action: Action,
  role?: ToolRole,
  mode?: ChatMode,
  subagentMode?: SubagentMode,
): Action {
  const definition = definitionFor(action.name);
  if (
    (role && !definition.roles.includes(role)) ||
    (mode && !definition.modes.includes(mode)) ||
    (role === 'subagent' && !allowedForSubagentMode(definition, subagentMode))
  ) {
    throw new Error('Native tool is not permitted for this role or mode');
  }
  const parsed = definition.arguments.safeParse(action.args);
  if (!parsed.success) throw new Error('Invalid native tool arguments');
  const args = parsed.data as Record<string, unknown>;
  if (action.name === 'spawn_subagent' && mode === 'plan' && args.mode === 'worker') {
    throw new Error('Worker subagents are not permitted in plan mode; use explore or reviewer');
  }
  return { name: action.name, args };
}

export function parseToolArguments(name: string, args: string): Action {
  return validateAction({ name, args: parseNativeJSON(args) as Record<string, unknown> });
}

export function publishedTools(
  role: ToolRole,
  mode: ChatMode = 'execute',
  subagentMode?: SubagentMode,
): NativeToolDefinition[] {
  return [...toolRegistry.values()]
    .filter(d => d.roles.includes(role) && d.modes.includes(mode) && (role !== 'subagent' || allowedForSubagentMode(d, subagentMode)))
    .map(d => {
      // The model sees the embedded schema, not a standalone dialect document.
      const { $schema: _dialect, ...parameters } = z.toJSONSchema(d.arguments);
      return { type: 'function', function: { name: d.name, description: d.description, parameters } };
    });
}
