import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { recoveryView } from '../server/recovery.js';
import { createManagedHooks } from '../server/context.js';
import { readConfig } from '../server/config.js';
import { createGoal } from '../server/goals.js';
import { planOutline, type StoredPlanPhase } from '../server/plan-tasks.js';
import { roleInstructions } from '../server/prompts.js';
import { Runtime, type RunState, type RuntimeHooks } from '../server/runtime.js';
import { Store } from '../server/store.js';
import { parseToolArguments, publishedTools } from '../server/tool-registry.js';
import { WorkspaceTools } from '../server/tools/index.js';
import { hash } from '../server/tools/paths.js';
import type { CompletionResult, ModelProvider, ToolResult } from '../shared/types.js';
import { nativeReply } from './native-fixture.js';
import { testResult } from './orchestration-fixture.js';
import { queueText, readQueue, writeQueue } from '../server/queue-state.js';
import { reserveMutation } from '../server/tools/mutations.js';

type Request = Parameters<ModelProvider['complete']>[0];
type Reply = CompletionResult | ((request: Request) => CompletionResult | Promise<CompletionResult>);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(managed = false, subagentLimit = '40000') {
  const temp = await realpath(tmpdir());
  const base = await mkdtemp(path.join(temp, 'subagent-context-'));
  const root = path.join(base, 'project');
  await mkdir(root);
  const db = path.join(base, 'state.sqlite');
  const store = new Store(db);
  const tools = new WorkspaceTools();
  const project = store.createProject('Continuation fixture', root);
  const chat = store.createChat(project.id, 'Task', 'review');
  const requests: Request[] = [];
  const replies: Reply[] = [];
  const provider: ModelProvider = {
    models: async () => [],
    complete: async request => {
      requests.push(request);
      if (request.messages[0].content.startsWith('Write a factual continuation')) {
        return { text: 'Historical observations. Continue the original assignment.', finishReason: 'stop' };
      }
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected provider call');
      return typeof reply === 'function' ? reply(request) : reply;
    },
  };
  const config = readConfig({
    SUBAGENT_INPUT_TOKEN_LIMIT: subagentLimit,
    MODEL_MAX_OUTPUT_TOKENS: '256',
    TOKENS_PER_MINUTE: '2000000',
  });
  const hooks: RuntimeHooks = managed ? createManagedHooks(provider, store, config) : { instructions: roleInstructions };
  const boundaries: (() => void | Promise<void>)[] = [];
  if (hooks.complete) {
    const complete = hooks.complete;
    hooks.complete = (role, request, check) =>
      complete(
        role,
        request,
        check &&
          (async signal => {
            await boundaries.shift()?.();
            return check(signal);
          }),
      );
  }
  const runtime = new Runtime(store, provider, tools, config, hooks);
  cleanups.push(async () => {
    await runtime.close();
    await tools.dispose();
    store.close();
    if (path.dirname(base) !== temp || !path.basename(base).startsWith('subagent-context-')) {
      throw Error('Unexpected cleanup path');
    }
    await rm(base, { recursive: true, force: true });
  });
  function reference(stepId = 'step') {
    const { id, version } = store.plan(chat.id);
    return { planId: id!, planVersion: version!, phaseId: 'phase', stepId };
  }
  function delegate(paths?: string[], stepId = 'step') {
    return nativeReply('spawn_subagent', {
      mode: 'worker',
      task: 'Implement the bounded source change',
      paths,
      planStep: reference(stepId),
    });
  }
  return {
    root,
    db,
    store,
    tools,
    project,
    chat,
    requests,
    replies,
    boundaries,
    runtime,
    config,
    reference,
    delegate,
    put: (filename: string, content: string) => writeFile(path.join(root, filename), content),
    async run(text = 'Make the bounded change') {
      await runtime.submit(chat.id, text);
      await runtime.wait(chat.id);
    },
  };
}

