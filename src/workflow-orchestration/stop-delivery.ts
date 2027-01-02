import { resolve } from 'node:path';
import { withWorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { withReleasedStoreLockV1, type Store } from '../store/db.js';
import { ensureWorkflowFile } from '../store/project-workflow.js';
import { effectiveWorkflowLevel, getUserDepthLevel } from '../store/user-depth-level.js';
import { buildOrchestrationContent, type OrchestrationContent } from './base-prompts.js';
import {
  evaluateWorkflowTransition,
  scanTurnToolActivity,
  type TurnToolActivity,
  type WorkflowTransitionReason,
} from './context.js';
import { parseMilestoneDirective, type WorkflowMilestone } from './milestones.js';
import { runOrchestrationPopup, type OrchestrationOutcome } from './popup.js';
import type { Stage } from '../classifier/types.js';
import type { MaturityLevel } from '../decision-session/content-template-schema.js';
import {
  beginOrchestrationOffer, finishOrchestrationOffer, getTaskState, noteSilentLevel,
  recordMilestoneDirective, saveTaskState, selectMilestoneForTurn,
  type WorkflowOffer, type WorkflowTaskState,
} from './state.js';

export type OrchestrationTurn = {
  projectRoot: string;
  sessionId: string;
  promptIndex: number;
  captureSessionId?: string;
  goal: string;
  transcriptPath?: string;
  /** Optional host-provided tool/diff activity override (bypasses Claude JSONL scanning when set). */
  activity?: TurnToolActivity;
  currentStage?: Stage;
  stageConfidence?: number;
  lastStageDegraded?: boolean;
  /** Optional hook for future task-shift detection integration. */
  taskShifted?: boolean;
};

export type PreparedWorkflowOffer = {
  status: 'ready';
  level: MaturityLevel;
  offer: WorkflowOffer;
  content: OrchestrationContent;
  milestone?: WorkflowMilestone;
  reason: WorkflowTransitionReason;
  conflict: boolean;
  notice?: string;
  taskState: WorkflowTaskState;
  isOverride: boolean;
};

export type PreparedWorkflowTurn =
  | { status: 'skip'; reason: string; level: MaturityLevel; taskState: WorkflowTaskState }
  | PreparedWorkflowOffer;

/** Remember explicit milestone commands even when an existing popup takes priority at this Stop. */
export function captureWorkflowMilestoneDirectiveAtStop(store: Store, turn: OrchestrationTurn): void {
  const directive = parseMilestoneDirective(turn.goal);
  if (!directive || turn.promptIndex < 1) return;
  const root = resolve(turn.projectRoot);
  try {
    if (effectiveWorkflowLevel(getUserDepthLevel(store, root)) === 5) {
      recordMilestoneDirective(root, turn.sessionId,
        { promptIndex: turn.promptIndex, captureSessionId: turn.captureSessionId }, directive);
    }
  } catch {
    // Do not interrupt the existing Stop flow if the local workflow state is unavailable.
  }
}

/**
 * Headless prepare step for Desktop and CLI hosts.
 * Evaluates transition gating, persists silent state updates, and locks/builds a popup offer
 * without opening a terminal or relying on Claude JSONL when `turn.activity` is provided.
 */
export function evaluateWorkflowTurn(store: Store, turn: OrchestrationTurn): PreparedWorkflowTurn {
  const projectRoot = resolve(turn.projectRoot);
  const { sessionId, promptIndex, captureSessionId } = turn;
  const identity = { promptIndex, captureSessionId };
  const prevTask = getTaskState(projectRoot, sessionId);
  if (promptIndex < 1) {
    return { status: 'skip', reason: 'invalid_prompt_index', level: 1, taskState: prevTask };
  }
  const level = effectiveWorkflowLevel(getUserDepthLevel(store, projectRoot));
  if (level === 1) {
    noteSilentLevel(projectRoot, sessionId, identity);
    return { status: 'skip', reason: 'level_1_silent', level, taskState: prevTask };
  }
  if (level === 5) captureWorkflowMilestoneDirectiveAtStop(store, turn);
  const hasExplicitDirective = level === 5 && Boolean(parseMilestoneDirective(turn.goal));
  const { milestone, notice: directiveNotice } = level === 5
    ? selectMilestoneForTurn(projectRoot, sessionId, identity, turn.goal)
    : {};
  const activity = turn.activity ?? scanTurnToolActivity(turn.transcriptPath);
  const transition = evaluateWorkflowTransition({
    root: projectRoot,
    promptIndex,
    promptText: turn.goal,
    level,
    prevTask,
    currentStage: turn.currentStage,
    stageConfidence: turn.stageConfidence,
    lastStageDegraded: turn.lastStageDegraded,
    taskShifted: turn.taskShifted,
    hasExplicitDirective,
    activity,
    milestone,
  });
  if (!transition.show) {
    saveTaskState(projectRoot, sessionId, transition.nextTask);
    return { status: 'skip', reason: transition.reason, level, taskState: transition.nextTask };
  }
  const offer = beginOrchestrationOffer(projectRoot, sessionId, identity, level, Date.now());
  if (!offer) {
    saveTaskState(projectRoot, sessionId, transition.nextTask);
    return { status: 'skip', reason: 'offer_locked', level, taskState: transition.nextTask };
  }
  try {
    ensureWorkflowFile(store, projectRoot);
    if (level === 5 && !milestone) {
      finishOrchestrationOffer(projectRoot, sessionId, offer, 'skip', undefined, undefined, transition.nextTask);
      return { status: 'skip', reason: 'missing_milestone', level, taskState: transition.nextTask };
    }
    const notice = directiveNotice ?? transition.notice;
    const content = buildOrchestrationContent(level, milestone?.path, milestone?.phase, notice)!;
    return {
      status: 'ready',
      level,
      offer,
      content,
      milestone,
      reason: transition.reason,
      conflict: transition.conflict,
      notice,
      taskState: transition.nextTask,
      isOverride: transition.reason === 'explicit_command' || transition.reason === 'conflict',
    };
  } catch (error) {
    finishOrchestrationOffer(projectRoot, sessionId, offer);
    throw error;
  }
}

/**
 * Headless commit step matching `evaluateWorkflowTurn`.
 * Pass `outcome: undefined` to release an unshown/errored offer without charging state.
 * Returns `basePrompt` only when `outcome` is `'agree'` or `'timeout'` and the offer commits.
 */
export function commitWorkflowOffer(
  turn: Pick<OrchestrationTurn, 'projectRoot' | 'sessionId' | 'promptIndex'>,
  prepared: PreparedWorkflowOffer,
  outcome?: OrchestrationOutcome,
): string | undefined {
  const projectRoot = resolve(turn.projectRoot);
  if (!outcome) {
    finishOrchestrationOffer(projectRoot, turn.sessionId, prepared.offer);
    return undefined;
  }
  const sent = outcome === 'agree' || outcome === 'timeout';
  const basePrompt = sent ? prepared.content.basePrompt : undefined;
  const isActivePhase = prepared.taskState.phase === 'building' || prepared.taskState.phase === 'testing';
  const nextTask: WorkflowTaskState = sent
    ? {
      ...prepared.taskState,
      shownForTask: isActivePhase ? true : prepared.taskState.shownForTask,
      shownForPhase: isActivePhase ? prepared.taskState.phase as 'building' | 'testing' : prepared.taskState.shownForPhase,
      mutedUntilNewTask: false,
      lastPopupPromptIndex: turn.promptIndex,
      lastShownLevel: prepared.level,
      pendingStage: undefined,
    }
    : {
      ...prepared.taskState,
      mutedUntilNewTask: prepared.isOverride ? prepared.taskState.mutedUntilNewTask : true,
      lastPopupPromptIndex: turn.promptIndex,
      lastShownLevel: prepared.level,
      pendingStage: undefined,
    };
  return finishOrchestrationOffer(
    projectRoot, turn.sessionId, prepared.offer, outcome, basePrompt, prepared.milestone, nextTask,
  ) ? basePrompt : undefined;
}

export async function runWorkflowOrchestrationAtStop(
  store: Store, turn: OrchestrationTurn, openTerminal = withWorkflowTerminal,
): Promise<string | undefined> {
  if (turn.promptIndex < 1) return undefined;
  try {
    return await openTerminal(async (terminal) => {
      if ((terminal.rows?.() ?? 24) < 7 || (terminal.columns?.() ?? 80) < 28) return undefined;
      const prepared = evaluateWorkflowTurn(store, turn);
      if (prepared.status !== 'ready') return undefined;
      try {
        const outcome = await withReleasedStoreLockV1(store, () => runOrchestrationPopup(terminal, prepared.content));
        return commitWorkflowOffer(turn, prepared, outcome);
      } catch (error) {
        commitWorkflowOffer(turn, prepared);
        throw error;
      }
    });
  } catch {
    return undefined;
  }
}
