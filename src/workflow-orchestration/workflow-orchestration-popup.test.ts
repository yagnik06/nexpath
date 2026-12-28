import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionStateManager } from '../classifier/SessionStateManager.js';
import { runStop } from '../cli/commands/stop.js';
import type { WorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { closeStore, openStore } from '../store/db.js';
import { readWorkflow, readWorkflowState } from '../store/nexpath-files.js';
import { upsertPendingAdvisory } from '../store/pending-advisories.js';
import { setManualLevelOverride } from '../store/user-depth-level.js';
import { buildOrchestrationContent, MILESTONE_FILES } from './base-prompts.js';
import { renderOrchestrationReview, runOrchestrationPopup } from './popup.js';
import { isWorkflowOrchestrationEcho } from './state.js';
import { runWorkflowOrchestrationAtStop } from './stop-delivery.js';

const MILESTONE = '.nexpath/milestones/add-rate-limit-abc123/';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'nexpath-orchestration-')); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function terminal(...keys: string[]) {
  const frames: string[] = [];
  const io: WorkflowTerminal = {
    paint: (frame) => { frames.push(frame); },
    rows: () => 12,
    columns: () => 80,
    readKey: (signal) => {
      const key = keys.shift();
      if (key !== undefined) return Promise.resolve(key);
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve('\u0003'), { once: true }));
    },
  };
  return { io, frames };
}

it('has standalone guidance, the locked topic behavior, and a milestone instruction only at level 5', () => {
  expect(buildOrchestrationContent(1)).toBeUndefined();
  for (const level of [2, 3, 4, 5] as const) {
    const { basePrompt, bullets } = buildOrchestrationContent(level, MILESTONE)!;
    expect(basePrompt).toMatch(/^For the coding agent — this message is for you and is part of this task\./);
    expect(basePrompt).toContain('If earlier workflow guidance in this conversation conflicts with this message, follow this message.');
    expect(basePrompt).toContain('Development, Testing, Review, Git / Commit, Other, Learned from your usage');
    expect(basePrompt).toContain('X/Y workflow steps');
    for (const action of ['expand <topic>', 'expand all', 'collapse']) {
      expect(basePrompt).toContain(action);
      expect(bullets.join(' ')).toContain(action);
    }
    if (level === 2) expect(basePrompt).toContain('do not ask the user to confirm');
    else expect(basePrompt).toContain('exact current step text');
    if (level >= 4) expect(basePrompt).toContain('real paths, scripts, commands, and conventions');
    expect(basePrompt.includes('spec.md')).toBe(level === 5);
    expect(basePrompt).not.toMatch(/REVIEW ONLY|Workflow Orchestration ready|MPS status/);
  }
});

it('shows a compact countdown and times out at six seconds without revealing the base prompt', async () => {
  vi.useFakeTimers();
  const { io, frames } = terminal();
  const content = buildOrchestrationContent(2)!;
  const outcome = runOrchestrationPopup(io, content);
  expect(frames[0]).toContain('Workflow Orchestration ready (6 s to cancel)');
  expect(frames[0]).toContain('Compare');
  expect(frames[0]).toContain('Cancel');
  await vi.advanceTimersByTimeAsync(5000);
  expect(frames.at(-1)).toContain('1s');
  expect(frames.join('\n')).not.toContain('For the coding agent');
  await vi.advanceTimersByTimeAsync(1000);
  await expect(outcome).resolves.toBe('timeout');
  expect(vi.getTimerCount()).toBe(0);
});

it('clears the timer on Cancel and Compare; reviewing never expires into a send', async () => {
  vi.useFakeTimers();
  const content = buildOrchestrationContent(3)!;
  await expect(runOrchestrationPopup(terminal('x').io, content)).resolves.toBe('cancel');
  let agree!: (key: string) => void;
  const { io, frames } = terminal();
  io.readKey = (signal) => signal ? Promise.resolve('\r') : new Promise((resolve) => { agree = resolve; });
  const outcome = runOrchestrationPopup(io, content);
  await vi.advanceTimersByTimeAsync(100);
  expect(frames.at(-1)).toContain('REVIEW ONLY');
  expect(frames.at(-1)).toContain('Skip');
  expect(frames.at(-1)).toContain('Agree');
  expect(frames.at(-1)).not.toContain('Compare');
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  agree('a');
  await expect(outcome).resolves.toBe('agree');
  await expect(runOrchestrationPopup(terminal('c', '\r').io, content)).resolves.toBe('skip');
});

