import { basename } from 'node:path';
import type { Store } from '../../store/db.js';
import { withReleasedStoreLockV1 } from '../../store/db.js';
import { readWorkflowState, writeWorkflowState } from '../../store/nexpath-files.js';
import { getProjectWorkflow, saveProjectWorkflow } from '../../store/project-workflow.js';
import { WORKFLOW_TOPICS } from '../../store/workflow-topics.js';
import {
  LEARNER_COOLDOWN, learnedPopupDue, learnedSnoozeDuration, pendingLearnedCandidates,
  readLearnerState, writeLearnerState, type LearnedCandidate,
} from '../../decision-session/workflow-learner.js';
import { editWorkflow } from './workflow-editor.js';
import { withWorkflowTerminal, type WorkflowTerminal } from './workflow-terminal.js';

async function choose(terminal: WorkflowTerminal, title: string, rows: string[]): Promise<number | undefined> {
  let focus = 0;
  for (;;) {
    terminal.paint(`${title}\n\n${rows.map((row, index) => `${index === focus ? '❯' : ' '} ${row}`).join('    ')}\n↑↓ move · Enter select · Esc close`);
    const raw = await terminal.readKey();
    if (raw === '\r') return focus;
    if (raw === '\u001b' || raw === '\u0003') return undefined;
    if (raw === '\u001b[A' || raw === '\u001b[D') focus = Math.max(0, focus - 1);
    if (raw === '\u001b[B' || raw === '\u001b[C') focus = Math.min(rows.length - 1, focus + 1);
  }
}

type Review = { candidate: LearnedCandidate; step: string | null };

async function reviewLearned(root: string, terminal: WorkflowTerminal, candidates: LearnedCandidate[]): Promise<Review[]> {
  const reviewed: Review[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const choice = await choose(terminal, [
      `╭─ learned step · ${basename(root)} · ${index + 1}/${candidates.length} ─`,
      candidate.step, candidate.evidence,
    ].join('\n'), ['Yes', 'Edit', 'No']);
    if (choice === undefined) break;
    if (choice === 1) {
      const topic = WORKFLOW_TOPICS[WORKFLOW_TOPICS.length - 1];
      const edited = await editWorkflow([{ topic, steps: [candidate.step] }], terminal);
      if (!edited?.[0].steps.length) continue;
      reviewed.push({ candidate, step: edited[0].steps.join(' ') });
    } else {
      reviewed.push({ candidate, step: choice === 0 ? candidate.step : null });
    }
  }
  return reviewed;
}

function saveReviews(store: Store, root: string, reviews: Review[]): void {
  if (!reviews.length) return;
  const learner = readLearnerState(root);
  const pending = new Map(pendingLearnedCandidates(learner).map((candidate) => [candidate.key, candidate]));
  const sections = getProjectWorkflow(store, root).sections;
  const learned = sections[sections.length - 1].steps;
  const state = readWorkflowState(root);
  const evidence = { ...(state.learnedEvidence as Record<string, string> | undefined) };
  let changed = false;
  for (const { candidate, step } of reviews) {
    if (pending.get(candidate.key)?.fingerprint !== candidate.fingerprint) continue;
    learner.reviewed[candidate.key] = step === null ? candidate.fingerprint : 'accepted';
    if (step === null) continue;
    const line = `${step.replace(/ \(learned\)$/, '')} (learned)`;
    if (!learned.includes(line)) learned.push(line);
    evidence[line] = candidate.evidence;
    changed = true;
  }
  if (changed) saveProjectWorkflow(store, root, sections);
  writeWorkflowState(root, { ...state, learner, learnedEvidence: evidence });
}

export async function showManualLearnedCard(store: Store, root: string, terminal: WorkflowTerminal): Promise<void> {
  const pending = pendingLearnedCandidates(readLearnerState(root));
  if (!pending.length) {
    terminal.paint('No learned steps yet.\n\nPress any key to return.');
    await terminal.readKey();
    return;
  }
  const reviews = await withReleasedStoreLockV1(store, () => reviewLearned(root, terminal, pending));
  saveReviews(store, root, reviews);
}

export async function waitForWorkflowIdle(readKey: WorkflowTerminal['readKey'], idleMs = 30_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    return await Promise.race([
      readKey(controller.signal).then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), idleMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function snooze(terminal: WorkflowTerminal): Promise<number | undefined> {
  const choice = await choose(terminal, 'Review learned steps later', ['3 days', '1 week', 'Custom']);
  if (choice === undefined) return undefined;
  if (choice < 2) return choice === 0 ? LEARNER_COOLDOWN : learnedSnoozeDuration('1w', Date.now());
  let value = '';
  for (;;) {
    terminal.paint(`Snooze for how long? (e.g. 30m, 2h, 3d, 1w, friday)\n\n${value}▏`);
    const key = await terminal.readKey();
    if (key === '\r') return learnedSnoozeDuration(value, Date.now());
    if (key === '\u001b' || key === '\u0003') return undefined;
    if (key === '\u007f' || key === '\b') value = value.slice(0, -1);
    else if (/^[\w ]+$/.test(key)) value = (value + key).slice(0, 40);
  }
}

export async function maybeShowLearnedCard(store: Store, root: string, sessionId: string): Promise<boolean> {
  if (!learnedPopupDue(readLearnerState(root), sessionId, Date.now())) return false;
  return await withWorkflowTerminal(async (terminal) => {
    const idle = await withReleasedStoreLockV1(store, () => waitForWorkflowIdle(terminal.readKey));
    if (!idle) return true;
    const learner = readLearnerState(root);
    const now = Date.now();
    if (!learnedPopupDue(learner, sessionId, now)) return false;
    const candidates = pendingLearnedCandidates(learner);
    learner.lastShownAt = now;
    learner.shownSessions = [...learner.shownSessions.slice(-99), sessionId];
    writeLearnerState(root, learner);
    const action = await withReleasedStoreLockV1(store, async () => {
      const choice = await choose(terminal, `✦ NexPath found ${candidates.length} things in how you work`, ['review', 'later']);
      if (choice === 0) return { reviews: await reviewLearned(root, terminal, candidates) };
      if (choice === 1) return { duration: await snooze(terminal) };
      return {};
    });
    if (action.reviews) saveReviews(store, root, action.reviews);
    if (action.duration) writeLearnerState(root, { ...readLearnerState(root), snoozedUntil: Date.now() + action.duration });
    return true;
  }) ?? false;
}
