import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'nexpath-demo-'));
for (const key of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'NEXPATH_TOKEN', 'DBUS_SESSION_BUS_ADDRESS']) {
  delete process.env[key];
}
Object.assign(process.env, {
  HOME: sandbox,
  USERPROFILE: sandbox,
  XDG_CONFIG_HOME: sandbox,
  XDG_DATA_HOME: sandbox,
  TS_KEYRING_BACKEND: 'file',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
  NEXPATH_SKIP_MODEL_DOWNLOAD: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
});

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const node = (...args) => [process.execPath, cli, ...args].map(quote).join(' ');
const key = { enter: '\r', esc: '\x1b', down: '\x1b[B', right: '\x1b[C', ctrlT: '\x14' };

function fixture(name) {
  const home = join(sandbox, `${name}-home`);
  const cwd = join(sandbox, `${name}-project`);
  mkdirSync(home);
  mkdirSync(cwd);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home };
  const db = join(home, 'test.db');
  const git = spawnSync('git', ['init', '-q', cwd], { encoding: 'utf8', env });
  assert.equal(git.status, 0, git.stderr);
  return { home, cwd, db, env };
}

function command({ cwd, env, db }, args, input) {
  const child = spawnSync(process.execPath, [cli, ...args, '--db', db], { cwd, env, input, encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  return child.stdout;
}

function terminal({ cwd, env }, commandLine, interactions = [], { rows = 18, timeout = 20_000, idleKey } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('script', ['-qefc', `stty rows ${rows} cols 100 && ${commandLine}`, '/dev/null'], {
      cwd, env, detached: true,
    });
    let display = '';
    let index = 0;
    let scanned = 0;
    let keyTimer;
    const idleTimer = idleKey ? setTimeout(() => child.stdin.write(idleKey), 5000) : undefined;
    const timer = setTimeout(() => {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      reject(new Error(`PTY timed out at interaction ${index + 1}: ${interactions[index]?.[0] ?? 'process exit'}\n${display.slice(-3500)}`));
    }, timeout);
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      display += chunk;
      const step = interactions[index];
      if (!step || keyTimer) return;
      const found = display.indexOf(step[0], scanned);
      if (found < 0) return;
      scanned = found + step[0].length;
      index++;
      keyTimer = setTimeout(() => {
        keyTimer = undefined;
        child.stdin.write(step[1]);
      }, step[2] ?? 40);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { display += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(keyTimer);
      clearTimeout(idleTimer);
      if (code === 0 && index === interactions.length) resolve(display);
      else reject(new Error(`PTY exited ${code}, answered ${index}/${interactions.length}\n${display.slice(-3500)}`));
    });
  });
}

