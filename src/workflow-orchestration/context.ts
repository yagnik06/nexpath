import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { AGENT_MODE_MISMATCH_MIN_CONFIDENCE } from '../classifier/agent-mode-mismatch.js';
import { recommendedModeBandForStage } from '../classifier/task-mode-fit.js';
import type { Stage } from '../classifier/types.js';
import type { MaturityLevel } from '../decision-session/content-template-schema.js';
import type { WorkflowMilestone } from './milestones.js';
import type { WorkflowTaskPhase, WorkflowTaskState } from './state.js';

export const WORKFLOW_POPUP_COOLDOWN_TURNS = 2;

const DOCUMENTS = ['spec.md', 'implementation.md', 'test-plan.md'] as const;
const MAX_TRANSCRIPT_TAIL_BYTES = 64 * 1024;

const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);

const TEST_FILE_RE =
  /(\.test\.[cm]?[jt]sx?$)|(\.spec\.[cm]?[jt]sx?$)|((^|[\\/])__tests__[\\/])|(_test\.(go|py|rb|ex|exs)$)|((^|[\\/])test_[^\\/]+\.py$)/i;
const TEST_RUN_RE =
  /^((npx|bunx)\s+)?(vitest|jest|mocha|pytest)\b|^(go|cargo)\s+test\b|^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/i;

// Matches no-code / no-edit / no-deploy guardrails without flagging style constraints like "don't use inline Tailwind".
const PLAN_NEGATION_RE =
  /\b(don'?t\s+(?:write\s+(?:any\s+)?code|code|edit|change\s+(?:any\s+)?(?:code|files?)|touch\s+(?:any\s+)?(?:files?|code|the\s+(?:db|database))|modify\s+(?:any\s+)?(?:files?|code)|implement|ship|push|deploy|delete)|do\s+not\s+(?:write|code|edit|change|touch\s+(?:any\s+)?(?:files?|code|the\s+(?:db|database))|modify|implement|ship|push|deploy)|no\s+cod(?:e|ing)|not\s+(?:yet|doing\s+dev)|without\s+(?:touching|editing|changing)|hold\s+off|stop\s+coding|before\s+(?:you\s+)?(?:implement|edit|deploy|changing)|only\s+(?:plan|explain|docs?|design)|docs?\s+only|mat\s+kar|nathi\s+karv|khali\s+samj|just\s+(?:check|explain|propose|suggest|review|write\s+the\s+spec)|brainstorm\s+only|no\s+implementation)\b/i;
const PURE_QUESTION_RE =
  /^\s*(?:how|what|whats|why|where|which|when|can\s+we|should\s+(?:I|we)|is\s+there|does\s+our|walk\s+me|summarize|give\s+me\s+\d|btw\s+quick\s+q|thinking\s+of|what\s+if)\b/i;
const QUOTED_QUESTION_RE = /["“][^"\n”]{10,}["”]/;
const NEW_MILESTONE_PHRASE_RE =
  /\b(?:(?:love|like|great|nice|cool|sweet|awesome|sick|done)\b[^.\n]{0,30}\bnow\s+(?:add|build|make|wire|hook|create)|next\s+(?:feature|milestone|ticket|task)|moving\s+on\s+to|brand[- ]new\s+(?:feature|module|service|task))\b/i;

export interface TurnToolActivity {
  hasTools: boolean;
  readOnly: boolean;
  sourceEdited: boolean;
  testEdited: boolean;
  testRan: boolean;
  milestoneDocEdited: boolean;
}

export const EMPTY_TOOL_ACTIVITY: TurnToolActivity = {
  hasTools: false,
  readOnly: false,
  sourceEdited: false,
  testEdited: false,
  testRan: false,
  milestoneDocEdited: false,
};

function commandSegments(command: string): string[] {
  return command
    .split(/&&|\|\||;|\||\n/)
    .map((segment) => segment.trim().replace(/^(\w+=\S*\s+)+/, ''))
    .filter((segment) => segment.length > 0);
}

function isNonAppEditPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  const base = norm.split('/').pop() ?? '';
  return (
    norm.includes('.github/')
    || norm.includes('.nexpath/milestones/')
    || base === 'dockerfile'
    || base.startsWith('docker-compose')
    || base.endsWith('.example')
  );
}

/**
 * Inspect only the latest turn's assistant tool calls from the tail of a local JSONL transcript.
 * Returns presence booleans only (no raw prompt, code, or command text leaves this module).
 * Fail-open: missing/unreadable/malformed transcripts return EMPTY_TOOL_ACTIVITY.
 */
export function scanTurnToolActivity(transcriptPath?: string): TurnToolActivity {
  if (!transcriptPath) return EMPTY_TOOL_ACTIVITY;
  let fd: number | undefined;
  let text = '';
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    if (size === 0) return EMPTY_TOOL_ACTIVITY;
    const start = Math.max(0, size - MAX_TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    text = buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return EMPTY_TOOL_ACTIVITY;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }

  const lines = text.split('\n');
  let hasTools = false;
  let sawNonRead = false;
  let sourceEdited = false;
  let testEdited = false;
  let testRan = false;
  let milestoneDocEdited = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    let entry: { type?: unknown; message?: { content?: unknown } };
    try {
      entry = JSON.parse(trimmed) as { type?: unknown; message?: { content?: unknown } };
    } catch {
      continue;
    }
    if (entry?.type === 'user') break;
    if (entry?.type !== 'assistant') continue;
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const tool = block as { type?: unknown; name?: unknown; input?: Record<string, unknown> };
      if (tool.type !== 'tool_use' || typeof tool.name !== 'string') continue;
      hasTools = true;
      if (!READ_ONLY_TOOLS.has(tool.name)) sawNonRead = true;
      const filePath = typeof tool.input?.file_path === 'string' ? tool.input.file_path : undefined;
      const command = typeof tool.input?.command === 'string' ? tool.input.command : undefined;
      if (FILE_WRITE_TOOLS.has(tool.name) && filePath) {
        const norm = filePath.replace(/\\/g, '/').toLowerCase();
        if (norm.includes('.nexpath/milestones/')) milestoneDocEdited = true;
        else if (TEST_FILE_RE.test(filePath)) testEdited = true;
        else if (!isNonAppEditPath(filePath)) sourceEdited = true;
      }
      if (tool.name === 'Bash' && command && commandSegments(command).some((seg) => TEST_RUN_RE.test(seg))) {
        testRan = true;
      }
    }
  }

  return {
    hasTools,
    readOnly: hasTools && !sawNonRead,
    sourceEdited,
    testEdited,
    testRan,
    milestoneDocEdited,
  };
}

