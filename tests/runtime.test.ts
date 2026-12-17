import { hash } from '../server/tools/paths.js';
import { nativeReply, actionOf, nativeState } from './native-fixture.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../server/store.js';
import { Runtime, type RunState } from '../server/runtime.js';
import { readConfig } from '../server/config.js';
import type { Action, CompletionResult, ModelProvider, ToolService } from '../shared/types.js';

const action = (name: string,args: Record<string,unknown> = {}): CompletionResult => (nativeReply(name,args));
const final = (message = 'Done'): CompletionResult => (nativeReply('submit_completion',{summary:message},message));
const delegate = () => action('spawn_subagent',{mode:'worker',task:'Change the label'});
const stores: Store[] = [];
afterEach(()=>{for (const store of stores.splice(0)) store.close();});
function setup(responses: Array<CompletionResult | (()=>Promise<CompletionResult>)>,mode: 'review'|'balanced'|'autonomous' = 'review') {
  const store = new Store(':memory:'); stores.push(store);
  const project = store.createProject('Test','/workspace');
  const chat = store.createChat(project.id,'New chat',mode);
  const executed: Action[] = [];
  let current = 'old';
  const tools: ToolService = {
    inspect:async(_ctx,request)=>({effect:request.name === 'read_file' ? 'read' : 'write',risk:'routine',description:'Change label',before:current,after:'new',diff:`${current}->new`,...(request.name==='write_file'?{changes:[{before:{path:String(request.args.path),content:request.args.baseHash===null?'':current,hash:request.args.baseHash===null?null:hash(current)},after:{path:String(request.args.path),content:'new',hash:hash('new')}}]}:{})}),
    execute:async(_ctx,request)=>{executed.push(request);current='new';return {ok:true,output:'changed',data:{path:String(request.args.path),hash:hash(current)}};},
    read:async(_root,path)=>path === 'AGENTS.md' ? {path,content:'',hash:null} : {path:'label.txt',content:current,hash:hash(current)},list:async(_root,path)=>{if(path)throw Object.assign(new Error('Fixture file is not a directory'),{code:'ENOTDIR'});return [];},
    save:async()=>({path:'label.txt',content:'',hash:''}),setDirty:()=>{},dispose:async()=>{},
  };
  const provider: ModelProvider = { models:async()=>['test'],complete:async()=> {
    const next = responses.shift(); if (!next) throw new Error('Unexpected extra model request');
    return (typeof next === 'function' ? await next() : next);
  }};
  const config = readConfig({STARK_BASE_URL:'http://127.0.0.1/v1',STARK_API_KEY:'test'});
  const hooks = {instructions:()=> 'JSON'};
  const runtime = new Runtime(store,provider,tools,config,hooks);
  return {store,chat,executed,runtime,tools,provider,config,hooks,change:()=>{current='manual';}};
}

