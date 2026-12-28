import type { Command } from 'commander';
import { text } from 'node:stream/consumers';
import { resolve } from 'node:path';
import { closeStore, openStore, withReleasedStoreLockV1, type Store } from '../../store/db.js';
import { formatWorkflow, parseWorkflow } from '../../store/nexpath-files.js';
import { getLearnedWorkflowEvidence, getProjectWorkflow, saveProjectWorkflow } from '../../store/project-workflow.js';
import { emptyWorkflow, type WorkflowSection } from '../../store/workflow-topics.js';
import { editWorkflow } from '../shared/workflow-editor.js';
import { withWorkflowTerminal, type WorkflowTerminal } from '../shared/workflow-terminal.js';
import { pendingLearnedCandidates, readLearnerState } from '../../decision-session/workflow-learner.js';

export async function setWorkflowWithEditor(store: Store, root: string, terminal: WorkflowTerminal): Promise<boolean> {
  const sections = getProjectWorkflow(store, root).sections;
  const edited = await withReleasedStoreLockV1(store, () => editWorkflow(sections, terminal));
  if (!edited) return false;
  if (formatWorkflow(sections) !== formatWorkflow(getProjectWorkflow(store, root).sections)) {
    throw new Error('The workflow changed while the editor was open. Reopen it before saving.');
  }
  saveProjectWorkflow(store, root, edited);
  return true;
}

export function showLearnedWorkflow(store: Store, root: string): string {
  const sections = getProjectWorkflow(store, root).sections;
  const learned = sections[sections.length - 1].steps;
  const pending = pendingLearnedCandidates(readLearnerState(root));
  if (!learned.length && !pending.length) return 'No learned steps yet.\n';
  const accepted = learned.map((step) => {
    const evidence = getLearnedWorkflowEvidence(root, step);
    return `- ${step}${evidence ? ` — ${evidence}` : ''}\n`;
  }).join('');
  return accepted + pending.map(({ step, evidence }) => `- Pending: ${step} — ${evidence}\n`).join('');
}

export async function workflowAction(
  action: 'set' | 'show' | 'reset' | 'learned',
  options: { project?: string; db?: string },
  io: {
    write?: (text: string) => void;
    editor?: (sections: WorkflowSection[]) => Promise<WorkflowSection[] | undefined>;
  } = {},
): Promise<void> {
  const root = resolve(options.project ?? process.cwd());
  const write = io.write ?? ((output) => process.stdout.write(output));
  const store = await openStore(options.db);
  try {
    if (action === 'set') {
      let edited: WorkflowSection[] | undefined;
      if (io.editor) {
        const sections = getProjectWorkflow(store, root).sections;
        edited = await withReleasedStoreLockV1(store, () => io.editor!(sections));
      } else if (!process.stdin.isTTY) {
        edited = parseWorkflow(await withReleasedStoreLockV1(store, () => text(process.stdin)));
      } else {
        const saved = await withWorkflowTerminal((terminal) => setWorkflowWithEditor(store, root, terminal));
        if (saved === undefined) throw new Error('No interactive terminal is available');
        if (saved) write('Workflow saved.\n');
        return;
      }
      if (!edited) return;
      saveProjectWorkflow(store, root, edited);
      write('Workflow saved.\n');
    } else if (action === 'reset') {
      saveProjectWorkflow(store, root, emptyWorkflow());
      write('Workflow reset to default.\n');
    } else if (action === 'learned') {
      write(showLearnedWorkflow(store, root));
    } else {
      const { sections, source } = getProjectWorkflow(store, root);
      const learned = sections[sections.length - 1].steps.length > 0;
      write(`Source: ${source}${learned ? ' + learned' : ''}\n\n${formatWorkflow(sections)}`);
    }
  } finally {
    closeStore(store);
  }
}

export function registerWorkflowCommand(program: Command): void {
  const workflow = program.command('workflow').description('Manage this project’s workflow');
  const descriptions = {
    set: 'Edit or paste a workflow', show: 'Show the current workflow',
    reset: 'Restore the shipped default', learned: 'List learned steps and evidence',
  } as const;
  for (const [name, description] of Object.entries(descriptions)) {
    workflow.command(name).description(description)
      .option('--project <path>', 'Project root (defaults to cwd)')
      .option('--db <path>', 'Path to the SQLite database file')
      .action(async (options: { project?: string; db?: string }) => {
        try {
          await workflowAction(name as keyof typeof descriptions, options);
        } catch (error) {
          process.stderr.write(`Workflow ${name} failed: ${(error as Error).message}\n`);
          process.exitCode = 1;
        }
      });
  }
}
