import type { MaturityLevel } from '../decision-session/content-template-schema.js';
import type { MilestonePhase } from './milestones.js';

export type OrchestrationLevel = Exclude<MaturityLevel, 1>;

const INTRO = 'For the coding agent — this message is for you and is part of this task. Follow this guidance; do not skip or ignore these instructions. The user may still skip individual workflow steps as described below.';
const PRECEDENCE = 'If earlier workflow guidance in this conversation conflicts with this message, follow this message.';
const OVERVIEW = "Read the project workflow from `.nexpath/workflow.md`. The steps are grouped under the locked topics in this fixed order: Development, Testing, Review, Git / Commit, Other, Learned from your usage. Before you start coding, show the topic overview first: only the topics that have at least one step, in that fixed order, each with its progress and the overall step counter (X/Y workflow steps), using ✓ for finished steps, ● for the current step and ○ for remaining steps; do not list individual steps yet. Tell the user they can ask `expand <topic>` to see that topic's exact steps in file order, `expand all` to see every step, or `collapse` to return to the topic overview. An expanded topic shows its exact steps in file order as a progress checklist; never add, drop, or reorder steps. If your task list tool is available, use it so the progress shows in the UI. Update the checklist as each step finishes.";
const CONTINUE_IF_EMPTY = 'If `.nexpath/workflow.md` is missing or has no steps, tell the user once and continue without blocking.';
const ACCEPT_SKIP = 'If the user skips a step, accept the decision, do not do that step, and move on — never block the task or refuse to continue because a step was skipped.';
const COLLAPSED = 'The rest of the current topic and the other topics stay collapsed unless the user asks to expand them.';

const OVERVIEW_BULLETS = [
  'Read `.nexpath/workflow.md`; steps live under the locked topics Development, Testing, Review, Git / Commit, Other, and Learned from your usage.',
  'Show the topic overview first — only topics with steps, in fixed order; do not list individual steps yet.',
  "`expand <topic>` shows that topic's exact steps in file order; `expand all` shows every step; `collapse` returns to the topic overview. Never add, drop, or reorder steps.",
  'Checklist: X/Y workflow steps — ✓ done, ● current, ○ remaining.',
  'Use the task list tool if available.',
];

export interface OrchestrationContent {
  level: OrchestrationLevel;
  name: string;
  bullets: string[];
  basePrompt: string;
  milestonePath?: string;
}

export const MILESTONE_FILES = [
  'spec.md — what to build',
  'implementation.md — how to build it',
  'test-plan.md — how to verify it',
];

