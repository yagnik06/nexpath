import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { closeStore, openStore } from '../store/db.js';
import { setManualLevelOverride } from '../store/user-depth-level.js';
import {
  EMPTY_TOOL_ACTIVITY,
  evaluateWorkflowTransition,
  WORKFLOW_POPUP_COOLDOWN_TURNS,
  type TurnToolActivity,
} from './context.js';
import { DEFAULT_TASK_STATE, getTaskState } from './state.js';
import { runWorkflowOrchestrationAtStop } from './stop-delivery.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'nexpath-transitions-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const EDIT: TurnToolActivity = { ...EMPTY_TOOL_ACTIVITY, hasTools: true, sourceEdited: true };
const TEST_RUN: TurnToolActivity = { ...EMPTY_TOOL_ACTIVITY, hasTools: true, testRan: true };
const READ_ONLY: TurnToolActivity = { ...EMPTY_TOOL_ACTIVITY, hasTools: true, readOnly: true };

function writeTranscript(name: string, tools: Array<{ name: string; input: Record<string, unknown> }>): string {
  const path = join(root, name);
  writeFileSync(path, [
    JSON.stringify({ type: 'user', message: { content: 'turn' } }),
    JSON.stringify({ type: 'assistant', message: { content: tools.map((t) => ({ type: 'tool_use', ...t })) } }),
  ].join('\n') + '\n');
  return path;
}

function terminal(...keys: string[]) {
  const frames: string[] = [];
  const io: WorkflowTerminal = {
    paint: (frame) => { frames.push(frame); },
    rows: () => 24,
    columns: () => 90,
    readKey: (signal) => {
      const key = keys.shift();
      if (key !== undefined) return Promise.resolve(key);
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve('\u0003'), { once: true }));
    },
  };
  return { io, frames };
}

