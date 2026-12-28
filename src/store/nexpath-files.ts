import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { emptyWorkflow, isWorkflowSections, isWorkflowStep, type WorkflowSection } from './workflow-topics.js';

export function nexpathFiles(projectRoot: string) {
  const directory = resolve(projectRoot, '.nexpath');
  return {
    workflow: join(directory, 'workflow.md'),
    state: join(directory, 'state.json'),
    milestones: join(directory, 'milestones'),
  };
}

export function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function writeNexpathFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function parseWorkflow(text: string): WorkflowSection[] {
  const sections = emptyWorkflow();
  const other = sections.find(({ topic }) => topic === 'Other')!;
  let section = other;
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const grouped = lines.some((line) => /^##\s+/.test(line));
  for (const line of lines) {
    const heading = /^##\s+(.+)$/.exec(line.trimEnd());
    if (heading) {
      section = sections.find(({ topic }) => topic === heading[1]) ?? other;
      continue;
    }
    const step = grouped ? /^- (.+)$/.exec(line)?.[1] : line.trim().replace(/^-\s+/, '');
    if (isWorkflowStep(step)) section.steps.push(step);
  }
  return sections;
}

export function formatWorkflow(sections: WorkflowSection[]): string {
  if (!isWorkflowSections(sections)) throw new Error('Invalid workflow sections');
  return sections.map(({ topic, steps }) => [
    `## ${topic}`,
    ...steps.map((step) => `- ${step}`),
  ].join('\n')).join('\n\n') + '\n';
}

export function readWorkflow(projectRoot: string): WorkflowSection[] | undefined {
  const text = readOptionalFile(nexpathFiles(projectRoot).workflow);
  return text === undefined ? undefined : parseWorkflow(text);
}

export function writeWorkflow(projectRoot: string, sections: WorkflowSection[]): void {
  writeNexpathFile(nexpathFiles(projectRoot).workflow, formatWorkflow(sections));
}

export function appendLearnedStep(projectRoot: string, step: string, fallback = emptyWorkflow()): WorkflowSection[] {
  if (!isWorkflowStep(step)) throw new Error('Invalid learned workflow step');
  const sections = readWorkflow(projectRoot) ?? structuredClone(fallback);
  const learned = sections[sections.length - 1];
  learned.steps.push(`${step.trim().replace(/ \(learned\)$/, '')} (learned)`);
  writeWorkflow(projectRoot, sections);
  return sections;
}

const STATE_SCHEMA_VERSION = 1;
type ProjectWorkflowState = Record<string, unknown>;

export function readWorkflowState(projectRoot: string): ProjectWorkflowState {
  const text = readOptionalFile(nexpathFiles(projectRoot).state);
  if (text === undefined) return {};
  const state = JSON.parse(text);
  if (!state || state.schemaVersion !== STATE_SCHEMA_VERSION) throw new Error('Unsupported workflow state schema');
  return state;
}

export function writeWorkflowState(projectRoot: string, state: ProjectWorkflowState): void {
  const { schemaVersion: _version, ...fields } = state;
  writeNexpathFile(nexpathFiles(projectRoot).state, JSON.stringify({
    schemaVersion: STATE_SCHEMA_VERSION, ...fields,
  }, null, 2) + '\n');
}

export function workflowMilestonePath(goal: string, id: string): string {
  const slug = goal.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 64).replace(/^-|-$/g, '');
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error('Invalid milestone identifier');
  return `.nexpath/milestones/${slug || 'milestone'}-${id}/`;
}
