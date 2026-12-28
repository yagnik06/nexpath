import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { showManualLearnedCard, waitForWorkflowIdle } from '../cli/shared/workflow-learned-card.js';
import { closeStore, openStore } from '../store/db.js';
import { nexpathFiles, readWorkflow } from '../store/nexpath-files.js';
import {
  LEARNER_COOLDOWN, learnedPopupDue, learnedSnoozeDuration, observeWorkflowTurn,
  pendingLearnedCandidates, readLearnerState, writeLearnerState,
} from './workflow-learner.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'nexpath-learn-')); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('resumes transcript scans, retains only evidence metadata and crosses the multi-session threshold', async () => {
  const store = await openStore(':memory:');
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    const run = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test -- private-test-name' } }] },
    });
    for (const sessionId of ['first', 'second']) {
      const transcriptPath = join(root, `${sessionId}.jsonl`);
      writeFileSync(transcriptPath, `invalid line\n${run}\n${run.slice(0, 10)}`);
      const input = { root, sessionId, promptIndex: 1, transcriptPath };
      observeWorkflowTurn(store, input);
      observeWorkflowTurn(store, input);
      expect(pendingLearnedCandidates(readLearnerState(root))).toEqual([]);
      appendFileSync(transcriptPath, `${run.slice(10)}\n${run}\n`);
      observeWorkflowTurn(store, input);
    }
    const state = readLearnerState(root);
    expect(state.observations).toHaveLength(6);
    expect(pendingLearnedCandidates(state)).toMatchObject([{ key: 'regression_check', evidence: '4 observations in 2 sessions · 4 verified · score 8' }]);
    expect(readFileSync(nexpathFiles(root).state, 'utf8')).not.toContain('private-test-name');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    closeStore(store);
  }
});

it('collects local Git evidence without attributing the same commit to a second session', async () => {
  const store = await openStore(':memory:');
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  try {
    git('init');
    git('config', 'user.name', 'Workflow Test');
    git('config', 'user.email', 'workflow@example.invalid');
    writeFileSync(join(root, 'demo.test.ts'), 'export {};\n');
    git('add', 'demo.test.ts');
    git('-c', 'commit.gpgsign=false', 'commit', '-m', 'Add a test #23');
    observeWorkflowTurn(store, { root, sessionId: 'first', promptIndex: 1 });
    observeWorkflowTurn(store, { root, sessionId: 'second', promptIndex: 1 });
    expect(readLearnerState(root).observations.map(({ candidateKey, sessionId }) => [candidateKey, sessionId]))
      .toEqual([['test_creation', 'first'], ['small_commits', 'first'], ['issue_reference', 'first']]);
  } finally {
    closeStore(store);
  }
});

it('respects idle, snooze, dismissal and acceptance without any send action', async () => {
  vi.useFakeTimers();
  const idle = waitForWorkflowIdle(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(idle).resolves.toBe(true);
  await expect(waitForWorkflowIdle(async () => 'x')).resolves.toBe(false);
  expect(learnedSnoozeDuration('30m', 0)).toBe(1_800_000);
  expect(learnedSnoozeDuration('unknown', 0)).toBe(LEARNER_COOLDOWN);

  const store = await openStore(':memory:');
  try {
    const state = readLearnerState(root);
    state.observations = Array.from({ length: 4 }, (_, index) => ({
      candidateKey: 'test_creation', commandCategory: 'test_creation', source: 'transcript',
      sessionId: String(index % 2), reference: String(index), timestamp: 10, weight: 2,
    }));
    state.lastShownAt = 20;
    state.shownSessions = ['seen'];
    state.snoozedUntil = LEARNER_COOLDOWN + 30;
    writeLearnerState(root, state);
    expect(learnedPopupDue(state, 'next', LEARNER_COOLDOWN + 20)).toBe(false);
    expect(learnedPopupDue(state, 'seen', LEARNER_COOLDOWN + 30)).toBe(false);
    expect(learnedPopupDue(state, 'next', LEARNER_COOLDOWN + 30)).toBe(true);
    const frames: string[] = [];
    await showManualLearnedCard(store, root, {
      readKey: async () => '\r',
      paint: (frame) => { frames.push(frame); },
    });
    expect(frames.join('\n')).toContain('Yes');
    expect(frames.join('\n')).toContain('1/1');
    expect(readWorkflow(root)?.at(-1)?.steps).toEqual(['Add or update tests for behavior changes (learned)']);
    expect(pendingLearnedCandidates(readLearnerState(root))).toEqual([]);
  } finally {
    closeStore(store);
  }
});
