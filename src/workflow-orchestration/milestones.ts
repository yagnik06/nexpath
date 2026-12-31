import { statSync } from 'node:fs';
import { resolve } from 'node:path';

const DOCUMENTS = ['spec.md', 'implementation.md', 'test-plan.md'];

export type MilestonePhase = 'planning' | 'implementation' | 'finished';
export type WorkflowMilestone = { path: string; phase: MilestonePhase };

export type MilestoneDirective =
  | { kind: 'start'; goal: string }
  | { kind: 'implement' }
  | { kind: 'finish' };

export function parseMilestoneDirective(text: string): MilestoneDirective | undefined {
  const firstLine = text.trim().split(/\r?\n/, 1)[0];
  const start = /^start milestone:\s*(\S.*)$/i.exec(firstLine);
  if (start) return { kind: 'start', goal: start[1] };
  if (/^implement milestone$/i.test(firstLine)) return { kind: 'implement' };
  if (/^finish milestone$/i.test(firstLine)) return { kind: 'finish' };
  return undefined;
}

function hasMilestoneDocuments(root: string, path: string): boolean {
  return DOCUMENTS.every((file) => statSync(resolve(root, path, file), { throwIfNoEntry: false })?.isFile());
}

export function applyMilestoneDirective(
  root: string, current: WorkflowMilestone | undefined, directive: MilestoneDirective,
  pathForGoal: (goal: string) => string,
): { milestone?: WorkflowMilestone; notice?: string } {
  if (directive.kind === 'start') {
    if (current && current.phase !== 'finished') {
      return { milestone: current, notice: 'The current milestone is still open. Finish and verify it before starting another.' };
    }
    return { milestone: { path: pathForGoal(directive.goal), phase: 'planning' } };
  }
  if (!current || current.phase === 'finished') return { milestone: current };
  if (directive.kind === 'finish' && current.phase !== 'implementation') {
    return { milestone: current, notice: 'This milestone is still in planning. Finish implementation and verify it before marking it finished.' };
  }
  if (!hasMilestoneDocuments(root, current.path)) {
    return { milestone: current, notice: 'The milestone is missing one or more required documents.' };
  }
  return { milestone: { ...current, phase: directive.kind === 'implement' ? 'implementation' : 'finished' } };
}
