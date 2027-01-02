import { resolve } from 'node:path';
import { withWorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { withReleasedStoreLockV1, type Store } from '../store/db.js';
import { ensureWorkflowFile } from '../store/project-workflow.js';
import { effectiveWorkflowLevel, getUserDepthLevel } from '../store/user-depth-level.js';
import { buildOrchestrationContent } from './base-prompts.js';
import { evaluateWorkflowTransition, scanTurnToolActivity } from './context.js';
import { parseMilestoneDirective } from './milestones.js';
import { runOrchestrationPopup } from './popup.js';
import type { Stage } from '../classifier/types.js';
import {
  beginOrchestrationOffer, finishOrchestrationOffer, getTaskState, noteSilentLevel,
  recordMilestoneDirective, saveTaskState, selectMilestoneForTurn, type WorkflowTaskState,
} from './state.js';

export type OrchestrationTurn = {
  projectRoot: string;
  sessionId: string;
  promptIndex: number;
  captureSessionId?: string;
  goal: string;
  transcriptPath?: string;
  currentStage?: Stage;
  stageConfidence?: number;
  lastStageDegraded?: boolean;
  /** Optional hook for future task-shift detection integration. */
  taskShifted?: boolean;
};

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

export async function runWorkflowOrchestrationAtStop(
  store: Store, turn: OrchestrationTurn, openTerminal = withWorkflowTerminal,
): Promise<string | undefined> {
  if (turn.promptIndex < 1) return undefined;
  const { sessionId, promptIndex, captureSessionId } = turn;
  const identity = { promptIndex, captureSessionId };
  const projectRoot = resolve(turn.projectRoot);
  try {
    const level = effectiveWorkflowLevel(getUserDepthLevel(store, projectRoot));
    if (level === 1) {
      noteSilentLevel(projectRoot, sessionId, identity);
      return undefined;
    }
    if (level === 5) captureWorkflowMilestoneDirectiveAtStop(store, turn);
    const hasExplicitDirective = level === 5 && Boolean(parseMilestoneDirective(turn.goal));
    const { milestone, notice: directiveNotice } = level === 5
      ? selectMilestoneForTurn(projectRoot, sessionId, identity, turn.goal)
      : {};
    const prevTask = getTaskState(projectRoot, sessionId);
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
      activity: scanTurnToolActivity(turn.transcriptPath),
      milestone,
    });
    if (!transition.show) {
      saveTaskState(projectRoot, sessionId, transition.nextTask);
      return undefined;
    }
    const notice = directiveNotice ?? transition.notice;
    return await openTerminal(async (terminal) => {
      if ((terminal.rows?.() ?? 24) < 7 || (terminal.columns?.() ?? 80) < 28) {
        saveTaskState(projectRoot, sessionId, transition.nextTask);
        return undefined;
      }
      const offer = beginOrchestrationOffer(projectRoot, sessionId, identity, level, Date.now());
      if (!offer) return undefined;
      try {
        ensureWorkflowFile(store, projectRoot);
        if (level === 5 && !milestone) {
          finishOrchestrationOffer(projectRoot, sessionId, offer, 'skip', undefined, undefined, transition.nextTask);
          return undefined;
        }
        const content = buildOrchestrationContent(level, milestone?.path, milestone?.phase, notice)!;
        const outcome = await withReleasedStoreLockV1(store, () => runOrchestrationPopup(terminal, content));
        const basePrompt = outcome === 'agree' || outcome === 'timeout' ? content.basePrompt : undefined;
        const isActivePhase = transition.nextTask.phase === 'building' || transition.nextTask.phase === 'testing';
        const isOverride = transition.reason === 'explicit_command' || transition.reason === 'conflict';
        const nextTask: WorkflowTaskState = outcome === 'agree' || outcome === 'timeout'
          ? {
            ...transition.nextTask,
            shownForTask: isActivePhase ? true : transition.nextTask.shownForTask,
            shownForPhase: isActivePhase ? transition.nextTask.phase as 'building' | 'testing' : transition.nextTask.shownForPhase,
            mutedUntilNewTask: false,
            lastPopupPromptIndex: promptIndex,
            lastShownLevel: level,
            pendingStage: undefined,
          }
          : {
            ...transition.nextTask,
            mutedUntilNewTask: isOverride ? transition.nextTask.mutedUntilNewTask : true,
            lastPopupPromptIndex: promptIndex,
            lastShownLevel: level,
            pendingStage: undefined,
          };
        return finishOrchestrationOffer(projectRoot, sessionId, offer, outcome, basePrompt, milestone, nextTask) ? basePrompt : undefined;
      } catch (error) {
        finishOrchestrationOffer(projectRoot, sessionId, offer);
        throw error;
      }
    });
  } catch {
    return undefined;
  }
}
