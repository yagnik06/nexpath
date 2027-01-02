import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionStateManager } from '../classifier/SessionStateManager.js';
import { runStop } from '../cli/commands/stop.js';
import type { WorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { closeStore, openStore } from '../store/db.js';
import { readWorkflow, readWorkflowState } from '../store/nexpath-files.js';
import { upsertPendingAdvisory } from '../store/pending-advisories.js';
import { effectiveWorkflowLevel, getUserDepthLevel, setManualLevelOverride } from '../store/user-depth-level.js';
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
    const { basePrompt } = buildOrchestrationContent(level, MILESTONE)!;
    expect(basePrompt).toMatch(/^For the coding agent — this message is for you and is part of this task\./);
    expect(basePrompt).toContain('If earlier workflow guidance in this conversation conflicts with this message, follow this message.');
    expect(basePrompt).toContain('Development, Testing, Review, Git / Commit, Other, Learned from your usage');
    expect(basePrompt).toContain('X/Y workflow steps');
    for (const action of ['expand <topic>', 'expand all', 'collapse']) {
      expect(basePrompt).toContain(action);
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
  const editTranscript = join(root, 'edit.jsonl');
  writeFileSync(editTranscript, [
    JSON.stringify({ type: 'user', message: { content: 'Add rate limit' } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/rate-limit.ts' } }] } }),
  ].join('\n') + '\n');
  const turn = {
    projectRoot: root, sessionId: 'session', promptIndex: 3, goal: 'Add rate limit',
    transcriptPath: editTranscript, currentStage: 'implementation' as const, stageConfidence: 0.9,
  };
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
    turn.goal = 'nice! now build password reset';
    vi.useFakeTimers();
    const timeout = show();
    await vi.advanceTimersByTimeAsync(6000);
    await expect(timeout).resolves.toBe(buildOrchestrationContent(4)?.basePrompt);
    expect(readWorkflow(root)).toBeDefined();
  } finally {
    closeStore(store);
  }
});

it('keeps Level 5 across two milestones in one chat and separates planning from implementation', async () => {
  const dbPath = join(root, 'store.db');
  let store = await openStore(dbPath);
  const turn = {
    projectRoot: root, sessionId: 'same-chat', promptIndex: 0, captureSessionId: 'first-capture',
  };
  const show = (goal: string, ...keys: string[]) => {
    turn.promptIndex++;
    return runWorkflowOrchestrationAtStop(store, { ...turn, goal },
      async (run) => run(terminal(...(keys.length ? keys : ['c', 'a'])).io));
  };
  const pathFrom = (prompt: string | undefined) =>
    prompt!.match(/`(\.nexpath\/milestones\/[^`]+)`/)![1];
  const documents = ['spec.md', 'implementation.md', 'test-plan.md'];
  const writeAgentDocuments = (path: string, text: string) => {
    mkdirSync(join(root, path), { recursive: true });
    for (const file of documents) writeFileSync(join(root, path, file), `${text}: ${file}`);
  };
  const source = join(root, 'greet.js');
  writeFileSync(source, 'export const greet = () => "Hello";\n');
  try {
    setManualLevelOverride(store, root, 5);
    await expect(show('A discarded implicit draft', 'x')).resolves.toBeUndefined();
    const first = await show('start milestone: First greeting');
    const firstPath = pathFrom(first);
    expect(firstPath).toContain('first-greeting-');
    expect(first).toContain('This milestone is in planning only.');
    expect(existsSync(join(root, firstPath))).toBe(false);
    // Normal follow-up questions during planning stay silent (no duplicate popup spam).
    expect(await show('What will we test?')).toBeUndefined();
    expect(await show('implement milestone')).toContain('missing one or more required documents');
    expect(await show('finish milestone')).toContain('This milestone is still in planning');
    expect(pathFrom(await show('start milestone: Too early'))).toBe(firstPath);

    // The coding agent owns these writes. Simulate its planning and then the verified first implementation.
    writeAgentDocuments(firstPath, 'first');
    expect(await show('implement milestone')).toContain('The user asked to implement this milestone.');
    const implementedSource = 'export const greet = () => "Hello, guest!";\n';
    writeFileSync(source, implementedSource);
    expect(await show('finish milestone')).toContain('is finished');
    // Follow-up questions after finish stay silent.
    expect(await show('What just finished?')).toBeUndefined();

    closeStore(store);
    store = await openStore(dbPath);
    turn.captureSessionId = 'new-capture-same-chat';
    turn.promptIndex = 0;
    const second = await show('start milestone: Add welcome\nPlan only; do not edit application code.');
    const secondPath = pathFrom(second);
    expect(secondPath).toContain('add-welcome-');
    expect(secondPath).not.toBe(firstPath);
    expect(second).toContain('Do not edit application code');
    expect(second).toContain('wait for the user to say `implement milestone`');
    expect(existsSync(join(root, secondPath))).toBe(false);
    writeAgentDocuments(secondPath, 'second');

    const followUp = await show('Expand Testing', 'c', 'a');
    expect(followUp).toBeUndefined();
    expect(effectiveWorkflowLevel(getUserDepthLevel(store, root))).toBe(5);
    expect(readFileSync(source, 'utf8')).toBe(implementedSource);
    expect(readdirSync(join(root, secondPath)).sort()).toEqual([...documents].sort());
    for (const file of documents) expect(readFileSync(join(root, firstPath, file), 'utf8')).toBe(`first: ${file}`);
  } finally {
    closeStore(store);
  }
});

it('runs last on the normal Stop path and uses the existing block outcome without popup chrome', async () => {
  const store = await openStore(':memory:');
  try {
    const session = SessionStateManager.load(store, root);
    session.current.promptCount = 1;
    session.current.currentStage = 'implementation';
    session.current.stageConfidence = 0.9;
    session.setDetectedLanguage(store, undefined);
    const editTranscript = join(root, 'stop-edit.jsonl');
    writeFileSync(editTranscript, [
      JSON.stringify({ type: 'user', message: { content: 'implement login' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/login.ts' } }] } }),
    ].join('\n') + '\n');
    const payload = { cwd: root, session_id: 'agent', hook_event_name: 'Stop', stop_hook_active: false, transcript_path: editTranscript };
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

it('remembers an explicit Level 5 start when a higher-priority Stop outcome defers the popup', async () => {
  const store = await openStore(':memory:');
  try {
    setManualLevelOverride(store, root, 5);
    const session = SessionStateManager.load(store, root);
    function capture(text: string): void {
      const index = ++session.current.promptCount;
      session.current.promptHistory.push({ index, text, capturedAt: Date.now(), classifiedStage: null, confidence: null });
      session.setDetectedLanguage(store, undefined);
    }
    capture('start milestone: Preserve this goal');
    upsertPendingAdvisory(store, {
      projectRoot: root, sessionId: session.current.sessionId, stage: 'implementation',
      flagType: 'absence:test_creation', pinchLabel: 'Test', promptCount: 1,
    });
    const launch = vi.fn<typeof runWorkflowOrchestrationAtStop>((db, turn) =>
      runWorkflowOrchestrationAtStop(db, turn, async (run) => run(terminal('c', 'a').io)),
    );
    const payload = { cwd: root, session_id: 'agent', hook_event_name: 'Stop', stop_hook_active: false };
    const stop = () => runStop(payload, store, undefined, undefined, undefined, undefined, launch);
    expect(await stop()).toEqual({ outcome: 'advisory_disabled' });
    expect(launch).not.toHaveBeenCalled();

    capture('Expand Testing');
    expect(await stop()).toEqual({
      outcome: 'blocked', reason: expect.stringContaining('.nexpath/milestones/preserve-this-goal-'),
    });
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
