import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeReply } from './native-fixture.js';
import { readConfig } from '../server/config.js';
import { createManagedHooks } from '../server/context.js';
import { goalOf } from '../server/goals.js';
import { repositoryOverview, reconnaissanceLimits, reconnaissanceRoot } from '../server/repository-reconnaissance.js';
import { Runtime } from '../server/runtime.js';
import { estimateTokens } from '../server/scheduler.js';
import { Store } from '../server/store.js';
import type { StoredPlanPhase } from '../server/plan-tasks.js';
import { WorkspaceTools } from '../server/tools/index.js';
import type { CompletionResult, ModelProvider, ToolResult } from '../shared/types.js';

type Request = Parameters<ModelProvider['complete']>[0];
type Reply = CompletionResult | ((request: Request) => CompletionResult | Promise<CompletionResult>);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const temp = await realpath(tmpdir());
  const base = await mkdtemp(path.join(temp, 'planning-recon-'));
  const root = path.join(base, 'project');
  await mkdir(root);
  const filename = path.join(base, 'state.sqlite');
  const store = new Store(filename);
  const tools = new WorkspaceTools();
  const project = store.createProject('Planning fixture', root);
  const chat = store.createChat(project.id, 'Planning', 'review');
  const requests: Request[] = [], replies: Reply[] = [];
  const provider: ModelProvider = { models: async () => [], complete: async input => {
    requests.push(input);
    const reply = replies.shift();
    if (!reply) throw new Error('Unexpected fixture model call');
    return typeof reply === 'function' ? reply(input) : reply;
  }};
  const config = readConfig({});
  const runtime = new Runtime(store, provider, tools, config, createManagedHooks(provider, store, config));
  cleanups.push(async () => {
    await runtime.close();
    store.close();
    if (path.dirname(base) !== temp || !path.basename(base).startsWith('planning-recon-')) {
      throw new Error('Unexpected fixture cleanup route');
    }
    await rm(base, {recursive: true, force: true});
  });
  return {base, root, store, tools, project, chat, requests, replies, filename, runtime,
    put: (name: string, content: string) => writeFile(path.join(root, name), content),
    run: async (text = '/plan Plan the requested correction', chatId = chat.id) => {
      await runtime.submit(chatId, text);
      await runtime.wait(chatId);
    },
  };
}

const done: Reply = {text:'Planning reply.', finishReason:'stop'};
const read = (filename = 'app.ts') => nativeReply('read_file', {path:filename});
const range = (startLine: number, count = 1) => nativeReply('read_file_range', {path:'app.ts',startLine,count});
const id = (reply: CompletionResult) => reply.toolCalls![0].id;
const phases: StoredPlanPhase[] = [{id:'p', title:'Correction', steps:[{id:'s',title:'Update greeting',status:'done'}]}];
const plan = (structure = phases) => nativeReply('set_plan', {phases:structure});
const overview = (request: Request) => request.messages.find(message => message.content.startsWith('Repository overview'));
const resultOf = (request: Request, reply: CompletionResult): ToolResult & {truncated?: boolean} =>
  JSON.parse(request.messages.find(message => message.role === 'tool' && message.tool_call_id === id(reply))!.content);
const source = 'export function greet() { return "Hello"; }\nexport function hidden() { return "World"; }\n';