const done: CompletionResult = { text: 'Fixture complete.', finishReason: 'stop' };
const subagentDone = nativeReply('submit_completion', { summary: 'Fixture subagent conclusion.' });
const shape = (): StoredPlanPhase[] => [
  { id: 'phase', title: 'Implement', steps: [{ id: 'step', title: 'Correct behavior', status: 'pending' }] },
];
const fullRead = (filePath: string) => nativeReply('read_file', { path: filePath });
const callId = (reply: CompletionResult) => reply.toolCalls![0].id;
const setPlan = (phases = shape()) => nativeReply('set_plan', { phases });
const toolResult = (request: Request, reply: CompletionResult) =>
  JSON.parse(request.messages.find(message => message.role === 'tool' && message.tool_call_id === callId(reply))!.content) as ToolResult;
const subagentRequests = (requests: Request[]) =>
  requests.filter(request => request.messages[0].content.includes('Subagent responsibilities'));

it('pages exact structural rows, including legacy empty phases, and rejects a stale revision', async () => {
  const t = await fixture(true);
  const phases: StoredPlanPhase[] = [
    { id: 'empty', title: 'Legacy empty phase', steps: [] },
    ...Array.from({ length: 18 }, (_, p) => ({
      id: `phase-${p}`,
      title: `Phase ${p} ${'x'.repeat(180)}`,
      steps: Array.from({ length: 2 }, (_, s) => ({
        id: `step-${p}-${s}`,
        title: `Step ${p}.${s} ${'y'.repeat(180)}`,
        status: 'pending' as const,
      })),
    })),
  ];
  const plan = t.store.revisePlan(t.chat.id, { phases });
  const pages: Array<ReturnType<typeof planOutline>> = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = planOutline(plan, offset);
    pages.push(page);
    offset = page.nextOffset;
  }
  expect(pages.flatMap(page => page.rows)).toEqual(
    plan.phases.flatMap(phase => [
      { phaseId: phase.id, title: phase.title },
      ...phase.steps.map(step => ({ phaseId: phase.id, stepId: step.id, title: step.title, status: step.status })),
    ]),
  );
  const read = nativeReply('read_plan', { planId: plan.id, planVersion: plan.version, offset: pages[1].offset });
  const stale = nativeReply('read_plan', { planId: plan.id, planVersion: plan.version! + 1, offset: 0 });
  t.replies.push(read, stale, request => {
    expect(toolResult(request, read)).toMatchObject({ ok: true, data: pages[1] });
    expect(toolResult(request, stale)).toMatchObject({ ok: false, data: { id: plan.id, version: plan.version } });
    return done;
  });
  await t.run('/plan Read the saved plan');
  expect(publishedTools('subagent', 'execute', 'worker').some(tool => tool.function.name === 'set_plan')).toBe(false);
  expect(publishedTools('subagent', 'execute', 'reviewer').some(tool => tool.function.name === 'read_plan')).toBe(true);
  expect(t.store.plan(t.chat.id)).toEqual(plan);
});

it('keeps critical assignment metadata outside compaction and summarizes long subagent observations', async () => {
  const t = await fixture(true, '48000');
  await t.put('entry.ts', 'export function ready() { return "INITIAL_BODY_ONLY"; }\n');
  const read = fullRead('entry.ts');
  const discoveries = [];
  for (let i = 0; i < 12; i++) {
    const name = 'related-' + i + '.txt';
    await t.put(name, 'Fixture observation ' + i + ' ' + 'x'.repeat(2300) + '\n');
    discoveries.push(fullRead(name));
  }
  t.replies.push(read, setPlan(), () => t.delegate(['entry.ts', ...Array.from({ length: 12 }, (_, i) => `related-${i}.txt`)]), ...discoveries, subagentDone, done);
  await t.run();
  const sub = subagentRequests(t.requests);
  expect(sub).toHaveLength(13);
  expect(sub.at(-1)!.messages.some(m => m.content.startsWith('Subagent assignment ('))).toBe(true);
  const summaries = t.requests.filter(request => request.messages[0].content.startsWith('Write a factual continuation'));
  expect(summaries.length).toBeGreaterThan(0);
});

