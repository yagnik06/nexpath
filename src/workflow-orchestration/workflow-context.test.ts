import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { WorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { closeStore, openStore } from '../store/db.js';
import { setManualLevelOverride } from '../store/user-depth-level.js';
import {
  inspectMilestoneCompletion,
  isLikelyNewMilestonePrompt,
  isPlanOrQuestionPrompt,
  resolveWorkflowContext,
  scanTurnToolActivity,
} from './context.js';
import { finishOrchestrationOffer, beginOrchestrationOffer } from './state.js';
import { runWorkflowOrchestrationAtStop } from './stop-delivery.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'nexpath-context-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function writeTranscript(lines: unknown[]): string {
  const path = join(root, 'session.jsonl');
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return path;
}

function toolTurn(tools: Array<{ name: string; input: Record<string, unknown> }>) {
  return {
    type: 'assistant',
    message: { content: tools.map((tool) => ({ type: 'tool_use', ...tool })) },
  };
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

it('scans only the latest turn from a local transcript and omits raw text', () => {
  const path = writeTranscript([
    toolTurn([{ name: 'Edit', input: { file_path: 'src/old-turn.ts' } }]),
    { type: 'user', message: { content: 'just read the auth file' } },
    toolTurn([{ name: 'Read', input: { file_path: 'src/auth.ts' } }]),
  ]);
  expect(scanTurnToolActivity(path)).toEqual({
    hasTools: true,
    readOnly: true,
    sourceEdited: false,
    testEdited: false,
    testRan: false,
    milestoneDocEdited: false,
  });

  const editPath = writeTranscript([
    { type: 'user', message: { content: 'fix login and run tests' } },
    toolTurn([
      { name: 'Edit', input: { file_path: 'src/login.ts' } },
      { name: 'Write', input: { file_path: 'src/login.test.ts' } },
      { name: 'Bash', input: { command: 'npx vitest run src/login.test.ts' } },
      { name: 'Write', input: { file_path: '.nexpath/milestones/login-1/spec.md' } },
    ]),
  ]);
  expect(scanTurnToolActivity(editPath)).toEqual({
    hasTools: true,
    readOnly: false,
    sourceEdited: true,
    testEdited: true,
    testRan: true,
    milestoneDocEdited: true,
  });
  expect(scanTurnToolActivity(join(root, 'missing.jsonl')).hasTools).toBe(false);
});

it('suppresses pure planning, negation, Gujlish, and test-only investigation turns', () => {
  const readOnly = { hasTools: true, readOnly: true, sourceEdited: false, testEdited: false, testRan: false, milestoneDocEdited: false };
  const testOnly = { hasTools: true, readOnly: false, sourceEdited: false, testEdited: false, testRan: true, milestoneDocEdited: false };

  expect(resolveWorkflowContext({
    root, promptText: "don't write code yet, just explain OAuth",
    currentStage: 'review_testing', stageConfidence: 0.9, activity: readOnly,
  })).toEqual({ band: 'plan', conflict: false, suppressFullPrompt: true });

  expect(resolveWorkflowContext({
    root, promptText: 'ek min ruko, khali samjav aa error shu che',
    currentStage: 'review_testing', stageConfidence: 0.9, activity: readOnly,
  })).toEqual({ band: 'plan', conflict: false, suppressFullPrompt: true });

  expect(resolveWorkflowContext({
    root, promptText: 'Why is this test flaky? Reproduce it first before changing anything',
    currentStage: 'review_testing', stageConfidence: 0.9, activity: testOnly,
  })).toEqual({ band: 'plan', conflict: false, suppressFullPrompt: true });
});

it('flags plan-vs-edit conflicts without false-alarming on style constraints', () => {
  const edited = { hasTools: true, readOnly: false, sourceEdited: true, testEdited: false, testRan: false, milestoneDocEdited: false };
  const conflict = resolveWorkflowContext({
    root, promptText: 'do NOT change code yet, just propose a caching design',
    currentStage: 'idea', stageConfidence: 0.9, activity: edited,
  });
  expect(conflict.conflict).toBe(true);
  expect(conflict.suppressFullPrompt).toBe(false);
  expect(conflict.notice).toContain('Conflict detected');

  expect(isPlanOrQuestionPrompt("don't use inline Tailwind, don't touch config — just fix the button", true)).toBe(false);
  const styleConstraint = resolveWorkflowContext({
    root, promptText: "don't use inline Tailwind, don't touch config — just fix the button",
    currentStage: 'implementation', stageConfidence: 0.9, activity: edited,
  });
  expect(styleConstraint.conflict).toBe(false);
  expect(styleConstraint.band).toBe('execute');

  const planningEdit = resolveWorkflowContext({
    root, promptText: 'Expand Testing',
    currentStage: 'implementation', stageConfidence: 0.9, activity: edited,
    milestone: { path: '.nexpath/milestones/m1/', phase: 'planning' },
  });
  expect(planningEdit.conflict).toBe(true);
  expect(planningEdit.suppressFullPrompt).toBe(false);
  expect(planningEdit.notice).toContain('planning phase');
});

it('detects candidate_done milestones and emits a non-blocking new-milestone hint', () => {
  const milestonePath = '.nexpath/milestones/email-login-abc123/';
  const fullDir = join(root, milestonePath);
  mkdirSync(fullDir, { recursive: true });
  writeFileSync(join(fullDir, 'spec.md'), '# Spec\n');
  writeFileSync(join(fullDir, 'implementation.md'), '# Impl\n');
  writeFileSync(join(fullDir, 'test-plan.md'), '- [ ] login works\n');
  expect(inspectMilestoneCompletion(root, { path: milestonePath, phase: 'implementation' })).toBe('in_progress');

  writeFileSync(join(fullDir, 'test-plan.md'), '- [x] login works\n- [X] error handled\n');
  expect(inspectMilestoneCompletion(root, { path: milestonePath, phase: 'implementation' })).toBe('candidate_done');
  expect(isLikelyNewMilestonePrompt('love it! now add Google OAuth login')).toBe(true);
  expect(isLikelyNewMilestonePrompt('still broken, fix empty email')).toBe(false);

  const ctx = resolveWorkflowContext({
    root,
    promptText: 'love it! now add Google OAuth login',
    currentStage: 'implementation',
    stageConfidence: 0.9,
    activity: { hasTools: false, readOnly: false, sourceEdited: false, testEdited: false, testRan: false, milestoneDocEdited: false },
    milestone: { path: milestonePath, phase: 'implementation' },
  });
  expect(ctx.suppressFullPrompt).toBe(false);
  expect(ctx.notice).toContain('finish milestone');
  expect(ctx.notice).toContain('start milestone: <goal>');
});

it('skips the popup at stop on planning turns and surfaces conflict warnings when edited', async () => {
  const store = await openStore(':memory:');
  try {
    setManualLevelOverride(store, root, 4);
    const readTranscriptPath = writeTranscript([
      { type: 'user', message: { content: 'explain auth' } },
      toolTurn([{ name: 'Read', input: { file_path: 'src/auth.ts' } }]),
    ]);
    const suppressed = await runWorkflowOrchestrationAtStop(store, {
      projectRoot: root, sessionId: 's1', promptIndex: 1,
      goal: "don't write code yet, just explain auth",
      transcriptPath: readTranscriptPath, currentStage: 'review_testing', stageConfidence: 0.9,
    }, async (run) => run(terminal('c', 'a').io));
    expect(suppressed).toBeUndefined();

    const editTranscriptPath = writeTranscript([
      { type: 'user', message: { content: 'only explain' } },
      toolTurn([{ name: 'Edit', input: { file_path: 'src/auth.ts' } }]),
    ]);
    const { io, frames } = terminal('c', 'a');
    const conflictPrompt = await runWorkflowOrchestrationAtStop(store, {
      projectRoot: root, sessionId: 's2', promptIndex: 1,
      goal: 'only explain the bug — do not edit any source files',
      transcriptPath: editTranscriptPath, currentStage: 'review_testing', stageConfidence: 0.9,
    }, async (run) => run(io));
    expect(conflictPrompt).toContain('Conflict detected');
    expect(frames.at(-1)).toContain('Conflict detected');

    // Candidate-done milestone hint works cleanly through runWorkflowOrchestrationAtStop too.
    setManualLevelOverride(store, root, 5);
    const milestonePath = '.nexpath/milestones/login-ms1/';
    mkdirSync(join(root, milestonePath), { recursive: true });
    writeFileSync(join(root, milestonePath, 'spec.md'), '# Spec\n');
    writeFileSync(join(root, milestonePath, 'implementation.md'), '# Impl\n');
    writeFileSync(join(root, milestonePath, 'test-plan.md'), '- [x] verified\n');
    const offer = beginOrchestrationOffer(root, 's3', { promptIndex: 1 }, 5, Date.now())!;
    finishOrchestrationOffer(root, 's3', offer, 'agree', 'seed', { path: milestonePath, phase: 'implementation' });
    const hintPrompt = await runWorkflowOrchestrationAtStop(store, {
      projectRoot: root, sessionId: 's3', promptIndex: 2,
      goal: 'love it! now add Google OAuth login',
      currentStage: 'implementation', stageConfidence: 0.9,
    }, async (run) => run(terminal('c', 'a').io));
    expect(hintPrompt).toContain('finish milestone');
    expect(hintPrompt).toContain(milestonePath);
  } finally {
    closeStore(store);
  }
});
