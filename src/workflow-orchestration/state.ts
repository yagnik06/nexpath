import { createHash, randomUUID } from 'node:crypto';
import { readWorkflowState, workflowMilestonePath, writeWorkflowState } from '../store/nexpath-files.js';
import type { MaturityLevel } from '../decision-session/content-template-schema.js';
import type { OrchestrationOutcome } from './popup.js';
import { applyMilestoneDirective, type MilestoneDirective, type WorkflowMilestone } from './milestones.js';

export type WorkflowTaskPhase = 'idle' | 'exploring' | 'building' | 'testing' | 'done';

export interface WorkflowTaskState {
  phase: WorkflowTaskPhase;
  shownForTask: boolean;
  shownForPhase?: 'building' | 'testing';
  mutedUntilNewTask: boolean;
  lastPopupPromptIndex?: number;
  lastShownLevel?: MaturityLevel;
  pendingStage?: 'exploring' | 'building' | 'testing';
  milestonePath?: string;
}

export const DEFAULT_TASK_STATE: WorkflowTaskState = {
  phase: 'idle',
  shownForTask: false,
  mutedUntilNewTask: false,
};

type TurnIdentity = { promptIndex: number; captureSessionId?: string };
export type WorkflowOffer = TurnIdentity & { token: string; level: MaturityLevel; expiresAt: number };
type SessionOrchestration = {
  handled?: TurnIdentity & { level: MaturityLevel };
  offer?: WorkflowOffer;
  echo?: { digest: string; expiresAt: number };
  milestone?: WorkflowMilestone;
  milestoneDirective?: TurnIdentity & { notice?: string };
  taskState?: WorkflowTaskState;
};

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const ECHO_PREFIX = 'For the coding agent — this message is for you and is part of this task.';

function read(root: string): Record<string, SessionOrchestration> {
  return (readWorkflowState(root).orchestration as Record<string, SessionOrchestration> | undefined) ?? {};
}

function write(root: string, sessionId: string, value: SessionOrchestration): void {
  const state = readWorkflowState(root);
  const previous = Object.entries(read(root)).filter(([key]) => key !== sessionId).slice(-31);
  writeWorkflowState(root, { ...state, orchestration: Object.fromEntries([...previous, [sessionId, value]]) });
}

export function getTaskState(root: string, sessionId: string): WorkflowTaskState {
  const sessions = read(root);
  const existing = Object.hasOwn(sessions, sessionId) ? sessions[sessionId]?.taskState : undefined;
  return existing ? { ...existing } : { ...DEFAULT_TASK_STATE };
}

export function saveTaskState(root: string, sessionId: string, taskState: WorkflowTaskState): void {
  const sessions = read(root);
  const session = Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : {};
  write(root, sessionId, { ...session, taskState });
}

export function beginOrchestrationOffer(
  root: string, sessionId: string, turn: TurnIdentity, level: MaturityLevel, now: number,
): WorkflowOffer | undefined {
  const sessions = read(root);
  const session = Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : {};
  if (session.offer && session.offer.expiresAt > now) return undefined;
  if (session.handled?.promptIndex === turn.promptIndex && session.handled.level === level
    && (!session.handled.captureSessionId || session.handled.captureSessionId === turn.captureSessionId)) return undefined;
  const offer = { token: randomUUID(), ...turn, level, expiresAt: now + 65_000 };
  write(root, sessionId, { ...session, offer });
  return offer;
}

export function noteSilentLevel(root: string, sessionId: string, turn: TurnIdentity): void {
  const session = read(root)[sessionId];
  if (!session?.handled || session.handled.level === 1 || (session.offer && session.offer.expiresAt > Date.now())) return;
  write(root, sessionId, { ...session, handled: { ...turn, level: 1 } });
}

export function finishOrchestrationOffer(
  root: string, sessionId: string, offer: WorkflowOffer, outcome?: OrchestrationOutcome, basePrompt?: string,
  milestone?: WorkflowMilestone, taskState?: WorkflowTaskState,
): boolean {
  const session = read(root)[sessionId];
  if (session?.offer?.token !== offer.token) return false;
  const { offer: _offer, ...next } = session;
  if (outcome) next.handled = { promptIndex: offer.promptIndex, captureSessionId: offer.captureSessionId, level: offer.level };
  if (basePrompt) {
    next.echo = { digest: digest(basePrompt), expiresAt: Date.now() + 120_000 };
    if (!next.milestone && milestone) next.milestone = milestone;
  }
  if (taskState) next.taskState = taskState;
  write(root, sessionId, next);
  return true;
}

/** Only check synthetic-looking text, with exact matching against this module's own delivery record. */
export function isWorkflowOrchestrationEcho(root: string, prompt: string): boolean {
  if (!prompt.startsWith(ECHO_PREFIX)) return false;
  try {
    const fingerprint = digest(prompt.trimEnd());
    const now = Date.now();
    return Object.values(read(root)).some(({ echo }) => echo && echo.expiresAt > now && echo.digest === fingerprint);
  } catch {
    return false;
  }
}

export function milestoneId(sessionId: string, promptIndex: number): string {
  return digest(JSON.stringify([sessionId, promptIndex])).slice(0, 12);
}

export function recordMilestoneDirective(
  root: string, sessionId: string, turn: TurnIdentity, directive: MilestoneDirective,
): void {
  const sessions = read(root);
  const session = Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : {};
  if (session.milestoneDirective?.captureSessionId === turn.captureSessionId
    && session.milestoneDirective?.promptIndex === turn.promptIndex) return;
  const { milestone, notice } = applyMilestoneDirective(root, session.milestone, directive,
    (goal) => milestonePathForTurn(goal, sessionId, turn),
  );
  write(root, sessionId, { ...session, milestone, milestoneDirective: { ...turn, notice } });
}

function milestonePathForTurn(goal: string, sessionId: string, turn: TurnIdentity): string {
  return workflowMilestonePath(goal, milestoneId(turn.captureSessionId ?? sessionId, turn.promptIndex));
}

export function selectMilestoneForTurn(root: string, sessionId: string, turn: TurnIdentity, goal: string): {
  milestone?: WorkflowMilestone; notice?: string;
} {
  const session = read(root)[sessionId] ?? {};
  const directive = session.milestoneDirective;
  if (directive?.promptIndex === turn.promptIndex && directive.captureSessionId === turn.captureSessionId) {
    return { milestone: session.milestone, notice: directive.notice };
  }
  return { milestone: session.milestone ?? {
    path: milestonePathForTurn(goal, sessionId, turn),
    phase: 'planning',
  } };
}