it('resumes a worker subagent after explicit restart Resume without replaying an approval', async () => {
  const t = await fixture(true);
  const body = 'export function ready() { return "BEFORE_RESTART"; }\n';
  await t.put('entry.ts', body);
  const read = fullRead('entry.ts');
  const proposal = nativeReply('write_file', { path: 'entry.ts', content: 'Would change the source.', baseHash: hash(body) });
  t.replies.push(read, setPlan(), () => t.delegate(['entry.ts']), proposal);
  await t.run();
  expect(t.store.chat(t.chat.id).status).toBe('awaiting_approval');
  await t.runtime.close();

  const store = new Store(t.db);
  const tools = new WorkspaceTools();
  store.recover();
  const requests: Request[] = [];
  const replies = [fullRead('entry.ts'), subagentDone, done];
  const provider: ModelProvider = {
    models: async () => [],
    complete: async input => {
      requests.push(input);
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected recovered request');
      return reply;
    },
  };
  const recovered = new Runtime(store, provider, tools, t.config, createManagedHooks(provider, store, t.config));
  try {
    expect(store.chat(t.chat.id).status).toBe('interrupted');
    expect(requests).toHaveLength(0);
    const view = recoveryView(store, t.chat.id, recovered.continuationSettingsBinding()).continuation;
    expect(view).toMatchObject({ status: 'available', precondition: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(recovered.control(t.chat.id, 'resume')).rejects.toMatchObject({ statusCode: 409 });
    await recovered.control(t.chat.id, 'resume', view!.precondition);
    await recovered.wait(t.chat.id);
    expect(subagentRequests(requests)).toHaveLength(2);
    expect(requests.some(request => request.messages[0].content.startsWith('Write a factual continuation'))).toBe(false);
    expect(
      store
        .events(t.chat.id)
        .filter(event => event.type === 'task_continuation_control')
        .map(event => event.data),
    ).toEqual([
      expect.objectContaining({ kind: 'restart' }),
      expect.objectContaining({ kind: 'resume', interruptionEventId: view!.interruptionEventId }),
    ]);
    expect(await readFile(path.join(t.root, 'entry.ts'), 'utf8')).toBe(body);
  } finally {
    await recovered.close();
    await tools.dispose();
    store.close();
  }
});

function durableRows(store: Store) {
  const tables = [
    'state',
    'chats',
    'events',
    'approvals',
    'messages',
    'task_queues',
    'queue_links',
    'inspector_requests',
    'inspector_clock',
    'file_changes',
  ];
  return tables.map(table => store.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
}

const continuationOf = (t: Awaited<ReturnType<typeof fixture>>) =>
  recoveryView(t.store, t.chat.id, t.runtime.continuationSettingsBinding()).continuation;

async function pausedContinuation(t: Awaited<ReturnType<typeof fixture>>) {
  await t.put('entry.ts', 'export function ready() { return "CURRENT_AFTER_PAUSE"; }\n');
  const read = fullRead('entry.ts');
  t.replies.push(read, setPlan(), () => t.delegate(['entry.ts']), fullRead('entry.ts'), done, done, done);
  await t.run();
  expect(t.store.chat(t.chat.id).status).toBe('paused');
  return continuationOf(t)!;
}

it('preserves all rows on Recovery, stale, omitted and COMMIT-vetoed continuation', async () => {
  const t = await fixture(true);
  const first = await pausedContinuation(t);
  expect(first.status).toBe('available');
  expect(first.evidence).toEqual([expect.objectContaining({ path: 'entry.ts', status: 'succeeded' })]);
  await t.runtime.control(t.chat.id, 'pause');
  const before = durableRows(t.store);
  const second = continuationOf(t)!;
  expect(second.interruptionEventId).not.toBe(first.interruptionEventId);
  expect(second.precondition).not.toBe(first.precondition);
  expect(JSON.stringify(second)).not.toContain('CURRENT_AFTER_PAUSE');
  await expect(t.runtime.control(t.chat.id, 'resume', first.precondition)).rejects.toMatchObject({ statusCode: 409 });
  await expect(t.runtime.control(t.chat.id, 'resume')).rejects.toMatchObject({ statusCode: 409 });
  expect(durableRows(t.store)).toEqual(before);
  const requests = t.requests.length;
  const original = t.store.db.exec.bind(t.store.db);
  const commit = vi.spyOn(t.store.db, 'exec').mockImplementation(sql => {
    if (sql === 'COMMIT') throw Error('Controlled COMMIT veto');
    return original(sql);
  });
  try {
    await expect(t.runtime.control(t.chat.id, 'resume', second.precondition)).rejects.toThrow('Controlled COMMIT veto');
  } finally {
    commit.mockRestore();
  }
  expect(durableRows(t.store)).toEqual(before);
  expect(t.requests).toHaveLength(requests);
  expect(continuationOf(t)?.precondition).toBe(second.precondition);
});

it('keeps the committed Resume generation after acknowledgement loss and a fresh Pause', async () => {
  const t = await fixture(true);
  const interrupted = await pausedContinuation(t);
  const runKey = `run:${t.chat.id}`;
  const readRun = (store: Store) => store.getState<RunState>(runKey, null!);
  const generation = readRun(t.store).generation;
  const requests = t.requests.length;
  const executed = vi.spyOn(t.tools, 'execute');
  const processes = vi.spyOn(t.runtime.processes, 'start');
  const original = t.store.transaction.bind(t.store);
  const lost = new Error('Controlled lost Resume COMMIT acknowledgement');
  const transaction = vi.spyOn(t.store, 'transaction').mockImplementation(work => {
    original(work);
    expect(readRun(t.store).continuationControl?.kind).toBe('resume');
    throw lost;
  });
  try {
    await expect(t.runtime.control(t.chat.id, 'resume', interrupted.precondition)).rejects.toBe(lost);
  } finally {
    transaction.mockRestore();
  }

  const committed = readRun(t.store);
  const receipt = committed.continuationControl!;
  expect(committed.generation).toBe(generation + 1);
  expect(receipt).toMatchObject({
    kind: 'resume',
    generation: committed.generation,
    frameId: interrupted.frameId,
    interruptionEventId: interrupted.interruptionEventId,
  });
  expect(t.store.chat(t.chat.id).status).toBe('running');
  await t.runtime.wait(t.chat.id);
  const before = durableRows(t.store);
  await expect(t.runtime.control(t.chat.id, 'resume', interrupted.precondition)).rejects.toMatchObject({ statusCode: 409 });
  expect(durableRows(t.store)).toEqual(before);

  await t.runtime.control(t.chat.id, 'pause');
  const paused = readRun(t.store);
  const pausedReceipt = paused.continuationControl!;
  expect(paused.generation).toBe(committed.generation);
  expect(paused.frames.map(frame => frame.id)).toEqual(committed.frames.map(frame => frame.id));
  expect(pausedReceipt).toMatchObject({ kind: 'pause', frameId: receipt.frameId, generation: receipt.generation });
  expect(pausedReceipt.eventId).toBeGreaterThan(receipt.eventId);
  expect(t.store.chat(t.chat.id).status).toBe('paused');
  const events = t.store.events(t.chat.id).filter(event => event.type === 'task_continuation_control');
  expect(events.map(event => event.id)).toEqual([interrupted.interruptionEventId, receipt.eventId, pausedReceipt.eventId]);
  expect(events.find(event => event.id === receipt.eventId)?.data).toMatchObject({
    kind: 'resume',
    frameId: receipt.frameId,
    generation: receipt.generation,
    interruptionEventId: interrupted.interruptionEventId,
  });
  expect(t.requests).toHaveLength(requests);
  expect(executed).not.toHaveBeenCalled();
  expect(processes).not.toHaveBeenCalled();
  await t.runtime.close();

  const store = new Store(t.db);
  const tools = new WorkspaceTools();
  const complete = vi.fn(async () => {
    throw Error('Reopening must run no provider');
  });
  const provider: ModelProvider = { models: async () => [], complete };
  store.recover();
  const recovered = new Runtime(store, provider, tools, t.config, createManagedHooks(provider, store, t.config));
  const reopenedExecute = vi.spyOn(tools, 'execute');
  const reopenedStart = vi.spyOn(recovered.processes, 'start');
  try {
    await recovered.wait(t.chat.id);
    expect(readRun(store)).toEqual(paused);
    expect(store.chat(t.chat.id).status).toBe('paused');
    expect(recoveryView(store, t.chat.id, recovered.continuationSettingsBinding()).continuation).toMatchObject({
      status: 'available',
      interruptionEventId: pausedReceipt.eventId,
    });
    const reopened = durableRows(store);
    await expect(recovered.control(t.chat.id, 'resume', interrupted.precondition)).rejects.toMatchObject({ statusCode: 409 });
    expect(durableRows(store)).toEqual(reopened);
    expect(complete).not.toHaveBeenCalled();
    expect(reopenedExecute).not.toHaveBeenCalled();
    expect(reopenedStart).not.toHaveBeenCalled();
  } finally {
    await recovered.close();
    await tools.dispose();
    store.close();
  }
});

it('consumes the committed interruption once when Resume requests race and at the next pause', async () => {
  const t = await fixture(true);
  const initial = await pausedContinuation(t);
  await t.put('entry.ts', 'export function ready() { return "EXTERNAL_CHANGED_SOURCE"; }\n');
  const read = fullRead('entry.ts');
  t.replies.push(read, done, done, done);
  const [first, duplicate] = await Promise.allSettled([
    t.runtime.control(t.chat.id, 'resume', initial.precondition),
    t.runtime.control(t.chat.id, 'resume', initial.precondition),
  ]);
  expect(first.status).toBe('fulfilled');
  expect(duplicate).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
  await t.runtime.wait(t.chat.id);
  const later = continuationOf(t)!;
  expect(later.status).toBe('available');
  expect(later.precondition).not.toBe(initial.precondition);
  expect(later.evidence).toHaveLength(2);
  await expect(t.runtime.control(t.chat.id, 'resume', initial.precondition)).rejects.toMatchObject({ statusCode: 409 });
  expect(t.store.events(t.chat.id).filter(event => (event.data as { kind?: string }).kind === 'resume')).toHaveLength(1);
});

it('retains real file-change evidence and treats original test verification as historical', async () => {
  const t = await fixture(true);
  const original = 'export function ready() { return "ORIGINAL"; }\n';
  const current = 'export function ready() { return "UPDATED"; }\n';
  await t.put('entry.ts', original);
  t.store.updateChat(t.chat.id, { approvalMode: 'autonomous' });
  const execute = t.tools.execute.bind(t.tools);
  let tests = 0;
  vi.spyOn(t.tools, 'execute').mockImplementation((context, action) => {
    if (action.name === 'run_tests') {
      tests++;
      return Promise.resolve(testResult('passed'));
    }
    return execute(context, action);
  });
  const read = fullRead('entry.ts');
  const write = nativeReply('write_file', { path: 'entry.ts', baseHash: hash(original), content: current });
  t.replies.push(
    read,
    setPlan(),
    () => t.delegate(['entry.ts']),
    write,
    nativeReply('run_tests', { command: 'synthetic fixture verification' }),
    done,
    done,
    done,
  );
  await t.run();
  expect(await readFile(path.join(t.root, 'entry.ts'), 'utf8')).toBe(current);
  const paused = continuationOf(t)!;
  expect(paused.evidence).toEqual([
    expect.objectContaining({ tool: 'write_file', path: 'entry.ts', changeId: expect.any(String), status: 'succeeded' }),
    expect.objectContaining({ tool: 'run_tests', report: 'passed', status: 'succeeded' }),
  ]);
  const count = t.requests.length;
  t.replies.push(fullRead('entry.ts'), done, done, done);
  await t.runtime.control(t.chat.id, 'resume', paused.precondition);
  await t.runtime.wait(t.chat.id);
  expect(tests).toBe(1);
  const first = t.requests[count];
  expect(first.messages.find(message => message.content.startsWith('Explicit human Resume'))?.content).toMatch(
    /historical.*"tool":"run_tests".*"report":"passed"/s,
  );
  const saved = t.store.getState<RunState>(`run:${t.chat.id}`, null!);
  expect(JSON.stringify(saved)).not.toContain('Explicit human Resume');
});

it('rejects changed guidance, provider settings and held goals without durable changes', async () => {
  const t = await fixture(true);
  const paused = await pausedContinuation(t);
  t.config.contextLimits.subagent -= 100;
  const before = durableRows(t.store);
  await expect(t.runtime.control(t.chat.id, 'resume', paused.precondition)).rejects.toMatchObject({ statusCode: 409 });
  expect(durableRows(t.store)).toEqual(before);
  const view = continuationOf(t)!;
  await t.put('AGENTS.md', 'Changed scoped guidance.\n');
  await expect(t.runtime.control(t.chat.id, 'resume', view.precondition)).rejects.toThrow('Project guidance changed');
  expect(durableRows(t.store)).toEqual(before);
  const human = t.store.messages(t.chat.id).find(message => message.role === 'user')!;
  createGoal(t.store, t.chat.id, { objective: 'Held original work', acceptanceCriteria: ['Review before starting'] }, human.id);
  const held = durableRows(t.store);
  await expect(t.runtime.control(t.chat.id, 'resume', continuationOf(t)?.precondition)).rejects.toMatchObject({ statusCode: 409 });
  expect(durableRows(t.store)).toEqual(held);
});

it('leaves a running project queue and a workspace reservation untouched on refusal', async () => {
  const t = await fixture(true);
  const paused = await pausedContinuation(t);
  const held = reserveMutation(t.root);
  try {
    const before = durableRows(t.store);
    await expect(t.runtime.control(t.chat.id, 'resume', paused.precondition)).rejects.toMatchObject({ statusCode: 409 });
    expect(durableRows(t.store)).toEqual(before);
  } finally {
    held.release();
  }
  const version = queueText('Original next queued test fixture');
  const id = randomUUID();
  const queue = readQueue(t.store, t.project.id);
  writeQueue(t.store, {
    ...queue,
    revision: 1,
    session: randomUUID(),
    policyDigest: hash('fixture'),
    status: 'running',
    tasks: [{ id, versions: [version], status: 'pending', reason: 'Not admitted' }],
    scope: [{ id, revision: version.revision, digest: version.digest }],
  });
  const before = durableRows(t.store);
  await expect(t.runtime.control(t.chat.id, 'resume', paused.precondition)).rejects.toThrow('Pause the project queue');
  expect(durableRows(t.store)).toEqual(before);
  expect(t.store.chats(t.project.id)).toHaveLength(1);
});

it('keeps an assignment paused when authoritative receipts or stored identity are damaged', async () => {
  const t = await fixture(true);
  const first = await pausedContinuation(t);
  const e = first.evidence[0];
  t.store.db.prepare('DELETE FROM events WHERE id=? AND chat_id=?').run(e.eventId, t.chat.id);
  const next = continuationOf(t)!;
  expect(next.evidence).toEqual([expect.objectContaining({ eventId: e.eventId, status: 'unavailable' })]);
  const before = durableRows(t.store);
  await expect(t.runtime.control(t.chat.id, 'resume', next.precondition)).rejects.toMatchObject({ statusCode: 409 });
  expect(durableRows(t.store)).toEqual(before);
  const key = `run:${t.chat.id}`;
  const run = t.store.getState<RunState>(key, null!);
  delete run.continuationControl;
  delete run.frames.at(-1)!.delegationEventId;
  t.store.setState(key, run);
  const damaged = continuationOf(t)!;
  expect(damaged.status).toBe('unavailable');
  const blocked = durableRows(t.store);
  await expect(t.runtime.control(t.chat.id, 'resume')).rejects.toMatchObject({ statusCode: 409 });
  expect(durableRows(t.store)).toEqual(blocked);
});

it('refuses a scheduled Resume invalidated by a simultaneous human pause', async () => {
  const t = await fixture(true);
  const view = await pausedContinuation(t);
  const requests = t.requests.length;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => {
    enter = resolve;
  });
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  t.boundaries.push(async () => {
    enter();
    await held;
  });
  await t.runtime.control(t.chat.id, 'resume', view.precondition);
  await entered;
  const stopping = t.runtime.control(t.chat.id, 'interrupt');
  release();
  await stopping;
  expect(t.requests).toHaveLength(requests);
  expect(t.store.chat(t.chat.id).status).toBe('interrupted');
  expect(continuationOf(t)?.interruptionEventId).not.toBe(view.interruptionEventId);
});

it('reopens an interrupted reviewer subagent using ordinary Resume without continuation precondition', async () => {
  const t = await fixture(true);
  await t.put('entry.ts', 'export function ready() { return "REVIEW_SOURCE"; }\n');
  let enter!: () => void;
  let release!: (result: CompletionResult) => void;
  const reviewing = new Promise<void>(resolve => {
    enter = resolve;
  });
  const held = new Promise<CompletionResult>(resolve => {
    release = resolve;
  });
  t.replies.push(
    nativeReply('spawn_subagent', { mode: 'reviewer', task: 'Review entry.ts', paths: ['entry.ts'] }),
    () => {
      enter();
      return held;
    },
  );
  await t.runtime.submit(t.chat.id, 'Review the exact assigned source.');
  await reviewing;
  const stopping = t.runtime.control(t.chat.id, 'interrupt');
  release(subagentDone);
  await stopping;
  await t.runtime.close();
  const saved = t.store.getState<RunState>(`run:${t.chat.id}`, null!);
  expect(saved.frames.map(frame => frame.role)).toEqual(['agent', 'subagent']);
  expect(saved.continuationControl).toBeUndefined();
  const store = new Store(t.db);
  const tools = new WorkspaceTools();
  store.recover();
  const requests: Request[] = [];
  const answers = [subagentDone, done];
  const provider: ModelProvider = {
    models: async () => [],
    complete: async input => {
      requests.push(input);
      const response = answers.shift();
      if (!response) throw Error('Unexpected review request');
      return response;
    },
  };
  const runtime = new Runtime(store, provider, tools, t.config, createManagedHooks(provider, store, t.config));
  try {
    expect(recoveryView(store, t.chat.id, runtime.continuationSettingsBinding()).continuation).toBeUndefined();
    expect(requests).toHaveLength(0);
    await runtime.control(t.chat.id, 'resume');
    await runtime.wait(t.chat.id);
    expect(requests[0].tools?.some(tool => tool.function.name === 'submit_completion')).toBe(true);
    expect(requests[0].tools?.some(tool => tool.function.name === 'write_file')).toBe(false);
    expect(store.events(t.chat.id).some(event => event.type === 'task_continuation_control')).toBe(false);
  } finally {
    await runtime.close();
    await tools.dispose();
    store.close();
  }
});

it('preserves the existing capacity refusal when SUBAGENT_INPUT_TOKEN_LIMIT cannot fit instructions and tools', () => {
  const store = new Store(':memory:');
  const config = readConfig({ SUBAGENT_INPUT_TOKEN_LIMIT: '8192', MODEL_MAX_OUTPUT_TOKENS: '256' });
  const provider = {
    models: async () => [],
    complete: async () => {
      throw new Error('Unexpected provider call');
    },
  };
  try {
    const hooks = createManagedHooks(provider, store, config);
    expect(() =>
      hooks.complete!('subagent', {
        model: 'fixture',
        messages: [{ role: 'system', content: roleInstructions('subagent') }],
        tools: publishedTools('subagent', 'execute', 'worker'),
        maxTokens: 256,
      }),
    ).toThrow(/context capacity/);
  } finally {
    store.close();
  }
});

it('strictly parses set_plan phases and steps without accepting extra fields', () => {
  expect(() => parseToolArguments('set_plan', JSON.stringify({ phases: shape(), extraFlag: true }))).toThrow();
  expect(() =>
    parseToolArguments(
      'set_plan',
      JSON.stringify({
        phases: [
          { id: 'p', title: 'Phase', steps: [{ id: 's', title: 'Step 1' }, { id: 's', title: 'Duplicate step ID' }] },
        ],
      }),
    ),
  ).toThrow();
  expect(() => parseToolArguments('set_plan', JSON.stringify({ phases: shape() }))).not.toThrow();
});
