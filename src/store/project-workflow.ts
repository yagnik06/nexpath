import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveRecord } from '../decision-session/content-template-engine.js';
import { autogenAwareLookup } from '../decision-session/content-template-source.js';
import { deleteContentTemplate, getContentTemplate, upsertContentTemplate } from './content-templates.js';
import type { Store } from './db.js';
import { nexpathFiles, readOptionalFile, readWorkflow, readWorkflowState, writeNexpathFile, writeWorkflow, writeWorkflowState } from './nexpath-files.js';
import { SCHEMA_VERSION } from './schema.js';
import { defaultWorkflow, isWorkflowSections, USER_WORKFLOW, type WorkflowSection } from './workflow-topics.js';

export function getProjectWorkflow(store: Store, projectRoot: string) {
  const root = resolve(projectRoot);
  const resolved = resolveRecord(autogenAwareLookup(store, root, USER_WORKFLOW));
  const disk = readWorkflow(root);
  const sections = disk?.some(({ steps }) => steps.length) ? disk : resolved?.record.sections ?? defaultWorkflow();
  const source = resolved?.source === 'shipped' && JSON.stringify(sections) === JSON.stringify(resolved.record.sections)
    ? 'default' : 'custom';
  return { sections, source };
}

export function saveProjectWorkflow(store: Store, projectRoot: string, sections: WorkflowSection[]): void {
  if (!isWorkflowSections(sections)) throw new Error('Invalid workflow sections');
  const root = resolve(projectRoot);
  const path = nexpathFiles(root).workflow;
  const previousFile = readOptionalFile(path);
  const previousRecord = getContentTemplate(store.db, root, USER_WORKFLOW, 'uploaded');
  const custom = sections.some(({ steps }) => steps.length);
  if (readOptionalFile(nexpathFiles(root).state) === undefined) writeWorkflowState(root, {});
  writeWorkflow(root, custom ? sections : defaultWorkflow());
  try {
    if (!custom) deleteContentTemplate(store, root, USER_WORKFLOW, 'uploaded');
    else upsertContentTemplate(store, {
      projectRoot: root, signalType: USER_WORKFLOW, source: 'uploaded',
      record: { signalType: USER_WORKFLOW, source: 'uploaded', schemaVersion: SCHEMA_VERSION, sections, levelForms: {}, slots: [] },
    });
  } catch (error) {
    if (previousFile === undefined) rmSync(path, { force: true });
    else writeNexpathFile(path, previousFile);
    if (previousRecord) upsertContentTemplate(store, previousRecord);
    else deleteContentTemplate(store, root, USER_WORKFLOW, 'uploaded');
    throw error;
  }
}

export function ensureWorkflowFile(store: Store, projectRoot: string): void {
  if (readOptionalFile(nexpathFiles(projectRoot).state) === undefined) writeWorkflowState(projectRoot, {});
  if (readOptionalFile(nexpathFiles(projectRoot).workflow) === undefined) {
    writeWorkflow(projectRoot, getProjectWorkflow(store, projectRoot).sections);
  }
}

export function getLearnedWorkflowEvidence(projectRoot: string, step: string): string | undefined {
  const evidence = readWorkflowState(projectRoot).learnedEvidence;
  if (!evidence || typeof evidence !== 'object') return undefined;
  const value = (evidence as Record<string, unknown>)[step];
  return typeof value === 'string' ? value : undefined;
}
