/**
 * Workflow Orchestration — Headless Public Module API (nexpath-cli/workflow-orchestration)
 *
 * Allows Desktop and CLI hosts to evaluate, present, and commit Workflow Orchestration
 * popups without invoking the CLI `stop` hook or depending on Claude JSONL transcripts.
 */

export {
  buildOrchestrationContent,
  MILESTONE_FILES,
  type OrchestrationContent,
  type OrchestrationLevel,
} from './base-prompts.js';

export {
  EMPTY_TOOL_ACTIVITY,
  WORKFLOW_POPUP_COOLDOWN_TURNS,
  evaluateWorkflowTransition,
  inspectMilestoneCompletion,
  isLikelyNewMilestonePrompt,
  isPlanOrQuestionPrompt,
  resolveWorkflowContext,
  scanTurnToolActivity,
  type MilestoneCompletionState,
  type TurnToolActivity,
  type WorkflowContextResult,
  type WorkflowTransitionReason,
  type WorkflowTransitionResult,
} from './context.js';

export {
  applyMilestoneDirective,
  parseMilestoneDirective,
  type MilestoneDirective,
  type MilestonePhase,
  type WorkflowMilestone,
} from './milestones.js';

export {
  ORCHESTRATION_COUNTDOWN_MS,
  type OrchestrationOutcome,
} from './popup.js';

export {
  DEFAULT_TASK_STATE,
  getTaskState,
  isWorkflowOrchestrationEcho,
  saveTaskState,
  type WorkflowOffer,
  type WorkflowTaskPhase,
  type WorkflowTaskState,
} from './state.js';

export {
  captureWorkflowMilestoneDirectiveAtStop,
  commitWorkflowOffer,
  evaluateWorkflowTurn,
  runWorkflowOrchestrationAtStop,
  type OrchestrationTurn,
  type PreparedWorkflowOffer,
  type PreparedWorkflowTurn,
} from './stop-delivery.js';

export type { MaturityLevel } from '../decision-session/content-template-schema.js';

export {
  COLD_START_LEVEL,
  effectiveWorkflowLevel,
  getUserDepthLevel,
  setManualLevelOverride,
  type UserDepthRow,
} from '../store/user-depth-level.js';

export {
  ensureWorkflowFile,
  getLearnedWorkflowEvidence,
  getProjectWorkflow,
  saveProjectWorkflow,
} from '../store/project-workflow.js';

export {
  USER_WORKFLOW,
  WORKFLOW_TOPICS,
  defaultWorkflow,
  emptyWorkflow,
  isWorkflowSections,
  isWorkflowStep,
  type WorkflowSection,
  type WorkflowTopic,
} from '../store/workflow-topics.js';