it('projects sorted project observations, omits protected content and respects the managed token budget', async () => {
  const t = await fixture();
  await t.put('package.json', '{"scripts":{"test":"NEVER_DISCLOSE_COMMAND"},"dependencies":{"react":"1"},"main":"app.ts"}');
  await t.put('app.ts', 'import { thing } from "./local";\n' + source);
  await t.put('.env', 'NEVER_DISCLOSE_ENV');
  await t.put('private.sqlite3', 'NEVER_DISCLOSE_DATABASE');
  await mkdir(path.join(t.root, 'node_modules'));
  await t.put('node_modules/private.ts', 'NEVER_DISCLOSE_DEPENDENCIES');
  await writeFile(path.join(t.base, 'outside.ts'), 'NEVER_DISCLOSE_LINK');
  await link(path.join(t.base, 'outside.ts'), path.join(t.root, 'linked.ts'));
  const root = reconnaissanceRoot(t.root), signal = new AbortController().signal;
  const first = await repositoryOverview(root, signal);
  expect(await repositoryOverview(root, signal)).toEqual(first);
  expect(first.role).toBe('user');
  expect(first.content).toContain('"app.ts"');
  expect(first.content).toContain('greet');
  expect(first.content).toContain('script names (sample): test');
  expect(first.content).toContain('package.json dependencies (sample): react');
  expect(first.content).toContain('./local');
  expect(first.content).not.toMatch(/NEVER_DISCLOSE|private\.sqlite3|linked\.ts|\.env|node_modules/);
  expect(estimateTokens([first])).toBeLessThanOrEqual(reconnaissanceLimits.overviewTokens);
  await Promise.all(Array.from({length:reconnaissanceLimits.entries}, (_, index) => t.put('file-' + index + '.txt', '')));
  const bounded = await repositoryOverview(root, signal);
  expect(bounded.content).toContain('entry limit');
  expect(bounded.content).not.toContain('file-');
});

it('saves the proportional one-step plan, resets model-supplied status to pending, and persists in SQLite', async () => {
  const t = await fixture();
  await t.put('app.ts', source);
  const inspect = range(1), proposal = plan();
  t.replies.push(inspect, proposal, done);
  await t.run();
  const saved = t.store.plan(t.chat.id);
  expect(saved).toMatchObject({version:1,phases:[{steps:[{id:'s',status:'pending'}]}]});
  expect(overview(t.requests[0])?.content).toContain('greet');
  expect(overview(t.requests[1])).toEqual(overview(t.requests[0]));
  expect(resultOf(t.requests[1],inspect)).toMatchObject({ok:true,data:{nextLine:2}});
  expect(resultOf(t.requests[2],proposal).ok).toBe(true);
  const reopened = new Store(t.filename);
  try { expect(reopened.plan(t.chat.id)).toEqual(saved); }
  finally { reopened.close(); }
});

it('saves multi-step plans in plan mode without creating proposed files or workspace mutations', async () => {
  const t = await fixture();
  await t.put('app.ts', source);
  await t.put('package.json', '{"dependencies":{"react":"1"}}');
  const app = range(2), manifest = read('package.json');
  const second = {id:'second',title:'Build widget.ts',status:'pending' as const};
  const proposal = plan([{...phases[0],steps:[...phases[0].steps,second]}]);
  t.replies.push(app,manifest,proposal,done);
  await t.run();
  expect(resultOf(t.requests.at(-1)!,proposal).ok).toBe(true);
  expect(t.store.plan(t.chat.id).phases[0].steps.map(step => step.id)).toEqual(['s','second']);
  await expect(readFile(path.join(t.root,'widget.ts'))).rejects.toMatchObject({code:'ENOENT'});
});

it('preserves protected goal scope across plan additions and flags removed or renamed steps as blockers', async () => {
  const t = await fixture();
  await t.put('app.ts', source);
  t.store.revisePlan(t.chat.id,{phases:[{...phases[0],title:'Original saved plan'}]});
  const renameProposal = plan([{id:'p',title:'Original saved plan',steps:[{id:'s',title:'Renamed greeting step',status:'pending'}]}]);
  t.replies.push(renameProposal, nativeReply('submit_completion',{summary:'Attempt premature completion'}), nativeReply('ask_user',{question:'Await original scope confirmation.'}));
  await t.run('/goal Preserve original requirement\n- Observe original work');
  expect(goalOf(t.store,t.chat.id)?.requiredSteps.map(step => step.title)).toEqual(['Update greeting', 'Renamed greeting step']);
  expect(goalOf(t.store,t.chat.id)?.status).toBe('waiting_for_user');
});