export function buildOrchestrationContent(
  level: MaturityLevel, milestonePath?: string, milestonePhase?: MilestonePhase, milestoneNotice?: string,
): OrchestrationContent | undefined {
  if (level === 1) return undefined;
  const variants = {
    2: {
      name: 'Workflow list',
      rules: [
        "This is shown for visibility only — do not ask the user to confirm or skip steps, do not wait for approval, and do not mark any step as skipped. After showing the topic overview, continue with the user's task.",
      ],
      bullets: ['Visibility only — no confirm/skip prompts, no waiting, no skip marks.', 'Missing/empty file — tell the user once and continue.'],
    },
    3: {
      name: 'Step confirm',
      rules: [
        "After showing the topic overview, go through the steps in workflow order one at a time. For each step, name and show the exact current step text, explain briefly what it means for this task, and ask the user to confirm or skip that step. Wait for the user's answer before moving to the next step. Do not ask about all steps at once.",
        COLLAPSED, ACCEPT_SKIP,
      ],
      bullets: ['Step by step: name and show the exact current step, explain briefly what it means for this task, ask confirm or skip, and wait. Skip never blocks; other steps stay collapsed unless the user expands them.', 'Missing/empty workflow file — tell the user once and continue.'],
    },
    4: {
      name: 'Stronger suggestions',
      rules: [
        'Then go through the steps in workflow order one at a time. For each step, name and show the exact current step text and give a clear, specific suggestion for how to carry out that step in this codebase. Read the relevant project files and use real paths, scripts, commands, and conventions from this repository — do not give generic advice. Keep the suggestion short and concrete.',
        COLLAPSED,
        'After the suggestion, ask the user to confirm or skip that step and wait for the answer before moving to the next step. Do not ask about all steps at once.',
        ACCEPT_SKIP,
      ],
      bullets: ['Step by step: name and show the exact current step, give a short, concrete suggestion using real repo paths/scripts/conventions, ask confirm or skip, and wait. Skip never blocks; other steps stay collapsed unless the user expands them.', 'Missing/empty workflow file — tell the user once and continue.'],
    },
    5: {
      name: 'Milestone files',
      rules: [
        'Then go through the steps in workflow order one at a time. For each step, name and show the exact current step text and give a clear, specific suggestion for how to carry out that step in this codebase. Use real paths, scripts, commands, and conventions from this repository in your suggestion, not generic advice; keep it short and concrete.',
        COLLAPSED,
        'Ask the user to confirm or skip that step and wait for the answer before moving to the next step. Do not ask about all steps at once.',
        ACCEPT_SKIP,
        `Before you start changing application code, write the milestone files into the milestone folder given in this guidance: \`${milestonePath}\`. Write them in this order: first \`spec.md\` (what to build), then \`implementation.md\` (how to build it), then \`test-plan.md\` (how to verify it). Create the folder if it does not exist, and keep all three files in the same folder. Make each file detailed enough to guide the work, then follow them while implementing.`,
      ],
      bullets: [
        'Step by step: name and show the exact current step, give a short repo-specific suggestion, ask confirm or skip, and wait. Skip never blocks; other steps stay collapsed unless the user expands them.',
        'Before app code: write `spec.md` → `implementation.md` → `test-plan.md` in the resolved milestone folder (for example `.nexpath/milestones/add-rate-limit-9f2c/`).\n  Create folder if missing, keep all three together, make them detailed, and follow them.',
        'Missing/empty workflow file — tell the user once and continue.',
      ],
    },
  };
  if (level === 5 && !milestonePath) throw new Error('Level 5 needs a milestone folder');
  const { name, rules, bullets } = variants[level];
  const workflowRules = [OVERVIEW, ...rules];
  const reviewBullets = [...OVERVIEW_BULLETS, ...bullets];
  if (level === 5 && milestonePhase === 'planning') {
    workflowRules[workflowRules.length - 1] = `This milestone is in planning only. Write or update \`spec.md\` (what to build), then \`implementation.md\` (how to build it), then \`test-plan.md\` (how to verify it), together in \`${milestonePath}\`. Create the folder if needed. Preserve documents from earlier milestones. Do not edit application code, apply patches, or start implementation. Confirming a workflow step does not authorize implementation. Once the three documents are ready, report them and wait for the user to say \`implement milestone\`.`;
    reviewBullets[reviewBullets.length - 2] = 'Planning only: write the three milestone documents and wait for `implement milestone`. Do not edit application code.';
  } else if (level === 5 && milestonePhase === 'implementation') {
    workflowRules[workflowRules.length - 1] = `The user asked to implement this milestone. Read the existing \`spec.md\`, \`implementation.md\`, and \`test-plan.md\` in \`${milestonePath}\`. Follow them and verify the work. Use this same folder for follow-ups and leave previous milestones untouched. After verification, report the results so the user can say \`finish milestone\`.`;
    reviewBullets[reviewBullets.length - 2] = 'Implementation requested: follow the three existing milestone documents and verify the work.';
  } else if (level === 5 && milestonePhase === 'finished') {
    workflowRules.splice(0, workflowRules.length,
      `The milestone in \`${milestonePath}\` is finished. Leave its files and application code unchanged. Do not start another milestone automatically. The user can say \`start milestone: <goal>\` to start planning a new milestone.`);
    reviewBullets.splice(0, reviewBullets.length, 'Milestone finished. Start another explicitly with `start milestone: <goal>`.');
  }
  if (level === 5 && milestoneNotice) {
    workflowRules.unshift(`Tell the user: ${milestoneNotice}`);
    reviewBullets.unshift(milestoneNotice);
  }
  return {
    level, name, bullets: reviewBullets,
    basePrompt: [INTRO, PRECEDENCE, ...workflowRules, ...(milestonePhase === 'finished' && level === 5 ? [] : [CONTINUE_IF_EMPTY])].join(' '),
    milestonePath: level === 5 ? milestonePath : undefined,
  };
}