try {
  const { openStore, closeStore } = await import('../dist/store/db.js');
  const { SessionStateManager } = await import('../dist/classifier/SessionStateManager.js');
  const { setManualLevelOverride, getUserDepthLevel } = await import('../dist/store/user-depth-level.js');
  const { buildOrchestrationContent } = await import('../dist/workflow-orchestration/base-prompts.js');
  const { buildPromptEnhancementRequestForAuto } = await import('../dist/cli/commands/auto.js');
  const { preparePromptEnhancement } = await import('../dist/prompt-enhancement/facade.js');
  const { writeLearnerState, readLearnerState } = await import('../dist/decision-session/workflow-learner.js');
  const { writeWorkflowState, readWorkflowState } = await import('../dist/store/nexpath-files.js');

  const workflow = fixture('workflow');
  const other = fixture('other');
  command(workflow, ['workflow', 'set'], '## Testing\n- Plan tests\n- Run tests\n');
  assert.match(command(workflow, ['workflow', 'show']), /Source: custom[\s\S]*## Testing\n- Plan tests\n- Run tests/);
  assert.doesNotMatch(command({ ...other, db: workflow.db }, ['workflow', 'show']), /Plan tests/);
  command(workflow, ['workflow', 'reset']);
  assert.match(command(workflow, ['workflow', 'show']), /Source: default/);
  command(workflow, ['workflow', 'set'], '## Learned from your usage\n- Verify tests (learned)\n');
  writeWorkflowState(workflow.cwd, {
    ...readWorkflowState(workflow.cwd), learnedEvidence: { 'Verify tests (learned)': '4 verified observations' },
  });
  assert.match(command(workflow, ['workflow', 'learned']), /Verify tests \(learned\) — 4 verified observations/);
  assert.match(command(other, ['workflow', 'learned']), /No learned steps yet/);
  console.log('PASS workflow set, show, reset, learned evidence, and project isolation');

  if (process.platform !== 'linux') {
    console.log('SKIP Linux PTY flows on this platform');
  } else {
    const tools = join(sandbox, 'tool-fixtures');
    mkdirSync(tools);
    for (const name of ['xclip', 'xdotool', 'wtype']) {
      writeFileSync(join(tools, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    for (const skip of [true, false]) {
      const setup = fixture(skip ? 'install-default' : 'install-custom');
      mkdirSync(join(setup.home, '.claude'));
      setup.env.PATH = `${tools}:${setup.env.PATH}`;
      // The installer only validates the shape and stores this dummy value in the fixture home;
      // no credential is needed for an actual provider request in this test.
      setup.env.OPENAI_API_KEY = 'sk-offline-fixture-not-a-real-key';
      const install = node('install', '--db', setup.db);
      const steps = [
        ['Detected existing API key in environment.', key.enter],
        ['Register nexpath-prompt-store in all detected agents?', key.enter],
        ['Project role', key.enter],
        ['Set your workflow now or skip and learn?', skip ? key.down + key.enter : key.enter],
      ];
      if (!skip) steps.push(['NEXPATH CLI · Set workflow', key.down.repeat(3) + 'Review before committing' + key.enter]);
      await terminal(setup, install, steps, { rows: 35 });
      assert.match(command(setup, ['workflow', 'show']), new RegExp(`Source: ${skip ? 'default' : 'custom'}`));
      assert.equal(readWorkflowState(setup.cwd).schemaVersion, 1);
    }
    console.log('PASS real installation PTY: workflow setup after role, skip default, and custom save');

    const demo = fixture('terminal');
    const store = await openStore(demo.db);
    const session = SessionStateManager.load(store, demo.cwd);
    session.current.promptCount = 1;
    session.setDetectedLanguage(store, undefined);
    const request = buildPromptEnhancementRequestForAuto({
      auto: { promptText: 'Implement rate limiting for the API', projectRoot: demo.cwd, currentAgentMode: 'workspace-write' },
      store, session, project: null, effectiveLanguage: 'en', configuredRole: null,
      effectiveFlagType: 'stage_transition', firedKey: 'stage_transition:idea→implementation', previousStage: 'idea',
      trigger: { kind: 'stage_transition' },
      stageResult: {
        classification: { stage: 'implementation', confidence: 0.9, tier: 3, allScores: {} },
        signalsPresent: [], signalsAbsent: [], fireRecommendation: true, selectedSignalKey: '',
        reason: 'fixture', degraded: false,
      },
      streamBOutputs: [],
    });
    const result = await preparePromptEnhancement(request);
    closeStore(store);
    const peInput = join(demo.home, 'pe-input.json');
    const peResult = join(demo.home, 'pe-result.json');
    writeFileSync(peInput, JSON.stringify({ protocolVersion: 1, request, result }));
    const pe = node('prompt-enhancement-popup-host', '--input-file', peInput, '--result-file', peResult, '--db', demo.db);
    await terminal(demo, pe, [
      ['Ctrl+T settings', key.ctrlT],
      ['Strictness level — 2', key.down.repeat(2) + key.enter],
      ['←→ slide', key.right.repeat(2) + key.enter],
      ['Strictness level — 4', key.down.repeat(3) + key.enter],
      ['NEXPATH CLI · Set workflow', key.down.repeat(3) + '\x1b[200~first step\rsecond step\x1b[201~' + key.enter],
      ['NEXPATH CLI · Settings', key.esc, 50],
      ['Ctrl+T settings', '\x03'],
    ], { rows: 32 });
    const saved = command(demo, ['workflow', 'show']);
    assert.match(saved, /## Git \/ Commit\n- first step\n- second step/);
    const reload = await openStore(demo.db);
    assert.equal(getUserDepthLevel(reload, demo.cwd).manualLevel, 4);
    assert.equal(getUserDepthLevel(reload, other.cwd), null);
    closeStore(reload);
    console.log('PASS real PE host Ctrl+T: strictness slider, shared workflow editor, and multiline paste');

    const hookInput = join(demo.home, 'stop-in.json');
    const hookOutput = join(demo.home, 'stop-out.json');
    const stop = `${node('stop', '--db', demo.db)} < ${quote(hookInput)} > ${quote(hookOutput)}`;
    const setLevel = async (level) => {
      const db = await openStore(demo.db);
      setManualLevelOverride(db, demo.cwd, level);
      closeStore(db);
    };
    const editTranscript = join(demo.home, 'demo-edit.jsonl');
    writeFileSync(editTranscript, [
      JSON.stringify({ type: 'user', message: { content: 'Implement rate limiting for the API' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/rate-limit.ts' } }] } }),
    ].join('\n') + '\n');
    const stopPayload = { cwd: demo.cwd, session_id: 'demo', hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.', transcript_path: editTranscript };
    writeFileSync(hookInput, JSON.stringify(stopPayload));
    await setLevel(2);
    const timeout = await terminal(demo, stop);
    assert.match(timeout, /Workflow Orchestration ready \(6 s to cancel\)/);
    assert.match(timeout, /1s/);
    assert.deepEqual(JSON.parse(readFileSync(hookOutput, 'utf8')), { decision: 'block', reason: buildOrchestrationContent(2).basePrompt });
    await setLevel(3);
    await terminal(demo, stop, [
      ['Workflow Orchestration ready', 'c'],
      ['Agree sends the message above', 's', 6200],
    ]);
    assert.equal(readFileSync(hookOutput, 'utf8'), '');
    await setLevel(4);
    await terminal(demo, stop, [
      ['Workflow Orchestration ready', 'c'],
      ['Agree sends the message above', 'a'],
    ]);
    assert.deepEqual(JSON.parse(readFileSync(hookOutput, 'utf8')), { decision: 'block', reason: buildOrchestrationContent(4).basePrompt });
    await setLevel(5);
    const milestone = await terminal(demo, stop, [
      ['Workflow Orchestration ready', 'c'],
      ['Agree sends the message above', '\x1b[F'],
      ['test-plan.md — how to verify it', 's'],
    ], { rows: 10 });
    assert.match(milestone, /\.nexpath\/milestones\/.*\//);
    assert.equal(readFileSync(hookOutput, 'utf8'), '');
    await setLevel(1);
    assert.doesNotMatch(await terminal(demo, stop), /Workflow Orchestration/);
    assert.equal(readFileSync(hookOutput, 'utf8'), '');
    console.log('PASS real Stop PTY: timeout, Compare past six seconds, Skip, Agree, level change, and Level 1 silence');

    await setLevel(2);
    writeFileSync(hookInput, JSON.stringify({ cwd: demo.cwd, session_id: 'demo', hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' }));
    const learner = readLearnerState(demo.cwd);
    learner.observations = Array.from({ length: 4 }, (_, index) => ({
      candidateKey: 'test_creation', commandCategory: 'test_creation', source: 'transcript',
      sessionId: `signals-${index % 2}`, reference: String(index), timestamp: Date.now(), weight: 2,
    }));
    writeLearnerState(demo.cwd, learner);
    const interrupted = await terminal(demo, stop, [], { idleKey: 'x' });
    assert.doesNotMatch(interrupted, /NexPath found/);
    assert.equal(readFileSync(hookOutput, 'utf8'), '');
    console.log('PASS real Stop PTY: typing cancels the idle learned-step popup');
    if (process.env.NEXPATH_SLOW_E2E === '1') {
      await terminal(demo, stop, [
        ['NexPath found', key.enter],
        ['learned step ·', key.enter],
      ], { timeout: 50_000 });
      assert.match(command(demo, ['workflow', 'learned']), /test.*\(learned\)/i);
      console.log('PASS real Stop PTY: idle learned-step review and acceptance');
    }
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
