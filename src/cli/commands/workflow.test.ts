import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveRecord } from '../../decision-session/content-template-engine.js';
import { autogenAwareLookup } from '../../decision-session/content-template-source.js';
import { runPromptEnhancementSettingsChooserV1 } from '../../prompt-enhancement/cli-settings-shortcut.js';
import { closeStore, openStore } from '../../store/db.js';
import { readWorkflow } from '../../store/nexpath-files.js';
import { emptyWorkflow, USER_WORKFLOW } from '../../store/workflow-topics.js';
import { buildPromptEnhancementSettingsControlV1 } from '../shared/pe-settings-control.js';
import { workflowAction } from './workflow.js';

let root: string;
let db: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nexpath-workflow-cli-'));
  db = join(root, 'store.db');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it('sets, shows and resets a workflow through a real on-disk store and file', async () => {
  const options = { db, project: root };
  const output: string[] = [];
  const write = (line: string) => { output.push(line); };
  const sections = emptyWorkflow();
  sections[1].steps = ['plan tests', 'run tests'];
  sections[5].steps = ['review results (learned)'];
  await workflowAction('set', options, { editor: async () => sections, write });
  expect(readWorkflow(root)).toEqual(sections);
  const store = await openStore(db);
  try {
    expect(resolveRecord(autogenAwareLookup(store, root, USER_WORKFLOW))).toMatchObject({
      source: 'uploaded', record: { sections },
    });
  } finally {
    closeStore(store);
  }
  await workflowAction('show', options, { write });
  await workflowAction('learned', options, { write });
  expect(output.join('')).toContain('Source: custom + learned');
  expect(output.join('')).toContain('## Testing\n- plan tests\n- run tests');
  expect(output.at(-1)).toBe('- review results (learned)\n');
  await workflowAction('reset', options, { write });
  await workflowAction('show', options, { write });
  expect(output.at(-1)).toContain('Source: default');
  await workflowAction('set', options, { editor: async () => emptyWorkflow(), write });
  await workflowAction('show', options, { write });
  expect(output.at(-1)).toContain('Source: default');
});

it('edits through Ctrl+T, keeps the topic order on paste/reorder, and discards Esc edits', async () => {
  const store = await openStore(db);
  try {
    const control = buildPromptEnhancementSettingsControlV1(store, root);
    const frames: string[] = [];
    const down = '\u001b[B';
    const open = [down, down, down, '\r'];
    const run = (...keys: string[]) => runPromptEnhancementSettingsChooserV1({
      control,
      readKey: async () => {
        const key = keys.shift();
        if (key === undefined) throw new Error('Test exhausted its input');
        return key;
      },
      paint: (frame) => { frames.push(frame); },
    });
    const outcome = await run(...open, down, down, down, '\u001b[200~', 'first\rsecond', '\u001b[201~',
      '\u001b[1;5A', '\n', 'third', '\r', '\u001b');
    expect(outcome.saved).toEqual([{ setting: 'workflow', value: 'saved' }]);
    expect(frames.some((frame) => frame.includes('◆ NEXPATH CLI · Set workflow'))).toBe(true);
    const original = readWorkflow(root);
    expect(original?.[3].steps).toEqual(['second', 'third', 'first']);
    await run(...open, 'discard me', '\u001b', '\u001b');
    expect(readWorkflow(root)).toEqual(original);
  } finally {
    closeStore(store);
  }
});

it('saves the project strictness from the Ctrl+T slider only on Enter', async () => {
  const store = await openStore(db);
  try {
    const control = buildPromptEnhancementSettingsControlV1(store, root);
    const frames: string[] = [];
    const right = '\u001b[C';
    const open = ['\u001b[B', '\u001b[B', '\r'];
    const run = (...keys: string[]) => runPromptEnhancementSettingsChooserV1({
      control,
      readKey: async () => {
        const key = keys.shift();
        if (key === undefined) throw new Error('Test exhausted its input');
        return key;
      },
      paint: (frame) => { frames.push(frame); },
    });
    await run(...open, '\u001b[D', '\u001b', '\u001b');
    expect(control.readLevel?.()).toBe(2);
    await run(...open, right, right, right, right, '\r', '\u001b');
    expect(control.readLevel?.()).toBe(5);
    expect(buildPromptEnhancementSettingsControlV1(store, join(root, 'other')).readLevel?.()).toBe(2);
    expect(frames.join('\n')).toContain('Strictness level — 5');
    expect(frames.join('\n')).toContain('spec.md, implementation.md and test-plan.md');
  } finally {
    closeStore(store);
  }
});
