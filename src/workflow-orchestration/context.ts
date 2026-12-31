import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { AGENT_MODE_MISMATCH_MIN_CONFIDENCE } from '../classifier/agent-mode-mismatch.js';
import { recommendedModeBandForStage } from '../classifier/task-mode-fit.js';
import type { Stage } from '../classifier/types.js';
import type { WorkflowMilestone } from './milestones.js';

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
