import {
  buildPromptEnhancementMultilineEditorStateV1, decodePromptEnhancementEditorInputV1,
  reducePromptEnhancementMultilineEditorV1,
} from '../../prompt-enhancement/multiline-editor.js';
import { isWorkflowStep, type WorkflowSection } from '../../store/workflow-topics.js';
import type { WorkflowTerminal } from './workflow-terminal.js';

export function workflowSteps(text: string): string[] {
  return text.split(/\r\n?|\n/).map((line) => line.trim().replace(/^-\s+/, '')).filter(isWorkflowStep);
}

export async function editWorkflow(
  sections: WorkflowSection[], terminal: WorkflowTerminal,
): Promise<WorkflowSection[] | undefined> {
  let active = 0;
  const editors = sections.map(({ topic, steps }) => buildPromptEnhancementMultilineEditorStateV1({
    identity: { enhancementId: topic, currentBodyId: topic, bodyRevision: 0, validationDecisionId: topic },
    enhancedBodyText: steps.join('\n'),
    focusedField: 'enhanced_body', fieldWidth: 70, viewportRows: 8,
  }));
  terminal.bracketedPaste?.(true);
  try {
    for (;;) {
      const lines = editors.flatMap(({ buffers }, index) => {
        const { text, cursor } = buffers.enhanced_body;
        const display = index === active ? `${text.slice(0, cursor)}▏${text.slice(cursor)}` : text;
        return [`${index === active ? '❯' : ' '} ${sections[index].topic}`, ...display
          .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '').split('\n').map((line) => `    - ${line}`)];
      });
      const current = lines.findIndex((line) => line.startsWith('    - ') && line.includes('▏'));
      const available = Math.max(2, (terminal.rows?.() ?? 24) - 4);
      const start = Math.max(0, current - available + 2);
      terminal.paint([
        '◆ NEXPATH CLI · Set workflow', ...lines.slice(start, start + available),
        '↑↓ topics · Ctrl+J new line · Ctrl+↑/↓ reorder · Enter save · Esc cancel',
      ].join('\n'));
      let raw = await terminal.readKey();
      if (raw === '\u0003' || raw === '\u001b') return undefined;
      if (raw === '\r') return sections.map(({ topic }, index) => ({
        topic, steps: workflowSteps(editors[index].buffers.enhanced_body.text),
      }));
      if (raw === '\u001b[200~') {
        raw = '';
        for (;;) {
          const part = await terminal.readKey();
          if (part === '\u0003') return undefined;
          if (part === '\u001b[201~') break;
          raw += part;
        }
        raw = raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
      }
      const command = decodePromptEnhancementEditorInputV1(raw, 'enhanced_body');
      if (command.type === 'plain_up' || command.type === 'plain_down') {
        active = Math.max(0, Math.min(editors.length - 1, active + (command.type === 'plain_up' ? -1 : 1)));
      } else if (command.type === 'move_visual_up' || command.type === 'move_visual_down') {
        const editor = editors[active];
        const buffer = editor.buffers.enhanced_body;
        const rows = buffer.text.split('\n');
        const prefix = buffer.text.slice(0, buffer.cursor).split('\n');
        const from = prefix.length - 1;
        const to = from + (command.type === 'move_visual_up' ? -1 : 1);
        if (to < 0 || to >= rows.length) continue;
        [rows[from], rows[to]] = [rows[to], rows[from]];
        const cursor = rows.slice(0, to).reduce((length, line) => length + line.length + 1, 0)
          + prefix[from].length;
        editor.buffers.enhanced_body = { ...buffer, text: rows.join('\n'), cursor };
      } else {
        editors[active] = reducePromptEnhancementMultilineEditorV1(editors[active], command).state;
      }
    }
  } finally {
    terminal.bracketedPaste?.(false);
  }
}
