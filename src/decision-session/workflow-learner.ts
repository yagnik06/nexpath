import { spawnSync } from 'node:child_process';
import { readWorkflowState, writeWorkflowState } from '../store/nexpath-files.js';
import type { Store } from '../store/db.js';
import { readParamEvents } from '../telemetry/param-events.js';
import { readTranscriptEvidence } from '../telemetry/transcript-corroboration.js';
import { computeRightGoodProfile } from '../classifier/right-good-aggregator.js';
import { isNegativeFeedbackCategory, type PromptEnhancementFeedbackCategory } from '../store/prompt-enhancement.js';

const PRACTICES = {
  test_creation: { step: 'Add or update tests for behavior changes', mention: /\b(add|write|update)\b.{0,35}\btests?\b/i },
  regression_check: { step: 'Run the existing test suite', mention: /\b(run|ran)\b.{0,35}\b(tests?|test suite|vitest|pytest)\b/i },
  security_check: { step: 'Run the project security checks', mention: /\b(run|ran)\b.{0,35}\b(security scan|security checks?|audit)\b/i },
  ci_pipeline: { step: 'Review CI configuration when the pipeline changes', mention: /\b(edit|update|review)\b.{0,35}\b(CI|pipeline)\b/i },
  file_review: { step: 'Read the relevant files before editing', mention: /\b(read|review)\b.{0,35}\b(files?|code)\b/i },
  small_commits: { step: 'Keep commits focused on a single change', mention: /\b(small|focused|atomic) commits?\b/i },
  issue_reference: { step: 'Reference the local issue number in the commit when available', mention: /\b(reference|link)\b.{0,35}\bissues?\b/i },
  merge_review: { step: 'Review the branch changes before merging', mention: /\b(review)\b.{0,35}\b(merg(e|ing)|branch)\b/i },
  docs_with_code: { step: 'Update relevant documentation with code changes', mention: /\b(update|write)\b.{0,35}\b(docs|documentation)\b/i },
} as const;

type Practice = keyof typeof PRACTICES;
type Source = 'prompt' | 'transcript' | 'stop' | 'git' | 'local';
export type WorkflowObservation = {
  candidateKey: Practice;
  source: Source;
  sessionId: string;
  reference: string;
  commandCategory: Practice;
  timestamp: number;
  weight: -1 | 1 | 2;
};

type LearnerState = {
  observations: WorkflowObservation[];
  cursors: Record<string, number>;
  reviewed: Partial<Record<Practice, string>>;
  shownSessions: string[];
  lastShownAt?: number;
  snoozedUntil?: number;
};

export type LearnedCandidate = { key: Practice; step: string; evidence: string; fingerprint: string };
export const LEARNER_COOLDOWN = 3 * 24 * 60 * 60 * 1000;

export function readLearnerState(root: string): LearnerState {
  const state = readWorkflowState(root).learner as LearnerState | undefined;
  return state ?? { observations: [], cursors: {}, reviewed: {}, shownSessions: [] };
}

export function writeLearnerState(root: string, learner: LearnerState): void {
  writeWorkflowState(root, { ...readWorkflowState(root), learner });
}

function observationId(observation: WorkflowObservation): string {
  const { source, sessionId, reference, candidateKey } = observation;
  return JSON.stringify([source, source === 'git' ? '' : sessionId, reference, candidateKey]);
}

export function pendingLearnedCandidates(state: LearnerState): LearnedCandidate[] {
  return (Object.keys(PRACTICES) as Practice[]).flatMap((key) => {
    const observations = state.observations.filter(({ candidateKey }) => candidateKey === key);
    const sessions = new Map<string, WorkflowObservation[]>();
    for (const observation of observations) {
      const list = sessions.get(observation.sessionId) ?? [];
      list.push(observation);
      sessions.set(observation.sessionId, list);
    }
    const counted = [...sessions.values()].flatMap((list) =>
      list.sort((a, b) => Number(b.weight === -1) - Number(a.weight === -1) || b.weight - a.weight).slice(0, 2));
    const weight = counted.reduce((sum, observation) => sum + observation.weight, 0);
    const verified = counted.filter((observation) => observation.weight === 2).length;
    if (weight < 8 || sessions.size < 2 || !verified) return [];
    const fingerprint = counted.map(observationId).sort().join('\n');
    if (state.reviewed[key] === fingerprint || state.reviewed[key] === 'accepted') return [];
    return [{
      key, step: PRACTICES[key].step, fingerprint,
      evidence: `${counted.length} observations in ${sessions.size} sessions · ${verified} verified · score ${weight}`,
    }];
  });
}

