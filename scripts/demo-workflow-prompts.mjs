import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const build = new URL('../dist/', import.meta.url);
const cli = fileURLToPath(new URL('cli/index.js', build));

if (process.argv.includes('--help')) {
  console.log('Usage: node scripts/demo-workflow-prompts.mjs');
  console.log('Opens the real Level 2, Level 4, and Level 5 popups and saves their base prompts for manual delivery.');
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Run this demo in an interactive terminal.');
  process.exit(1);
}
if (!existsSync(cli)) {
  console.error('Build this checkout first: npm run prebuild && npm run build --ignore-scripts');
  process.exit(1);
}

const { formatWorkflow, workflowMilestonePath } = await import(new URL('store/nexpath-files.js', build));
const { emptyWorkflow } = await import(new URL('store/workflow-topics.js', build));
const { withWorkflowTerminal } = await import(new URL('cli/shared/workflow-terminal.js', build));
const { buildOrchestrationContent } = await import(new URL('workflow-orchestration/base-prompts.js', build));
const { runOrchestrationPopup } = await import(new URL('workflow-orchestration/popup.js', build));
const { milestoneId } = await import(new URL('workflow-orchestration/state.js', build));

const demo = mkdtempSync(join(tmpdir(), 'nexpath-agent-demo-'));
const project = join(demo, 'project');
for (const directory of ['src', 'test', '.nexpath']) {
  mkdirSync(join(project, directory), { recursive: true });
}

writeFileSync(join(project, 'package.json'), JSON.stringify({
  name: 'nexpath-workflow-demo',
  private: true,
  type: 'module',
  scripts: { test: 'node --test' },
}, null, 2) + '\n');
writeFileSync(join(project, 'src', 'greet.js'), [
  'export function greet(name) {',
  '  return `Hello, ${name}!`;',
  '}',
  '',
].join('\n'));
writeFileSync(join(project, 'test', 'greet.test.js'), [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  "import { greet } from '../src/greet.js';",
  '',
  "test('greets a named user', () => {",
  "  assert.equal(greet('Sam'), 'Hello, Sam!');",
  '});',
  '',
].join('\n'));

const sections = emptyWorkflow();
sections.find(({ topic }) => topic === 'Development').steps.push('Read the relevant source and follow existing conventions.');
sections.find(({ topic }) => topic === 'Testing').steps.push(
  'Add a test for the changed behavior.',
  'Run the existing test suite.',
);
sections.find(({ topic }) => topic === 'Review').steps.push('Check the result against the task requirements.');
writeFileSync(join(project, '.nexpath', 'workflow.md'), formatWorkflow(sections));

async function ask(message) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await input.question(message);
  } finally {
    input.close();
  }
}

async function showLevel(level, milestonePath) {
  const content = buildOrchestrationContent(level, milestonePath, level === 5 ? 'planning' : undefined);
  for (;;) {
    const outcome = await withWorkflowTerminal((terminal) => runOrchestrationPopup(terminal, content));
    if (outcome === 'agree' || outcome === 'timeout') break;
    if (outcome === undefined) {
      console.error(`Level ${level}: no interactive terminal is available.`);
      return false;
    }
    const action = outcome === 'skip' ? 'Skip' : 'Cancel';
    console.log(`Level ${level}: ${action} closed the popup without exporting a prompt.`);
    const retry = await ask(`Reopen Level ${level}? [Y/n] `);
    if (retry.trim() !== '' && !/^y(es)?$/i.test(retry.trim())) return false;
  }
  const path = join(demo, `level-${level}-base-prompt.txt`);
  writeFileSync(path, content.basePrompt);
  console.log(`\nLevel ${level} base prompt saved to: ${path}\n`);
  console.log(content.basePrompt);
  return true;
}

console.log(`\nOpen this project in your coding agent: ${project}`);
console.log('Start one conversation and send this task:');
console.log('Plan how to make greet() return "Hello, guest!" when no name is provided. Do not edit files yet.');
console.log('\nKeep that conversation open. At each banner, press Enter for Compare within six seconds.');
console.log('In the review panel, Skip is selected by default. Press Right Arrow, then Enter to Agree.');
console.log('This script exports the prompt locally; you paste it into the agent yourself.\n');

await ask('Press Enter here after the agent replies to open the Level 2 popup. ');
if (await showLevel(2)) {
  console.log('\nPaste that prompt into the same conversation.');
  console.log('Check for the topic overview first. Then try "expand Testing" and "collapse".\n');
}

await ask('Press Enter here when you are ready to open the Level 4 popup. ');
if (await showLevel(4)) {
  console.log('\nPaste that prompt into the same conversation.');
  console.log('Check that the agent gives one exact step, a repo-specific suggestion, and a confirm-or-skip choice.');
  console.log('Reply "skip" to show that it moves on. Keep the task in planning mode.\n');
}

await ask('Press Enter here when you are ready to open the Level 5 popup. ');
const milestonePath = workflowMilestonePath('Default guest greeting', milestoneId(demo, 1));
if (await showLevel(5, milestonePath)) {
  console.log('\nPaste that prompt into the same conversation. Allow the agent to write only the three milestone files.');
  console.log(`Check ${milestonePath} for spec.md, implementation.md, and test-plan.md.`);
  console.log('Verify that the agent creates the files in that order without editing application code.\n');
}

console.log(`Demo project and exported prompts are kept in: ${demo}`);