it('rolls back a qualifying plan and success result when the SQLite COMMIT fails', async () => {
  const t = await fixture();
  await t.put('app.ts', source);
  const inspect = read(), proposal = plan();
  const commit = t.store.db.exec.bind(t.store.db), save = t.store.setPlan.bind(t.store);
  let armed = false, injected = false;
  t.replies.push(inspect, () => {
    vi.spyOn(t.store,'setPlan').mockImplementation((chat, proposed) => {
      save(chat,proposed);
      armed = true;
    });
    vi.spyOn(t.store.db,'exec').mockImplementation(sql => {
      if (sql === 'COMMIT' && armed) {
        armed = false;
        injected = true;
        throw new Error('Controlled plan COMMIT failure');
      }
      return commit(sql);
    });
    return proposal;
  }, done);
  await t.run();
  expect(injected).toBe(true);
  expect(t.store.plan(t.chat.id)).toEqual({phases:[]});
  expect(t.store.events(t.chat.id).filter(event => event.type === 'plan')).toEqual([]);
});

it('clears a saved plan without granting building or erasing protected goal requirements and plan history', async () => {
  const t = await fixture();
  const original = t.store.revisePlan(t.chat.id,{phases});
  const ref = {planId:original.id!,planVersion:original.version!,phaseId:'p',stepId:'s'};
  t.store.progress(t.chat.id,ref,'original','in_progress','started','Original work');
  t.store.progress(t.chat.id,ref,'original','done','accepted','Original accepted evidence');
  const events = t.store.events(t.chat.id).filter(event => event.type === 'plan_progress');
  t.replies.push(done,done);
  await t.run('/plan Retain planning mode');
  await t.run('/goal Preserve original obligations\n- Keep original evidence');
  const originalGoal = goalOf(t.store,t.chat.id)!;
  const clear = nativeReply('set_plan',{phases:[]});
  t.replies.push(clear,done);
  await t.run('/plan Clear the saved plan');
  expect(resultOf(t.requests.at(-1)!,clear).ok).toBe(true);
  const saved = t.store.plan(t.chat.id);
  expect(saved).toEqual({id:original.id,version:original.version! + 1,phases:[]});
  expect(goalOf(t.store,t.chat.id)?.requiredSteps).toEqual(originalGoal.requiredSteps);
  expect(goalOf(t.store,t.chat.id)?.criteria).toEqual(originalGoal.criteria);
  expect(t.store.events(t.chat.id).filter(event => event.type === 'plan_progress')).toEqual(events);
  const modeVersion = t.store.chat(t.chat.id).modeVersion!;
  await expect(t.runtime.startBuilding(t.chat.id,{planId:original.id!,planVersion:original.version!,modeVersion})).rejects.toMatchObject({statusCode:409});
  await expect(t.runtime.startBuilding(t.chat.id,{planId:saved.id!,planVersion:saved.version!,modeVersion})).rejects.toMatchObject({statusCode:409});
  await expect(t.runtime.submit(t.chat.id,'Start building')).rejects.toMatchObject({statusCode:409});
  expect(t.store.chat(t.chat.id).mode).toBe('plan');
  expect(t.store.getState('build:'+t.chat.id,null)).toBeNull();
  expect(t.store.events(t.chat.id).filter(event => event.type === 'subagent')).toEqual([]);
});

it('preserves the current successful plan revision and exact acceptance on a no-op without receipts', async () => {
  const t = await fixture();
  const saved = t.store.revisePlan(t.chat.id,{phases});
  const ref = {planId:saved.id!,planVersion:saved.version!,phaseId:'p',stepId:'s'};
  t.store.progress(t.chat.id,ref,'original','in_progress','started','Started work');
  t.store.progress(t.chat.id,ref,'original','done','accepted','Reviewed original work');
  const accepted = t.store.plan(t.chat.id);
  const proposal = nativeReply('set_plan',{phases});
  t.replies.push(proposal,done);
  await t.run();
  expect(resultOf(t.requests.at(-1)!,proposal).ok).toBe(true);
  expect(t.store.plan(t.chat.id)).toEqual(accepted);
});