export function isPlanOrQuestionPrompt(promptText: string, sourceEdited: boolean): boolean {
  if (PLAN_NEGATION_RE.test(promptText)) return true;
  if (PURE_QUESTION_RE.test(promptText) && !sourceEdited) return true;
  return QUOTED_QUESTION_RE.test(promptText) && promptText.includes('?');
}

export type MilestoneCompletionState = 'in_progress' | 'candidate_done';

/** Read-only check matching D18: all 3 milestone docs exist and all test-plan items are checked. */
export function inspectMilestoneCompletion(root: string, milestone: WorkflowMilestone): MilestoneCompletionState {
  try {
    if (!DOCUMENTS.every((file) => statSync(resolve(root, milestone.path, file), { throwIfNoEntry: false })?.isFile())) {
      return 'in_progress';
    }
    const testPlan = readFileSync(resolve(root, milestone.path, 'test-plan.md'), 'utf8');
    const checkedCount = (testPlan.match(/^\s*[-*]\s+\[[xX]\]/gm) ?? []).length;
    const uncheckedCount = (testPlan.match(/^\s*[-*]\s+\[\s\]/gm) ?? []).length;
    return checkedCount > 0 && uncheckedCount === 0 ? 'candidate_done' : 'in_progress';
  } catch {
    return 'in_progress';
  }
}

export function isLikelyNewMilestonePrompt(promptText: string): boolean {
  return NEW_MILESTONE_PHRASE_RE.test(promptText);
}

export type WorkflowContextResult = {
  band: 'plan' | 'execute' | 'neutral' | 'uncertain_light';
  conflict: boolean;
  suppressFullPrompt: boolean;
  notice?: string;
};

/**
 * Fuse existing Staging stage confidence with local turn tool activity (LLM-free).
 * Keeps planning/Q&A turns free of full coding guidance and flags plan-vs-edit conflicts.
 */
