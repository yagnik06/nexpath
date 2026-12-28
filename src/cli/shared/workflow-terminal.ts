import { emitKeypressEvents } from 'node:readline';
import { openPromptEnhancementInteractiveConsoleV1 } from '../../prompt-enhancement/cli-submit-popup.js';

export interface WorkflowTerminal {
  readKey: (signal?: AbortSignal) => Promise<string>;
  paint: (frame: string) => void;
  rows?: () => number;
  columns?: () => number;
  bracketedPaste?: (enabled: boolean) => void;
}

export async function withWorkflowTerminal<T>(run: (terminal: WorkflowTerminal) => Promise<T>): Promise<T | undefined> {
  const streams = openPromptEnhancementInteractiveConsoleV1();
  if (!streams) return undefined;
  const { input, output, owned } = streams;
  const wasRaw = input.isRaw;
  const wasPaused = input.isPaused();
  const queue: string[] = [];
  let pending: ((key: string) => void) | undefined;
  let closed = false;
  let visible = false;
  const onKey = (text: string | undefined, key?: { sequence?: string }) => {
    const sequence = key?.sequence ?? text ?? '';
    if (!pending) {
      queue.push(sequence);
      return;
    }
    const deliver = pending;
    pending = undefined;
    deliver(sequence);
  };
  const onClose = () => {
    closed = true;
    pending?.('\u0003');
    pending = undefined;
  };
  try {
    emitKeypressEvents(input);
    input.on('keypress', onKey);
    input.once('end', onClose);
    input.once('error', onClose);
    input.setRawMode(true);
    input.resume();
    return await run({
      readKey: (signal) => new Promise((resolve) => {
        if (closed || signal?.aborted) resolve('\u0003');
        else if (queue.length) resolve(queue.shift()!);
        else {
          const abort = () => {
            pending = undefined;
            resolve('\u0003');
          };
          pending = (key) => {
            signal?.removeEventListener('abort', abort);
            resolve(key);
          };
          signal?.addEventListener('abort', abort, { once: true });
        }
      }),
      paint: (frame) => {
        if (!visible) output.write('\u001b[?1049h\u001b[?25l');
        visible = true;
        output.write(`\u001b[H\u001b[2J${frame}`);
      },
      rows: () => output.rows || 24,
      columns: () => output.columns || 80,
      bracketedPaste: (enabled) => { output.write(enabled ? '\u001b[?2004h' : '\u001b[?2004l'); },
    });
  } finally {
    onClose();
    input.off('keypress', onKey);
    input.off('end', onClose);
    input.off('error', onClose);
    try {
      if (visible) output.write('\u001b[?25h\u001b[?1049l');
      input.setRawMode(wasRaw);
    } finally {
      if (owned) {
        input.destroy();
        output.destroy();
      } else if (wasPaused || !wasRaw) {
        input.pause();
      }
    }
  }
}
