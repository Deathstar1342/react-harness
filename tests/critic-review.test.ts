import { afterEach, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RunState } from '../server/runtime.js';
import { call, complete, orchestrationFixture, stateOf, testResult } from './orchestration-fixture.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(boundary?: () => void | Promise<void>) {
  const test = await orchestrationFixture(1, true, boundary);
  cleanup.push(test.close);
  return test;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const state = (test: Fixture) => test.store.getState<RunState>('run:' + test.chat.id, null!);
const step = (test: Fixture) => test.store.plan(test.chat.id).phases[0].steps[0];
const read = () => call('read_file', { path: 'result.txt' });
const verification = () => call('run_tests', { command: 'fixture verification command', reportPath: 'report.xml' });

it('runs a worker subagent with file mutations and test verification, returning recorded evidence event IDs to the primary agent', async () => {
  const test = await fixture(() => {});
  await test.seed('result.txt', 'original-line\n');
  const result = testResult('passed');
  (result.data as { testReport: { tests: unknown[] } }).testReport.tests.push({ name: 'Other platform', status: 'skipped' });
  test.commandResults.push(result);
  test.replies.push(
    test.delegate(),
    async () => {
      const original = await test.tools.read(test.root, 'result.txt');
      return call('write_file', { path: 'result.txt', baseHash: original.hash, content: 'final-line\n' });
    },
    verification(),
    call('submit_completion', { summary: 'Implemented final-line and ran tests.' }),
    input => {
      expect(stateOf(input).role).toBe('agent');
      const joined = JSON.stringify(input.messages);
      expect(joined).toContain('Implemented final-line and ran tests.');
      expect(joined).toContain('Recorded tool event IDs:');
      return complete();
    },
  );
  await test.run();
  expect(test.executed.map(item => item.name)).toEqual(['write_file', 'run_tests']);
  expect(step(test).status).toBe('done');
  const completed = test.store.events(test.chat.id).filter(e => e.type === 'subagent_completed');
  expect(completed).toHaveLength(1);
  expect((completed[0].data as { evidenceEventIds: number[] }).evidenceEventIds).toHaveLength(2);
});

it('enforces read-only boundaries for reviewer and explore subagents while allowing inspection and submit_completion', async () => {
  const test = await fixture();
  await test.seed('result.txt', 'In-scope fixture text\n');
  test.replies.push(
    call('spawn_subagent', { mode: 'reviewer', task: 'Audit result.txt', paths: ['result.txt'] }),
    input => {
      expect(stateOf(input)).toMatchObject({ role: 'subagent', subagentMode: 'reviewer' });
      const toolNames = input.tools?.map(t => t.function.name) ?? [];
      expect(toolNames).toContain('read_file');
      expect(toolNames).toContain('submit_completion');
      expect(toolNames).not.toContain('write_file');
      expect(toolNames).not.toContain('run_shell');
      return call('write_file', { path: 'result.txt', content: 'Unauthorized write', baseHash: null });
    },
    read(),
    call('submit_completion', { summary: 'Audit clean: no issues found.' }),
    call('spawn_subagent', { mode: 'explore', task: 'Explore repository files' }),
    call('list_files', {}),
    call('submit_completion', { summary: 'Listed repository files.' }),
    complete(),
  );
  await test.run();
  expect(await readFile(path.join(test.root, 'result.txt'), 'utf8')).toBe('In-scope fixture text\n');
  expect(test.executed.map(a => a.name)).toEqual(['read_file', 'list_files']);
  const completions = test.store.events(test.chat.id).filter(e => e.type === 'subagent_completed');
  expect(completions.map(e => (e.data as { mode: string }).mode)).toEqual(['reviewer', 'explore']);
});

it('enforces both source and destination paths on worker rename_file and rejects out-of-scope moves', async () => {
  const test = await fixture();
  await test.seed('result.txt', 'move-this-line\n');
  const before = await test.tools.read(test.root, 'result.txt');
  test.replies.push(
    test.delegate(1, { paths: ['result.txt'] }),
    call('rename_file', { path: 'result.txt', destination: 'outside-scope.txt', baseHash: before.hash }),
    call('submit_completion', { summary: 'Out-of-scope move rejected as expected.' }),
    test.delegate(1, { paths: ['result.txt', 'moved.txt'] }),
    call('rename_file', { path: 'result.txt', destination: 'moved.txt', baseHash: before.hash }),
    complete(),
    complete(),
  );
  await test.run();
  expect(step(test).status).toBe('done');
  expect(await readFile(path.join(test.root, 'moved.txt'), 'utf8')).toBe('move-this-line\n');
  await expect(readFile(path.join(test.root, 'outside-scope.txt'), 'utf8')).rejects.toThrow();
});

it('rolls back subagent_completed and step progress on a SQLite COMMIT failure without replaying effects', async () => {
  const test = await fixture();
  await test.seed();
  const event = test.store.event.bind(test.store);
  const exec = test.store.db.exec.bind(test.store.db);
  let armed = false;
  let injected = false;
  vi.spyOn(test.store, 'event').mockImplementation((chatId, type, data) => {
    const value = event(chatId, type, data);
    if (type === 'subagent_completed' && !injected) armed = true;
    return value;
  });
  vi.spyOn(test.store.db, 'exec').mockImplementation(sql => {
    if (armed && sql === 'COMMIT') {
      armed = false;
      injected = true;
      throw new Error('Fixture subagent_completed COMMIT veto');
    }
    return exec(sql);
  });
  test.replies.push(
    test.delegate(),
    read(),
    complete(),
    input => {
      expect(input.messages.at(-1)?.content).toContain('Fixture subagent_completed COMMIT veto');
      expect(state(test).frames.map(frame => frame.role)).toEqual(['agent', 'subagent']);
      expect(step(test).status).toBe('in_progress');
      return { text: 'Subagent halted after COMMIT veto.', finishReason: 'stop' };
    },
    { text: 'Still halted.', finishReason: 'stop' },
    { text: 'Still halted.', finishReason: 'stop' },
  );
  await test.run();
  expect(injected).toBe(true);
  expect(test.store.events(test.chat.id).filter(e => e.type === 'subagent_completed')).toEqual([]);
  expect(test.executed).toHaveLength(1);
});

it('preserves the managed capacity refusal when the subagent schema cannot fit', async () => {
  const test = await fixture(() => {});
  test.config.contextLimits.subagent = 4096;
  await test.seed();
  test.replies.push(test.delegate());
  await test.run();
  expect(test.requests).toHaveLength(1);
  expect(step(test).status).not.toBe('done');
  expect(test.store.messages(test.chat.id).at(-1)?.content).toMatch(/context|capacity/i);
});