describe('evaluateWorkflowTransition — multi-turn scenarios', () => {
  it('stays silent on prompt #1 greeting, vague brainstorming, and Q&A', () => {
    const r1 = evaluateWorkflowTransition({
      root, promptIndex: 1, promptText: 'hi, thinking about adding login',
      level: 2, prevTask: DEFAULT_TASK_STATE, currentStage: 'idea', stageConfidence: 0.9, activity: EMPTY_TOOL_ACTIVITY,
    });
    expect(r1.show).toBe(false);
    expect(r1.nextTask.phase).toBe('exploring');

    const r2 = evaluateWorkflowTransition({
      root, promptIndex: 2, promptText: 'what does src/auth.ts do?',
      level: 3, prevTask: r1.nextTask, currentStage: 'implementation', stageConfidence: 0.85, activity: READ_ONLY,
    });
    expect(r2.show).toBe(false);
    expect(r2.nextTask.phase).toBe('exploring');
  });

  it('replays a full chat with bounce-back, sticky Read turn, cooldown, and L2 vs L3 testing shift', async () => {
    const store = await openStore(':memory:');
    try {
      const readTx = writeTranscript('read.jsonl', [{ name: 'Read', input: { file_path: 'src/login.ts' } }]);
      const editTx = writeTranscript('edit.jsonl', [{ name: 'Edit', input: { file_path: 'src/login.ts' } }]);
      const testTx = writeTranscript('test.jsonl', [{ name: 'Bash', input: { command: 'npx vitest run' } }]);
      const call = (promptIndex: number, goal: string, transcriptPath: string, stage: 'idea' | 'implementation' | 'review_testing', keys: string[] = ['c', 'a']) =>
        runWorkflowOrchestrationAtStop(store, {
          projectRoot: root, sessionId: 'chat-1', promptIndex, goal,
          transcriptPath, currentStage: stage, stageConfidence: 0.9,
        }, async (run) => run(terminal(...keys).io));

      // Level 3 full journey
      setManualLevelOverride(store, root, 3);
      // Turn 1: greeting → silent
      expect(await call(1, 'hey, thinking about email login', readTx, 'idea')).toBeUndefined();
      // Turn 2: real build → shows once (task_start)
      expect(await call(2, 'ok build email login', editTx, 'implementation')).toContain('exact current step text');
      // Turn 3: follow-up tweak → silent (already_shown)
      expect(await call(3, 'make button blue', editTx, 'implementation')).toBeUndefined();
      // Turn 4: single Read turn mid-coding keeps phase sticky (`building`)
      expect(await call(4, 'check the helper function', readTx, 'implementation')).toBeUndefined();
      expect(getTaskState(root, 'chat-1').phase).toBe('building');
      // Turn 5: bounce-back to planning → silently shifts to `exploring`
      expect(await call(5, "wait don't edit code, let's rethink the schema", readTx, 'idea')).toBeUndefined();
      expect(getTaskState(root, 'chat-1').phase).toBe('exploring');
      // Turn 6: resume same task coding → silent (`shownForTask` still true)
      expect(await call(6, 'schema looks good, continue coding', editTx, 'implementation')).toBeUndefined();
      // Turn 7: shift to testing (cooldown passed: 7 - 2 >= 2) → shows!
      expect(await call(7, 'now write and run tests', testTx, 'review_testing')).toBeDefined();
      expect(getTaskState(root, 'chat-1').shownForPhase).toBe('testing');
      // Turn 8: another test run → silent (`already_shown`)
      expect(await call(8, 're-run the tests', testTx, 'review_testing')).toBeUndefined();

      // Level 2 never shows the testing phase shift popup
      setManualLevelOverride(store, root, 2);
      const l2Call = (promptIndex: number, goal: string, transcriptPath: string, stage: 'implementation' | 'review_testing') =>
        runWorkflowOrchestrationAtStop(store, {
          projectRoot: root, sessionId: 'chat-l2', promptIndex, goal,
          transcriptPath, currentStage: stage, stageConfidence: 0.9,
        }, async (run) => run(terminal('c', 'a').io));

      expect(await l2Call(1, 'build login', editTx, 'implementation')).toContain('visibility only');
      expect(await l2Call(5, 'run tests now', testTx, 'review_testing')).toBeUndefined();
    } finally {
      closeStore(store);
    }
  });

  it('mutes after vibe coder skips/cancels and resets on a new task or taskShifted', async () => {
    const store = await openStore(':memory:');
    try {
      setManualLevelOverride(store, root, 2);
      const editTx = writeTranscript('vibe.jsonl', [{ name: 'Edit', input: { file_path: 'src/app.ts' } }]);
      const run = (promptIndex: number, goal: string, keys: string[], taskShifted?: boolean) =>
        runWorkflowOrchestrationAtStop(store, {
          projectRoot: root, sessionId: 'vibe', promptIndex, goal,
          transcriptPath: editTx, currentStage: 'implementation', stageConfidence: 0.9, taskShifted,
        }, async (open) => open(terminal(...keys).io));

      // User cancels on first build popup
      expect(await run(1, 'build landing page', ['x'])).toBeUndefined();
      expect(getTaskState(root, 'vibe').mutedUntilNewTask).toBe(true);
      // Next 3 coding turns stay completely silent
      expect(await run(2, 'add hero image', ['c', 'a'])).toBeUndefined();
      expect(await run(3, 'fix spacing', ['c', 'a'])).toBeUndefined();
      expect(await run(4, 'tweak font', ['c', 'a'])).toBeUndefined();
      // New task via phrase resets mute and shows again
      expect(await run(5, 'nice! now build checkout flow', ['c', 'a'])).toBeDefined();
      expect(getTaskState(root, 'vibe').mutedUntilNewTask).toBe(false);

      // Cancel again, then future taskShifted signal resets mute too
      expect(await run(6, 'next feature: admin panel', ['x'])).toBeUndefined();
      expect(await run(7, 'tweak table', ['c', 'a'])).toBeUndefined();
      expect(await run(8, 'completely unrelated refactor', ['c', 'a'], true)).toBeDefined();
    } finally {
      closeStore(store);
    }
  });

  it('requires 2 consecutive turns agreeing when no transcript tool activity exists (non-Claude)', () => {
    const t1 = evaluateWorkflowTransition({
      root, promptIndex: 1, promptText: 'build login page',
      level: 3, prevTask: DEFAULT_TASK_STATE, currentStage: 'implementation', stageConfidence: 0.9, activity: EMPTY_TOOL_ACTIVITY,
    });
    expect(t1.show).toBe(false);
    expect(t1.reason).toBe('waiting_confirmation');
    expect(t1.nextTask.pendingStage).toBe('building');

    const t2 = evaluateWorkflowTransition({
      root, promptIndex: 2, promptText: 'add password hashing too',
      level: 3, prevTask: t1.nextTask, currentStage: 'implementation', stageConfidence: 0.9, activity: EMPTY_TOOL_ACTIVITY,
    });
    expect(t2.show).toBe(true);
    expect(t2.reason).toBe('task_start');
    expect(t2.nextTask.phase).toBe('building');
  });

  it('never fires blindly when classifier is degraded and no tool edits happened', () => {
    const degraded = evaluateWorkflowTransition({
      root, promptIndex: 2, promptText: 'continue working',
      level: 3, prevTask: DEFAULT_TASK_STATE, currentStage: 'implementation', stageConfidence: 0.95,
      lastStageDegraded: true, activity: EMPTY_TOOL_ACTIVITY,
    });
    expect(degraded.show).toBe(false);
    expect(degraded.reason).toBe('degraded');

    // Real source edit still triggers even during an LLM outage
    const withRealEdit = evaluateWorkflowTransition({
      root, promptIndex: 2, promptText: 'implement login',
      level: 3, prevTask: DEFAULT_TASK_STATE, currentStage: 'implementation', stageConfidence: 0.3,
      lastStageDegraded: true, activity: EDIT,
    });
    expect(withRealEdit.show).toBe(true);
    expect(withRealEdit.reason).toBe('task_start');
  });

  it('enforces cooldown on rapid building -> testing shift but lets conflict & level change bypass', () => {
    const shownAtTurn2 = {
      phase: 'building' as const,
      shownForTask: true,
      shownForPhase: 'building' as const,
      mutedUntilNewTask: false,
      lastPopupPromptIndex: 2,
      lastShownLevel: 3 as const,
    };
    // Turn 3 is inside 2-turn cooldown (3 - 2 < 2)
    const blocked = evaluateWorkflowTransition({
      root, promptIndex: 3, promptText: 'run vitest',
      level: 3, prevTask: shownAtTurn2, currentStage: 'review_testing', stageConfidence: 0.9, activity: TEST_RUN,
    });
    expect(blocked.show).toBe(false);
    expect(blocked.reason).toBe('cooldown');

    // Turn 2 + cooldown clears cooldown
    const allowed = evaluateWorkflowTransition({
      root, promptIndex: 2 + WORKFLOW_POPUP_COOLDOWN_TURNS, promptText: 'run vitest',
      level: 3, prevTask: shownAtTurn2, currentStage: 'review_testing', stageConfidence: 0.9, activity: TEST_RUN,
    });
    expect(allowed.show).toBe(true);
    expect(allowed.reason).toBe('phase_shift');

    // Conflict bypasses cooldown and mute
    const conflict = evaluateWorkflowTransition({
      root, promptIndex: 3, promptText: "don't edit code, just explain",
      level: 3, prevTask: { ...shownAtTurn2, mutedUntilNewTask: true }, currentStage: 'idea', stageConfidence: 0.9, activity: EDIT,
    });
    expect(conflict.show).toBe(true);
    expect(conflict.reason).toBe('conflict');

    // Level change bypasses cooldown and mute
    const levelChange = evaluateWorkflowTransition({
      root, promptIndex: 3, promptText: 'keep implementing',
      level: 4, prevTask: { ...shownAtTurn2, mutedUntilNewTask: true }, currentStage: 'implementation', stageConfidence: 0.9, activity: EDIT,
    });
    expect(levelChange.show).toBe(true);
    expect(levelChange.reason).toBe('level_change');
  });

  it('surfaces deferred Level 5 planning milestone once, then keeps follow-up questions quiet', () => {
    const milestonePath = '.nexpath/milestones/auth-ms1/';
    mkdirSync(join(root, milestonePath), { recursive: true });
    const first = evaluateWorkflowTransition({
      root, promptIndex: 2, promptText: 'What will we test?',
      level: 5, prevTask: DEFAULT_TASK_STATE, currentStage: 'idea', stageConfidence: 0.8,
      activity: EMPTY_TOOL_ACTIVITY, milestone: { path: milestonePath, phase: 'planning' },
    });
    expect(first.show).toBe(true);
    expect(first.reason).toBe('explicit_command');

    const followUp = evaluateWorkflowTransition({
      root, promptIndex: 3, promptText: 'Any edge cases?',
      level: 5, prevTask: { ...first.nextTask, lastPopupPromptIndex: 2, lastShownLevel: 5 },
      currentStage: 'idea', stageConfidence: 0.8, activity: EMPTY_TOOL_ACTIVITY,
      milestone: { path: milestonePath, phase: 'planning' },
    });
    expect(followUp.show).toBe(false);
    expect(followUp.reason).toBe('silent_phase');
  });

  it('supports headless prepare/commit via index barrel with activity override (no JSONL, no terminal)', async () => {
    const api = await import('./index.js');
    const store = await openStore(':memory:');
    try {
      setManualLevelOverride(store, root, 3);
      const turn = {
        projectRoot: root,
        sessionId: 'desktop-s1',
        promptIndex: 1,
        goal: 'build login page',
        currentStage: 'implementation' as const,
        stageConfidence: 0.9,
        lastStageDegraded: false,
        activity: EDIT,
      };
      const prepared = api.evaluateWorkflowTurn(store, turn);
      expect(prepared.status).toBe('ready');
      if (prepared.status !== 'ready') return;

      // Releasing without outcome does not charge shown/muted state.
      expect(api.commitWorkflowOffer(turn, prepared)).toBeUndefined();
      expect(api.getTaskState(root, 'desktop-s1').shownForTask).toBe(false);

      // Re-prepare and commit agree.
      const prepared2 = api.evaluateWorkflowTurn(store, turn);
      expect(prepared2.status).toBe('ready');
      if (prepared2.status !== 'ready') return;
      const sent = api.commitWorkflowOffer(turn, prepared2, 'agree');
      expect(sent).toBe(prepared2.content.basePrompt);
      expect(api.getTaskState(root, 'desktop-s1').shownForTask).toBe(true);
      expect(api.isWorkflowOrchestrationEcho(root, sent!)).toBe(true);

      // Level selector & workflow editor helpers re-exported from the same barrel.
      api.setManualLevelOverride(store, root, 4);
      expect(api.effectiveWorkflowLevel(api.getUserDepthLevel(store, root))).toBe(4);
      api.setManualLevelOverride(store, root, null);
      expect(api.effectiveWorkflowLevel(api.getUserDepthLevel(store, root))).toBe(api.COLD_START_LEVEL);

      const custom = api.emptyWorkflow();
      custom[0].steps.push('Read relevant code first');
      api.saveProjectWorkflow(store, root, custom);
      const saved = api.getProjectWorkflow(store, root);
      expect(saved.source).toBe('custom');
      expect(saved.sections[0].steps).toEqual(['Read relevant code first']);
      api.saveProjectWorkflow(store, root, api.emptyWorkflow());
      expect(api.getProjectWorkflow(store, root).source).toBe('default');
    } finally {
      closeStore(store);
    }
  });
});
