import { resolve } from 'node:path';
import { withWorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { withReleasedStoreLockV1, type Store } from '../store/db.js';
import { ensureWorkflowFile } from '../store/project-workflow.js';
import { effectiveWorkflowLevel, getUserDepthLevel } from '../store/user-depth-level.js';
import { workflowMilestonePath } from '../store/nexpath-files.js';
import { buildOrchestrationContent } from './base-prompts.js';
import { runOrchestrationPopup } from './popup.js';
import { beginOrchestrationOffer, finishOrchestrationOffer, milestoneId, noteSilentLevel } from './state.js';

export type OrchestrationTurn = {
  projectRoot: string;
  sessionId: string;
  promptIndex: number;
  goal: string;
};

export async function runWorkflowOrchestrationAtStop(
  store: Store, turn: OrchestrationTurn, openTerminal = withWorkflowTerminal,
): Promise<string | undefined> {
  if (turn.promptIndex < 1) return undefined;
  const { sessionId, promptIndex } = turn;
  const projectRoot = resolve(turn.projectRoot);
  try {
    const level = effectiveWorkflowLevel(getUserDepthLevel(store, projectRoot));
    if (level === 1) {
      noteSilentLevel(projectRoot, sessionId, promptIndex);
      return undefined;
    }
    return await openTerminal(async (terminal) => {
      if ((terminal.rows?.() ?? 24) < 7 || (terminal.columns?.() ?? 80) < 28) return undefined;
      const offer = beginOrchestrationOffer(projectRoot, sessionId, promptIndex, level, Date.now());
      if (!offer) return undefined;
      try {
        ensureWorkflowFile(store, projectRoot);
        const folder = level === 5 ? workflowMilestonePath(turn.goal, milestoneId(sessionId, promptIndex)) : undefined;
        const content = buildOrchestrationContent(level, folder)!;
        const outcome = await withReleasedStoreLockV1(store, () => runOrchestrationPopup(terminal, content));
        const basePrompt = outcome === 'agree' || outcome === 'timeout' ? content.basePrompt : undefined;
        return finishOrchestrationOffer(projectRoot, sessionId, offer, outcome, basePrompt) ? basePrompt : undefined;
      } catch (error) {
        finishOrchestrationOffer(projectRoot, sessionId, offer);
        throw error;
      }
    });
  } catch {
    return undefined;
  }
}
