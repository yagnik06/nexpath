import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  appendLearnedStep, formatWorkflow, nexpathFiles, parseWorkflow, readWorkflow, readWorkflowState,
  workflowMilestonePath, writeWorkflow, writeWorkflowState,
} from './nexpath-files.js';
import { emptyWorkflow, WORKFLOW_TOPICS } from './workflow-topics.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'nexpath-workflow-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it('round-trips fixed sections and rewrites flat steps as Other when a learned step is appended', () => {
  const paths = nexpathFiles(root);
  mkdirSync(join(root, '.nexpath'));
  writeFileSync(paths.workflow, 'plan tests\n- run tests\ncommit\n');
  const legacy = readWorkflow(root)!;
  expect(legacy[4].steps).toEqual(['plan tests', 'run tests', 'commit']);
  const result = appendLearnedStep(root, 'review test results');
  expect(result.slice(0, 5)).toEqual(legacy.slice(0, 5));
  expect(result[5].steps).toEqual(['review test results (learned)']);
  const saved = readFileSync(paths.workflow, 'utf8');
  expect(saved.match(/^## .+$/gm)).toEqual(WORKFLOW_TOPICS.map((topic) => `## ${topic}`));
  expect(parseWorkflow(saved)).toEqual(result);
  writeWorkflow(root, result);
  expect(readFileSync(paths.workflow, 'utf8')).toBe(saved);
});

it('isolates atomic workflow and versioned state files by absolute project path', () => {
  const project = join(root, 'project ü');
  const sibling = join(root, 'other');
  writeWorkflow(relative(process.cwd(), project), emptyWorkflow());
  writeWorkflowState(project, { handled: true });
  expect(readWorkflowState(project)).toEqual({ schemaVersion: 1, handled: true });
  expect(readWorkflowState(sibling)).toEqual({});
  expect(readWorkflow(sibling)).toBeUndefined();
  expect(readdirSync(join(project, '.nexpath')).sort()).toEqual(['state.json', 'workflow.md']);
  expect(readFileSync(nexpathFiles(project).workflow, 'utf8')).toBe(formatWorkflow(emptyWorkflow()));
  expect(() => writeWorkflow(project, [])).toThrow();
  expect(readWorkflow(project)).toEqual(emptyWorkflow());
});

it('provides distinct milestone paths without creating agent-owned files', () => {
  expect(workflowMilestonePath('Add Rate Limit', '9f2c')).toBe('.nexpath/milestones/add-rate-limit-9f2c/');
  expect(workflowMilestonePath('Add Rate Limit', 'a23d')).not.toBe(workflowMilestonePath('Add Rate Limit', '9f2c'));
  expect(() => workflowMilestonePath('Test', '../anything')).toThrow();
  expect(readdirSync(root)).toEqual([]);
});