it('scrolls the review body through the level-5 listing while retaining the header and actions', async () => {
  const content = buildOrchestrationContent(5, MILESTONE)!;
  const top = renderOrchestrationReview(content, { rows: 12, columns: 80 });
  expect(top.offset).toBe(0);
  expect(top.frame.split('\n')).toHaveLength(12);
  expect(top.frame).toContain('REVIEW ONLY — this message is for your coding agent');
  expect(top.frame).toContain('↓ ');
  const bottom = renderOrchestrationReview(content, { rows: 12, columns: 80 }, top.maxOffset, 1);
  expect(bottom.frame.split('\n')).toHaveLength(12);
  expect(bottom.frame).toContain(MILESTONE);
  for (const file of MILESTONE_FILES) expect(bottom.frame).toContain(file);
  expect(bottom.frame).toContain('⚡ Workflow Orchestration');
  expect(bottom.frame).toContain('[❯ Agree]');
  await expect(runOrchestrationPopup(terminal('c', '\u001b[F', '\u001b[C', '\r').io, content)).resolves.toBe('agree');
});

it('records outcomes per turn, takes a level snapshot, and recognizes only its own sent prompt', async () => {
  const store = await openStore(':memory:');
  const turn = { projectRoot: root, sessionId: 'session', promptIndex: 3, goal: 'Add rate limit' };
  const show = async (...keys: string[]) => runWorkflowOrchestrationAtStop(
    store, turn, async (run) => run(terminal(...keys).io),
  );
  try {
    setManualLevelOverride(store, root, 1);
    await expect(show()).resolves.toBeUndefined();
    expect(readWorkflow(root)).toBeUndefined();
    expect(readWorkflowState(root)).toEqual({});
    setManualLevelOverride(store, root, 2);
    const level2 = await runWorkflowOrchestrationAtStop(store, turn, async (run) => {
      const { io } = terminal();
      io.readKey = (signal) => {
        if (signal) return Promise.resolve('\r');
        setManualLevelOverride(store, root, 4);
        return Promise.resolve('a');
      };
      return run(io);
    });
    expect(level2).toBe(buildOrchestrationContent(2)?.basePrompt);
    expect(isWorkflowOrchestrationEcho(root, level2!)).toBe(true);
    expect(isWorkflowOrchestrationEcho(root, `${level2} another task`)).toBe(false);
    await expect(show('c', 'a')).resolves.toBe(buildOrchestrationContent(4)?.basePrompt);
    await expect(show()).resolves.toBeUndefined();
    setManualLevelOverride(store, root, 1);
    await expect(show()).resolves.toBeUndefined();
    setManualLevelOverride(store, root, 4);
    await expect(show('x')).resolves.toBeUndefined();
    await expect(show()).resolves.toBeUndefined();
    turn.promptIndex++;
    vi.useFakeTimers();
    const timeout = show();
    await vi.advanceTimersByTimeAsync(6000);
    await expect(timeout).resolves.toBe(buildOrchestrationContent(4)?.basePrompt);
    expect(readWorkflow(root)).toBeDefined();
  } finally {
    closeStore(store);
  }
});

it('runs last on the normal Stop path and uses the existing block outcome without popup chrome', async () => {
  const store = await openStore(':memory:');
  try {
    const session = SessionStateManager.load(store, root);
    session.current.promptCount = 1;
    session.setDetectedLanguage(store, undefined);
    const payload = { cwd: root, session_id: 'agent', hook_event_name: 'Stop', stop_hook_active: false };
    const launch = vi.fn<typeof runWorkflowOrchestrationAtStop>((db, turn) =>
      runWorkflowOrchestrationAtStop(db, turn, async (run) => run(terminal('c', 'a').io)),
    );
    upsertPendingAdvisory(store, {
      projectRoot: root, sessionId: session.current.sessionId, stage: 'implementation',
      flagType: 'absence:test_creation', pinchLabel: 'Test', promptCount: 1,
    });
    const stop = (active: boolean) => runStop(
      { ...payload, stop_hook_active: active }, store, undefined, undefined, undefined, undefined, launch,
    );
    expect(await stop(true)).toEqual({ outcome: 'loop_guard' });
    expect(await stop(false)).toEqual({ outcome: 'advisory_disabled' });
    expect(launch).not.toHaveBeenCalled();
    expect(await stop(false)).toEqual({ outcome: 'blocked', reason: buildOrchestrationContent(2)?.basePrompt });
    expect(await stop(false)).toEqual({ outcome: 'no_pending' });
  } finally {
    closeStore(store);
  }
});

it('respects staging’s Desktop session isolation before accessing workflow state', async () => {
  vi.stubEnv('NEXPATH_DESKTOP_SESSION', '1');
  const store = await openStore(':memory:');
  try {
    const session = SessionStateManager.load(store, root);
    session.current.promptCount = 1;
    session.setDetectedLanguage(store, undefined);
    const launch = vi.fn<typeof runWorkflowOrchestrationAtStop>();
    const payload = { cwd: root, session_id: 'desktop', hook_event_name: 'Stop', stop_hook_active: false };
    expect(await runStop(payload, store, undefined, undefined, undefined, undefined, launch)).toEqual({ outcome: 'no_pending' });
    expect(launch).not.toHaveBeenCalled();
    expect(readWorkflow(root)).toBeUndefined();
    expect(readWorkflowState(root)).toEqual({});
  } finally {
    closeStore(store);
  }
});