export function resolveWorkflowContext(input: {
  root: string;
  promptText: string;
  currentStage?: Stage;
  stageConfidence?: number;
  activity: TurnToolActivity;
  milestone?: WorkflowMilestone;
}): WorkflowContextResult {
  const { activity, promptText, currentStage, stageConfidence = 0, milestone } = input;
  const stageBand = currentStage ? recommendedModeBandForStage(currentStage) : undefined;
  const highConfStage = stageConfidence >= AGENT_MODE_MISMATCH_MIN_CONFIDENCE && stageBand !== undefined;
  const negOrQ = isPlanOrQuestionPrompt(promptText, activity.sourceEdited);

  // Level 5 planning/finished phases already ship safe non-coding prompts; keep them visible
  // and raise a conflict warning if application files were edited while in planning/finished.
  if (milestone && (milestone.phase === 'planning' || milestone.phase === 'finished')) {
    if (activity.sourceEdited) {
      return {
        band: 'plan',
        conflict: true,
        suppressFullPrompt: false,
        notice: `Conflict detected: the milestone is in ${milestone.phase} phase, but application files were edited this turn. Pause and confirm before continuing.`,
      };
    }
    return { band: 'plan', conflict: false, suppressFullPrompt: false };
  }

  if (activity.sourceEdited && (negOrQ || (highConfStage && stageBand === 'plan'))) {
    return {
      band: 'plan',
      conflict: true,
      suppressFullPrompt: false,
      notice: 'Conflict detected: your prompt looks like planning/no-code, but application files were edited this turn. Pause and confirm before continuing.',
    };
  }

  if (!activity.sourceEdited && !activity.testEdited && negOrQ) {
    return { band: 'plan', conflict: false, suppressFullPrompt: true };
  }

  let band: WorkflowContextResult['band'];
  let suppressFullPrompt = false;
  if (highConfStage) {
    if (stageBand === 'execute' && activity.readOnly) {
      band = 'plan';
      suppressFullPrompt = true;
    } else if (stageBand === 'plan') {
      band = 'plan';
      suppressFullPrompt = true;
    } else {
      band = stageBand === 'execute' ? 'execute' : 'neutral';
    }
  } else if (activity.readOnly) {
    band = 'plan';
    suppressFullPrompt = true;
  } else if (activity.testEdited || activity.testRan || activity.sourceEdited) {
    band = 'execute';
  } else {
    band = 'uncertain_light';
  }

  const notice =
    input.milestone?.phase === 'implementation'
    && inspectMilestoneCompletion(input.root, input.milestone) === 'candidate_done'
    && isLikelyNewMilestonePrompt(promptText)
      ? `The active milestone (${input.milestone.path}) looks complete (all 3 docs present and all test-plan items checked). Say \`finish milestone\` then \`start milestone: <goal>\` if this is a new milestone, or continue here if it is a follow-up.`
      : undefined;

  return { band, conflict: false, suppressFullPrompt: notice ? false : suppressFullPrompt, notice };
}

export type WorkflowTransitionReason =
  | 'explicit_command'
  | 'conflict'
  | 'level_change'
  | 'milestone_done_hint'
  | 'task_start'
  | 'phase_shift'
  | 'silent_phase'
  | 'already_shown'
  | 'cooldown'
  | 'muted'
  | 'degraded'
  | 'waiting_confirmation';

export interface WorkflowTransitionResult {
  nextTask: WorkflowTaskState;
  show: boolean;
  reason: WorkflowTransitionReason;
  conflict: boolean;
  notice?: string;
  isNewTask: boolean;
}

function stageToTaskPhase(stage?: Stage): 'exploring' | 'building' | 'testing' | undefined {
  if (!stage) return undefined;
  if (stage === 'implementation') return 'building';
  if (stage === 'review_testing' || stage === 'release') return 'testing';
  if (stage === 'idea' || stage === 'prd' || stage === 'architecture' || stage === 'task_breakdown') {
    return 'exploring';
  }
  return undefined;
}

/**
 * Stateful, LLM-free transition gate combining PE's event-based gating principles
 * (transition trigger, cooldown, degraded-no-fire, charge-on-show) with sticky
 * task state (bounce-backs, mute-until-new-task, and 2-turn fallback without transcripts).
 */