function gitObservations(root: string): { reference: string; practices: Practice[] }[] {
  const result = spawnSync('git', ['-C', root, 'log', '-20', '--format=%x1e%H%x1f%P%x1f%s', '--name-only', '--no-renames'], {
    encoding: 'utf8', timeout: 1200, maxBuffer: 512 * 1024, windowsHide: true,
  });
  if (result.status !== 0) return [];
  return result.stdout.split('\x1e').slice(1).flatMap((entry) => {
    const [header, ...files] = entry.trim().split('\n').filter(Boolean);
    const [reference, parents, subject] = header?.split('\x1f') ?? [];
    if (!/^[a-f0-9]{40,64}$/i.test(reference ?? '')) return [];
    const practices: Practice[] = [];
    if (files.some((file) => /(?:\.test\.|\.spec\.|(^|\/)tests?\/|_test\.)/.test(file))) practices.push('test_creation');
    if (files.length > 0 && files.length <= 4) practices.push('small_commits');
    if (/#\d+\b/.test(subject ?? '')) practices.push('issue_reference');
    if (parents?.includes(' ')) practices.push('merge_review');
    if (files.some((file) => /\.md$/i.test(file)) && files.some((file) => /\.(?:ts|js|py|go|rs|java|tsx)$/i.test(file))) {
      practices.push('docs_with_code');
    }
    return [{ reference, practices }];
  });
}

export function observeWorkflowTurn(store: Store, input: {
  root: string; sessionId: string; promptIndex: number; startedAt?: number; transcriptPath?: string; assistantMessage?: string;
}, timestamp = Date.now()): void {
  const { root, sessionId, promptIndex } = input;
  const state = readLearnerState(root);
  const ids = new Set(state.observations.map(observationId));
  const add = (candidateKey: string, source: Source, reference: string, weight: WorkflowObservation['weight'], session = sessionId) => {
    if (!Object.hasOwn(PRACTICES, candidateKey)) return;
    const key = candidateKey as Practice;
    const observation = { candidateKey: key, source, sessionId: session, reference, commandCategory: key, timestamp, weight };
    const id = observationId(observation);
    if (ids.has(id)) return;
    state.observations.push(observation);
    ids.add(id);
  };
  const prompts = store.db.exec(
    'SELECT id, prompt_text FROM prompts WHERE project_root = ? AND captured_at >= ? ORDER BY id DESC LIMIT 30',
    [root, input.startedAt ?? 0],
  )[0]?.values ?? [];
  for (const [key, practice] of Object.entries(PRACTICES)) {
    for (const [id, prompt] of prompts) {
      if (typeof prompt === 'string' && practice.mention.test(prompt)) {
        add(key, 'prompt', String(id), /\b(skip|do not|don't)\b/i.test(prompt) ? -1 : 1);
      }
    }
    if (input.assistantMessage && practice.mention.test(input.assistantMessage)) {
      add(key, 'stop', String(promptIndex), /\b(skipped|did not|not run)\b/i.test(input.assistantMessage) ? -1 : 1);
    }
  }
  if (input.transcriptPath) {
    const cursorKey = `session:${sessionId}`;
    const offset = state.cursors[cursorKey] ?? 0;
    const scanned = readTranscriptEvidence(input.transcriptPath, offset, true);
    for (const { signalKey, line } of scanned.evidence) add(signalKey, 'transcript', `${offset}:${line}`, 2);
    state.cursors[cursorKey] = scanned.nextOffset;
  }
  const events = readParamEvents(store, root);
  for (const event of events.slice(-100)) {
    if (event.channel === 'transcript') {
      if (!input.transcriptPath && event.sessionId === sessionId) add(event.signalKey, 'transcript', String(event.promptIndex), 2);
    } else if (event.channel === 'stream_b' || event.channel === 'vibe' || event.channel === 'probe') {
      add(event.signalKey, 'local', String(event.promptIndex), 1, event.sessionId);
    }
  }
  for (const [key, practice] of Object.entries(computeRightGoodProfile(events))) {
    if (practice.state !== 'neutral') add(key, 'local', `profile:${promptIndex}`, practice.state === 'right_good' ? 1 : -1);
  }
  const feedback = store.db.exec(
    `SELECT feedback_scope_key, feedback_category, created_at
     FROM prompt_enhancement_feedback
     WHERE project_root = ? AND created_at >= ? AND memory_evidence = 1
     ORDER BY created_at DESC LIMIT 100`,
    [root, input.startedAt ?? 0],
  )[0]?.values ?? [];
  for (const [key, category, createdAt] of feedback) {
    if (typeof key !== 'string' || typeof category !== 'string') continue;
    if (category === 'accept_send') add(key, 'local', `feedback:${createdAt}`, 1);
    else if (isNegativeFeedbackCategory(category as PromptEnhancementFeedbackCategory)) {
      add(key, 'local', `feedback:${createdAt}`, -1);
    }
  }
  for (const { reference, practices } of gitObservations(root).reverse()) {
    for (const practice of practices) add(practice, 'git', reference, 2);
  }
  state.observations = state.observations.slice(-2000);
  writeLearnerState(root, state);
}

export function learnedPopupDue(state: LearnerState, sessionId: string, now: number): boolean {
  return !state.shownSessions.includes(sessionId) && now >= (state.snoozedUntil ?? 0)
    && (state.lastShownAt === undefined || now - state.lastShownAt >= LEARNER_COOLDOWN)
    && pendingLearnedCandidates(state).length > 0;
}

export function learnedSnoozeDuration(value: string, now: number): number {
  const units = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  const duration = /^(\d+)\s*([mhdw])$/i.exec(value.trim());
  if (duration) {
    const ms = Number(duration[1]) * units[duration[2].toLowerCase() as keyof typeof units];
    if (ms > 0 && Number.isSafeInteger(ms)) return ms;
  }
  const day = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(value.trim().toLowerCase());
  if (day < 0) return LEARNER_COOLDOWN;
  const date = new Date(now);
  date.setDate(date.getDate() + ((day - date.getDay() + 7) % 7 || 7));
  date.setHours(9, 0, 0, 0);
  return date.getTime() - now;
}
