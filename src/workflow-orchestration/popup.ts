import type { WorkflowTerminal } from '../cli/shared/workflow-terminal.js';
import { MILESTONE_FILES, type OrchestrationContent } from './base-prompts.js';

export const ORCHESTRATION_COUNTDOWN_MS = 6000;
export type OrchestrationOutcome = 'agree' | 'timeout' | 'skip' | 'cancel';

const SGR = { background: '\u001b[40m', blue: '\u001b[94m', reset: '\u001b[0m' };
const REVIEW_TITLE = '⚡ Workflow Orchestration';
const REVIEW_NOTE = 'Agree sends the message above to the coding agent.';

function action(label: string, focused: boolean): string {
  return focused ? `[❯ ${label}]` : `[ ${label} ]`;
}

export function renderOrchestrationBanner(remainingMs: number, focus: number): string {
  const seconds = Math.min(6, Math.max(0, Math.ceil(remainingMs / 1000)));
  const bar = '━'.repeat(seconds) + '─'.repeat(6 - seconds);
  return `${SGR.background}${SGR.blue}⚡ Workflow Orchestration ready (6 s to cancel)${SGR.reset}\n`
    + `${SGR.background}${bar} ${seconds}s   ${action('Compare', focus === 0)} ${action('Cancel', focus === 1)}${SGR.reset}`;
}

function wrap(line: string, width: number): string[] {
  const result: string[] = [];
  while (line.length > width) {
    const space = line.lastIndexOf(' ', width);
    const cut = space > 0 ? space : width;
    result.push(line.slice(0, cut));
    line = line.slice(cut).trimStart();
  }
  result.push(line);
  return result;
}

export function renderOrchestrationReview(
  content: OrchestrationContent, dimensions: { rows: number; columns: number }, requestedOffset = 0, focus = 0,
): { frame: string; offset: number; page: number; maxOffset: number } {
  const width = Math.max(12, Math.min(96, dimensions.columns - 2));
  const body = [
    'REVIEW ONLY — this message is for your coding agent, not for you. Review it, then Agree or Skip.',
    '', `Level ${content.level} · ${content.name}`, '',
    'What the coding agent is asked to do', ...content.bullets.map((bullet) => `• ${bullet}`), '',
    'Message sent to the coding agent (base prompt)', content.basePrompt, '',
    'Workflow file: `.nexpath/workflow.md`',
    ...(content.milestonePath ? ['', `Milestone folder: ${content.milestonePath}`, ...MILESTONE_FILES] : []),
  ].flatMap((line) => line.split('\n').flatMap((part) => wrap(part, width)));
  const footer = wrap(REVIEW_NOTE, width);
  const page = Math.max(1, Math.min(20, dimensions.rows - 4 - footer.length));
  const maxOffset = Math.max(0, body.length - page);
  const offset = Math.min(maxOffset, Math.max(0, requestedOffset));
  const window = body.slice(offset, offset + page);
  const remaining = maxOffset - offset;
  const margin = ' '.repeat(Math.max(0, Math.floor((dimensions.columns - width) / 2)));
  const lines = [
    REVIEW_TITLE,
    offset > 0 ? `↑ ${offset} more lines` : '',
    ...window, ...Array<string>(page - window.length).fill(''),
    remaining > 0 ? `↓ ${remaining} more lines` : '',
    `${action('Skip', focus === 0)} ${action('Agree', focus === 1)}`,
    ...footer,
  ];
  return {
    frame: lines.map((line) => `${margin}${SGR.background}${line.padEnd(width)}${SGR.reset}`).join('\n'),
    offset, page, maxOffset,
  };
}

export async function runOrchestrationPopup(
  terminal: WorkflowTerminal, content: OrchestrationContent,
): Promise<OrchestrationOutcome> {
  let focus = 0;
  const deadline = Date.now() + ORCHESTRATION_COUNTDOWN_MS;
  let settle!: (outcome: 'timeout') => void;
  let fail!: (error: unknown) => void;
  const timeout = new Promise<'timeout'>((resolve, reject) => { settle = resolve; fail = reject; });
  const tick = (): void => terminal.paint(renderOrchestrationBanner(deadline - Date.now(), focus));
  const timer = setTimeout(() => settle('timeout'), ORCHESTRATION_COUNTDOWN_MS);
  const ticker = setInterval(() => {
    try { tick(); } catch (error) { fail(error); }
  }, 1000);
  const controller = new AbortController();
  try {
    tick();
    for (;;) {
      const result = await Promise.race([
        timeout, terminal.readKey(controller.signal).then((key) => ({ key })),
      ]);
      if (result === 'timeout') return result;
      const { key } = result;
      if (key === '\u001b' || key === '\u0003' || key.toLowerCase() === 'x') return 'cancel';
      if (key === '\r' && focus === 1) return 'cancel';
      if (key === '\r' || key.toLowerCase() === 'c') break;
      if (key === '\u001b[C' || key === '\u001b[B' || key === '\t') focus = 1;
      if (key === '\u001b[D' || key === '\u001b[A') focus = 0;
      tick();
    }
  } finally {
    controller.abort();
    clearInterval(ticker);
    clearTimeout(timer);
  }

  focus = 0;
  let offset = 0;
  for (;;) {
    const view = renderOrchestrationReview(content, {
      rows: terminal.rows?.() ?? 24, columns: terminal.columns?.() ?? 80,
    }, offset, focus);
    terminal.paint(view.frame);
    const key = await terminal.readKey();
    offset = view.offset;
    if (key === '\u001b' || key === '\u0003' || key.toLowerCase() === 's') return 'skip';
    if (key === '\r') return focus === 0 ? 'skip' : 'agree';
    if (key.toLowerCase() === 'a') return 'agree';
    if (key === '\u001b[C' || key === '\u001b[D' || key === '\t') focus = 1 - focus;
    if (key === '\u001b[A') offset--;
    if (key === '\u001b[B') offset++;
    if (key === '\u001b[5~') offset -= view.page;
    if (key === '\u001b[6~') offset += view.page;
    if (key === '\u001b[H') offset = 0;
    if (key === '\u001b[F') offset = view.maxOffset;
  }
}