export function evaluateWorkflowTransition(input: {
  root: string;
  promptIndex: number;
  promptText: string;
  level: MaturityLevel;
  prevTask: WorkflowTaskState;
  currentStage?: Stage;
  stageConfidence?: number;
  lastStageDegraded?: boolean;
  taskShifted?: boolean;
  hasExplicitDirective?: boolean;
  activity: TurnToolActivity;
  milestone?: WorkflowMilestone;
}): WorkflowTransitionResult {
  const {
    root,
    promptIndex,
    promptText,
    level,
    prevTask,
    currentStage,
    stageConfidence = 0,
    lastStageDegraded = false,
    taskShifted = false,
    hasExplicitDirective = false,
    activity,
    milestone,
  } = input;

  // 1. Explicit Level 5 milestone commands always show and update task phase.
  if (hasExplicitDirective) {
    const phase: WorkflowTaskPhase =
      milestone?.phase === 'finished'
        ? 'done'
        : milestone?.phase === 'implementation'
          ? 'building'
          : 'exploring';
    const nextTask: WorkflowTaskState = {
      phase,
      shownForTask: phase === 'building',
      shownForPhase: phase === 'building' ? 'building' : undefined,
      mutedUntilNewTask: false,
      lastPopupPromptIndex: prevTask.lastPopupPromptIndex,
      lastShownLevel: prevTask.lastShownLevel,
      pendingStage: undefined,
      milestonePath: milestone?.path,
    };
    return { nextTask, show: true, reason: 'explicit_command', conflict: false, isNewTask: false };
  }

  const stageBucket = stageToTaskPhase(currentStage);
  const highConfStage = !lastStageDegraded
    && stageConfidence >= AGENT_MODE_MISMATCH_MIN_CONFIDENCE
    && stageBucket !== undefined;
  const negOrQ = isPlanOrQuestionPrompt(promptText, activity.sourceEdited);
  const hasSourceEdit = activity.sourceEdited;
  const hasTestSignal = activity.testEdited || activity.testRan;

  // 2. Safety overrides: conflicts always bypass mute and cooldown.
  if (milestone && (milestone.phase === 'planning' || milestone.phase === 'finished') && hasSourceEdit) {
    return {
      nextTask: { ...prevTask, milestonePath: milestone.path },
      show: true,
      reason: 'conflict',
      conflict: true,
      notice: `Conflict detected: the milestone is in ${milestone.phase} phase, but application files were edited this turn. Pause and confirm before continuing.`,
      isNewTask: false,
    };
  }
  if (hasSourceEdit && (negOrQ || (highConfStage && stageBucket === 'exploring'))) {
    return {
      nextTask: { ...prevTask, milestonePath: milestone?.path ?? prevTask.milestonePath },
      show: true,
      reason: 'conflict',
      conflict: true,
      notice: 'Conflict detected: your prompt looks like planning/no-code, but application files were edited this turn. Pause and confirm before continuing.',
      isNewTask: false,
    };
  }

  // 3. Level 5 candidate-done milestone + likely new feature prompt.
  const milestoneDoneHint =
    milestone?.phase === 'implementation'
    && inspectMilestoneCompletion(root, milestone) === 'candidate_done'
    && isLikelyNewMilestonePrompt(promptText);
  if (milestoneDoneHint) {
    return {
      nextTask: {
        ...prevTask,
        phase: 'done',
        mutedUntilNewTask: false,
        pendingStage: undefined,
        milestonePath: milestone.path,
      },
      show: true,
      reason: 'milestone_done_hint',
      conflict: false,
      notice: `The active milestone (${milestone.path}) looks complete (all 3 docs present and all test-plan items checked). Say \`finish milestone\` then \`start milestone: <goal>\` if this is a new milestone, or continue here if it is a follow-up.`,
      isNewTask: true,
    };
  }

  // 4. Detect a new task and reset per-task dedup/mute (keep lastShownLevel & lastPopupPromptIndex).
  const milestoneSwitched = Boolean(milestone?.path && prevTask.milestonePath && milestone.path !== prevTask.milestonePath);
  const phraseNewTask = prevTask.phase !== 'idle'
    && isLikelyNewMilestonePrompt(promptText)
    && (prevTask.shownForTask || prevTask.mutedUntilNewTask);
  const isNewTask = taskShifted || milestoneSwitched || phraseNewTask;

  let task: WorkflowTaskState = isNewTask
    ? {
      phase: 'idle',
      shownForTask: false,
      shownForPhase: undefined,
      mutedUntilNewTask: false,
      lastPopupPromptIndex: prevTask.lastPopupPromptIndex,
      lastShownLevel: prevTask.lastShownLevel,
      pendingStage: undefined,
      milestonePath: milestone?.path,
    }
    : {
      ...prevTask,
      milestonePath: milestone?.path ?? prevTask.milestonePath,
    };

  // Level changed mid-task: lift mute and allow re-guidance for the active phase.
  const levelChanged = task.lastShownLevel !== undefined && task.lastShownLevel !== level;
  if (levelChanged) {
    task = {
      ...task,
      mutedUntilNewTask: false,
      shownForPhase: undefined,
    };
  }

  // Keep Level 5 planning/finished phases quiet for normal follow-up prompts once shown;
  // if a deferred explicit milestone start/finish has not been surfaced yet, show it now.
  if (milestone && (milestone.phase === 'planning' || milestone.phase === 'finished')) {
    const phase: WorkflowTaskPhase = milestone.phase === 'finished' ? 'done' : 'exploring';
    const deferredUnshown = prevTask.milestonePath !== milestone.path
      || (milestone.phase === 'finished' && prevTask.phase !== 'done');
    if (deferredUnshown) {
      return {
        nextTask: { ...task, phase, pendingStage: undefined, milestonePath: milestone.path },
        show: true,
        reason: 'explicit_command',
        conflict: false,
        isNewTask,
      };
    }
    return {
      nextTask: { ...task, phase, pendingStage: undefined },
      show: false,
      reason: 'silent_phase',
      conflict: false,
      isNewTask,
    };
  }

  // 5. Update sticky task phase.
  let nextPhase: WorkflowTaskPhase = task.phase;
  let pendingStage: WorkflowTaskState['pendingStage'] = undefined;
  let degradedBlocked = false;

  if (hasSourceEdit) {
    nextPhase = 'building';
  } else if (hasTestSignal && !negOrQ) {
    nextPhase = 'testing';
  } else if (negOrQ) {
    // Explicit planning / no-code prompt — bounce back silently to exploring.
    nextPhase = 'exploring';
  } else if (activity.readOnly) {
    // A single Read turn mid-coding stays sticky unless high-conf stage confirms exploring.
    if (task.phase === 'idle' || (highConfStage && stageBucket === 'exploring')) {
      nextPhase = 'exploring';
    }
  } else if (!activity.hasTools) {
    // No transcript tool activity (e.g. non-Claude agent or text-only turn).
    if (lastStageDegraded) {
      degradedBlocked = true;
    } else if (highConfStage && stageBucket) {
      if (stageBucket === 'exploring') {
        if (task.phase === 'idle') {
          nextPhase = 'exploring';
        } else if (task.pendingStage === 'exploring') {
          nextPhase = 'exploring';
        } else if (task.phase !== 'exploring') {
          pendingStage = 'exploring';
        }
      } else if (task.phase === stageBucket) {
        nextPhase = stageBucket;
      } else if (task.pendingStage === stageBucket) {
        nextPhase = stageBucket;
      } else {
        // Require 2 consecutive turns agreeing before switching without tool evidence.
        pendingStage = stageBucket;
      }
    }
  }

  const nextTask: WorkflowTaskState = {
    ...task,
    phase: nextPhase,
    pendingStage,
  };

  // 6. Decide whether to show (3-moment rule, no toggles).
  if (levelChanged && (nextPhase === 'building' || nextPhase === 'testing')) {
    return { nextTask, show: true, reason: 'level_change', conflict: false, isNewTask };
  }
  if (nextTask.mutedUntilNewTask) {
    return { nextTask, show: false, reason: 'muted', conflict: false, isNewTask };
  }
  if (degradedBlocked) {
    return { nextTask, show: false, reason: 'degraded', conflict: false, isNewTask };
  }
  if (nextPhase === 'idle' || nextPhase === 'exploring' || nextPhase === 'done') {
    return {
      nextTask,
      show: false,
      reason: pendingStage ? 'waiting_confirmation' : 'silent_phase',
      conflict: false,
      isNewTask,
    };
  }

  const inCooldown = !isNewTask
    && nextTask.lastPopupPromptIndex !== undefined
    && (promptIndex - nextTask.lastPopupPromptIndex) < WORKFLOW_POPUP_COOLDOWN_TURNS;

  if (!nextTask.shownForTask && nextPhase === 'building') {
    return inCooldown
      ? { nextTask, show: false, reason: 'cooldown', conflict: false, isNewTask }
      : { nextTask, show: true, reason: 'task_start', conflict: false, isNewTask };
  }
  if (nextTask.shownForTask && nextPhase === 'testing' && nextTask.shownForPhase !== 'testing' && level >= 3) {
    return inCooldown
      ? { nextTask, show: false, reason: 'cooldown', conflict: false, isNewTask }
      : { nextTask, show: true, reason: 'phase_shift', conflict: false, isNewTask };
  }
  if (!nextTask.shownForTask && nextPhase === 'testing' && level >= 3) {
    return inCooldown
      ? { nextTask, show: false, reason: 'cooldown', conflict: false, isNewTask }
      : { nextTask, show: true, reason: 'task_start', conflict: false, isNewTask };
  }

  return { nextTask, show: false, reason: 'already_shown', conflict: false, isNewTask };
}