describe('durable agent and subagent orchestration',()=> {
  it('waits for approval, executes once in a subagent, and completes through the primary agent',async()=> {
    const t = setup([delegate(),action('write_file',{path:'label.txt',content:'new',baseHash:hash('old')}),final('Changed label'),final('Change reviewed')]);
    await t.runtime.submit(t.chat.id,'Change the label'); await t.runtime.wait(t.chat.id);
    expect(t.store.chat(t.chat.id).status).toBe('awaiting_approval'); expect(t.executed).toEqual([]);
    const approval = t.store.approvals(t.chat.id)[0]; expect(approval.inspection.diff).toBe('old->new');
    await t.runtime.decide(approval.id,'approve'); await t.runtime.wait(t.chat.id);
    expect(t.executed.map(item=>item.name)).toEqual(['write_file']);
    expect(t.store.chat(t.chat.id).status).toBe('idle');
    expect(t.store.messages(t.chat.id).at(-1)?.role).toBe('agent');
    expect(t.store.events(t.chat.id).some(event=>event.type==='subagent_completed')).toBe(true);
    await expect(t.runtime.decide(approval.id,'approve')).rejects.toThrow('no longer pending');
  });
  it('invalidates an approved edit if the reviewed file changed',async()=> {
    const t = setup([delegate(),action('write_file',{path:'label.txt',content:'new',baseHash:hash('old')}),final('Could not apply stale edit'),final()]);
    await t.runtime.submit(t.chat.id,'Change it'); await t.runtime.wait(t.chat.id);
    const approval = t.store.approvals(t.chat.id)[0];t.change();
    await t.runtime.decide(approval.id,'approve');await t.runtime.wait(t.chat.id);
    expect(t.executed).toEqual([]);expect(t.store.getApproval(approval.id).status).toBe('stale');
  });
  it('enforces plan-only and worker subagent prohibitions even if the model asks to mutate',async()=> {
    const t = setup([action('write_file',{path:'x',content:'oops',baseHash:null}),delegate(),final('A plan only')],'autonomous');
    await t.runtime.submit(t.chat.id,'/plan Build this');await t.runtime.wait(t.chat.id);
    expect(t.executed).toEqual([]);expect(t.store.approvals(t.chat.id)).toEqual([]);
    expect(t.store.chat(t.chat.id).status).toBe('idle');
  });
  it('delivers steering and discards an in-flight stale model proposal',async()=> {
    let deliver!: (value:CompletionResult)=>void;
    let entered!: ()=>void; const started = new Promise<void>(resolve=>{entered=resolve;});
    const t = setup([()=>{entered();return new Promise(resolve=>{deliver=resolve;});},final('Following the new scope')]);
    await t.runtime.submit(t.chat.id,'Original task');await started;
    await t.runtime.submit(t.chat.id,'/btw Stop changing labels');
    deliver(delegate());await t.runtime.wait(t.chat.id);
    expect(t.executed).toEqual([]);
    expect(t.store.events(t.chat.id).filter(event=>event.type==='subagent')).toEqual([]);
    expect(t.store.events(t.chat.id).filter(event=>event.type==='steering').map(event=>(event.data as {delivered:boolean}).delivered)).toEqual([false,true]);
  });
  it('recovers an uncertain action without executing it again',async()=> {
    const t = setup([final('Inspected remaining work'),final()]);
    const state: RunState = {planOnly:false,steps:1,generation:0,steering:[],frames:[
      {id:'agent',role:'agent',messages:[],repairs:0},
      {id:'coder',role:'subagent',subagentMode:'worker',messages:[],repairs:0,pending:{id:'operation',stage:'executing',action:{name:'run_shell',args:{command:'a modifying command'}}}},
    ]};
    t.store.setState(`run:${t.chat.id}`,nativeState(state)); t.store.updateChat(t.chat.id,{status:'interrupted'});
    await t.runtime.control(t.chat.id,'resume'); await t.runtime.wait(t.chat.id);
    expect(t.executed).toEqual([]);
    expect(t.store.messages(t.chat.id).some(message=>message.role==='tool' && message.content.includes('NOT been rerun'))).toBe(true);
    expect(t.store.chat(t.chat.id).status).toBe('idle');
  });
  it('can resume a persisted pending approval in a new runtime',async()=> {
    const t = setup([delegate(),action('write_file',{path:'x',content:'new',baseHash:null}),final(),final()]);
    const read = t.tools.read;
    t.tools.read = async (root,path)=>path === 'x' ? {path,content:'',hash:null} : read(root,path);
    await t.runtime.submit(t.chat.id,'Build');await t.runtime.wait(t.chat.id);await t.runtime.close();
    const next = new Runtime(t.store,t.provider,t.tools,t.config,t.hooks);
    await next.decide(t.store.approvals(t.chat.id)[0].id,'approve');await next.wait(t.chat.id);
    expect(t.executed).toHaveLength(1);expect(t.store.chat(t.chat.id).status).toBe('idle');
  });
  it('supports multiple on-demand reviewer subagents and returns findings to the primary agent',async()=> {
    const reviewSubagent = ()=>action('spawn_subagent',{mode:'reviewer',task:'Audit verification'});
    const finding = ()=>action('submit_completion',{summary:'Missing verification'});
    const t = setup([delegate(),final(),reviewSubagent(),finding(),reviewSubagent(),finding(),final('Unresolved verification remains')]);
    await t.runtime.submit(t.chat.id,'Build');await t.runtime.wait(t.chat.id);
    expect(t.store.chat(t.chat.id).status).toBe('idle');
    expect(t.store.events(t.chat.id).filter(event=>event.type==='subagent_completed')).toHaveLength(3);
    expect(t.store.messages(t.chat.id).at(-1)?.content).toBe('Unresolved verification remains');
  });
  it('updates step status when the primary agent revises the plan',async()=> {
    const initial = {phases:[{id:'phase',title:'Build',steps:[{id:'step',title:'Implement',status:'pending' as const}]}]};
    const updated = {phases:[{id:'phase',title:'Build',steps:[{id:'step',title:'Implement',status:'done' as const}]}]};
    const t = setup([action('set_plan',updated),final('Work completed')]);
    t.store.revisePlan(t.chat.id,initial);
    await t.runtime.submit(t.chat.id,'Build it');await t.runtime.wait(t.chat.id);
    expect(t.store.plan(t.chat.id).phases[0].steps[0].status).toBe('done');
    expect(t.store.chat(t.chat.id).status).toBe('idle');
  });
  it('notifies active agents of manual file edits and invalidates pending approvals',async()=> {
    const t = setup([delegate(),action('write_file',{path:'label.txt',content:'new',baseHash:hash('old')}),final('Preserved manual edit'),final()]);
    await t.runtime.submit(t.chat.id,'Build it');await t.runtime.wait(t.chat.id);
    const approval = t.store.approvals(t.chat.id)[0];
    t.runtime.notifyFileChange(t.chat.projectId,'label.txt','editor');
    expect(t.store.getApproval(approval.id).status).toBe('stale');
    await t.runtime.wait(t.chat.id);
    expect(t.executed).toEqual([]);
    expect(t.store.chat(t.chat.id).status).toBe('idle');
    expect(t.store.events(t.chat.id).some(event=>event.type==='steering')).toBe(true);
  });
});
