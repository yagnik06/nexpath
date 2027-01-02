import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'nexpath-wf-e2e-'));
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

function fixture(name) {
  const home = join(sandbox, `${name}-home`);
  const cwd = join(sandbox, `${name}-project`);
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home };
  const db = join(home, 'test.db');
  const git = spawnSync('git', ['init', '-q', cwd], { encoding: 'utf8', env });
  assert.equal(git.status, 0, git.stderr);
  return { home, cwd, db, env };
}

function writeTranscript(dir, name, tools) {
  const path = join(dir, name);
  writeFileSync(path, [
    JSON.stringify({ type: 'user', message: { content: 'turn' } }),
    JSON.stringify({ type: 'assistant', message: { content: tools.map((t) => ({ type: 'tool_use', ...t })) } }),
  ].join('\n') + '\n');
  return path;
}

function runStopPty(fx, payload, interactions = [], { rows = 24, cols = 90, timeout = 15_000 } = {}) {
  const payloadFile = join(fx.home, `payload-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const stdoutFile = join(fx.home, `stdout-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  writeFileSync(payloadFile, JSON.stringify(payload));
  const cmd = `${node('stop', '--db', fx.db)} < ${quote(payloadFile)} > ${quote(stdoutFile)}`;
  return new Promise((resolve, reject) => {
    const child = spawn('script', ['-qefc', `stty rows ${rows} cols ${cols} && ${cmd}`, '/dev/null'], {
      cwd: fx.cwd, env: fx.env, detached: true,
    });
    let display = '';
    let index = 0;
    let scanned = 0;
    let keyTimer;
    const timer = setTimeout(() => {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      reject(new Error(`PTY timed out at step ${index + 1}: ${interactions[index]?.[0] ?? 'exit'}\n${display.slice(-3000)}`));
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
      }, step[2] ?? 60);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { display += chunk; });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(keyTimer);
      if (code === 0 && index === interactions.length) {
        import('node:fs').then(({ readFileSync }) => {
          const out = readFileSync(stdoutFile, 'utf8').trim();
          resolve({ display, out, json: out ? JSON.parse(out) : undefined });
        });
      } else {
        reject(new Error(`PTY exited ${code}, answered ${index}/${interactions.length}\n${display.slice(-3000)}`));
      }
    });
  });
}

async function seedTurn(openStore, closeStore, SessionStateManager, fx, {
  promptIndex, text, stage, confidence = 0.9, degraded = false,
}) {
  const store = await openStore(fx.db);
  try {
    const mgr = SessionStateManager.load(store, fx.cwd);
    mgr.current.promptCount = promptIndex;
    mgr.current.currentStage = stage;
    mgr.current.stageConfidence = confidence;
    mgr.current.promptHistory = [{
      index: promptIndex, text, capturedAt: Date.now(), classifiedStage: stage, confidence,
    }];
    mgr.setLastStageDegraded(store, degraded);
    return mgr.current.sessionId;
  } finally {
    closeStore(store);
  }
}

async function setLevel(openStore, closeStore, setManualLevelOverride, fx, level) {
  const store = await openStore(fx.db);
  try {
    setManualLevelOverride(store, fx.cwd, level);
  } finally {
    closeStore(store);
  }
}

try {
  const { openStore, closeStore } = await import('../dist/store/db.js');
  const { SessionStateManager } = await import('../dist/classifier/SessionStateManager.js');
  const { setManualLevelOverride } = await import('../dist/store/user-depth-level.js');
  const { getTaskState } = await import('../dist/workflow-orchestration/state.js');

  const seed = (fx, opts) => seedTurn(openStore, closeStore, SessionStateManager, fx, opts);
  const level = (fx, lvl) => setLevel(openStore, closeStore, setManualLevelOverride, fx, lvl);
  const basePayload = (fx, sessionId, transcriptPath) => ({
    cwd: fx.cwd,
    session_id: sessionId,
    hook_event_name: 'Stop',
    stop_hook_active: false,
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
  });

  // 1. Level 3 full journey: greeting -> build -> tweak -> Read -> bounce-back -> resume -> testing
  {
    const fx = fixture('l3-journey');
    await level(fx, 3);
    const readTx = writeTranscript(fx.home, 'read.jsonl', [{ name: 'Read', input: { file_path: 'src/login.ts' } }]);
    const editTx = writeTranscript(fx.home, 'edit.jsonl', [{ name: 'Edit', input: { file_path: 'src/login.ts' } }]);
    const testTx = writeTranscript(fx.home, 'test.jsonl', [{ name: 'Bash', input: { command: 'npx vitest run' } }]);

    const s1 = await seed(fx, { promptIndex: 1, text: 'hi, thinking about email login', stage: 'idea' });
    const t1 = await runStopPty(fx, basePayload(fx, s1, readTx));
    assert.equal(t1.json, undefined, 'Turn 1 greeting must stay silent');

    await seed(fx, { promptIndex: 2, text: 'ok build email login', stage: 'implementation' });
    const t2 = await runStopPty(fx, basePayload(fx, s1, editTx), [
      ['Workflow Orchestration ready', 'c'],
      ['REVIEW ONLY', 'a'],
    ]);
    assert.equal(t2.json?.decision, 'block', 'Turn 2 build must send base prompt');
    assert.match(t2.json?.reason ?? '', /exact current step text/);
    assert.match(t2.display, /Shows your workflow progress and walks through steps one by one/);

    await seed(fx, { promptIndex: 3, text: 'make the button blue', stage: 'implementation' });
    assert.equal((await runStopPty(fx, basePayload(fx, s1, editTx))).json, undefined, 'Follow-up must stay silent');

    await seed(fx, { promptIndex: 4, text: 'check helper file', stage: 'implementation' });
    assert.equal((await runStopPty(fx, basePayload(fx, s1, readTx))).json, undefined, 'Read turn must stay silent');
    assert.equal(getTaskState(fx.cwd, s1).phase, 'building', 'Single Read turn keeps phase sticky');

    await seed(fx, { promptIndex: 5, text: "wait don't edit code, let's rethink the schema", stage: 'idea' });
    assert.equal((await runStopPty(fx, basePayload(fx, s1, readTx))).json, undefined, 'Bounce-back must stay silent');
    assert.equal(getTaskState(fx.cwd, s1).phase, 'exploring', 'Bounce-back updates phase to exploring');

    await seed(fx, { promptIndex: 6, text: 'schema looks good, continue coding', stage: 'implementation' });
    assert.equal((await runStopPty(fx, basePayload(fx, s1, editTx))).json, undefined, 'Resuming same task stays silent');

    await seed(fx, { promptIndex: 7, text: 'now write and run tests', stage: 'review_testing' });
    const t7 = await runStopPty(fx, basePayload(fx, s1, testTx), [
      ['Workflow Orchestration ready', 'c'],
      ['REVIEW ONLY', 'a'],
    ]);
    assert.equal(t7.json?.decision, 'block', 'Level 3 shift to testing must show');
    console.log('PASS E2E 1: L3 full journey (silent prompt #1, build, no spam, sticky Read, bounce-back, testing shift)');
  }

  // 2. Level 2 shows once at build start and stays silent on testing shift
  {
    const fx = fixture('l2-journey');
    await level(fx, 2);
    const editTx = writeTranscript(fx.home, 'edit.jsonl', [{ name: 'Edit', input: { file_path: 'src/app.ts' } }]);
    const testTx = writeTranscript(fx.home, 'test.jsonl', [{ name: 'Bash', input: { command: 'npx vitest run' } }]);

    const s2 = await seed(fx, { promptIndex: 1, text: 'build login page', stage: 'implementation' });
    const t1 = await runStopPty(fx, basePayload(fx, s2, editTx), [
      ['Workflow Orchestration ready', 'c'],
      ['REVIEW ONLY', 'a'],
    ]);
    assert.equal(t1.json?.decision, 'block');
    assert.match(t1.json?.reason ?? '', /visibility only/);

    await seed(fx, { promptIndex: 5, text: 'run tests now', stage: 'review_testing' });
    const t5 = await runStopPty(fx, basePayload(fx, s2, testTx));
    assert.equal(t5.json, undefined, 'Level 2 must stay silent on testing shift');
    console.log('PASS E2E 2: L2 shows once at build start and stays silent on testing shift');
  }

  // 3. Vibe coder cancels -> stays muted -> new task resets -> conflict still warns
  {
    const fx = fixture('vibe-mute');
    await level(fx, 2);
    const editTx = writeTranscript(fx.home, 'edit.jsonl', [{ name: 'Edit', input: { file_path: 'src/ui.ts' } }]);

    const s3 = await seed(fx, { promptIndex: 1, text: 'build landing page', stage: 'implementation' });
    const cancel = await runStopPty(fx, basePayload(fx, s3, editTx), [['Workflow Orchestration ready', 'x']]);
    assert.equal(cancel.json, undefined);
    assert.equal(getTaskState(fx.cwd, s3).mutedUntilNewTask, true);

    for (const [idx, text] of [[2, 'add hero'], [3, 'fix padding'], [4, 'change font']]) {
      await seed(fx, { promptIndex: idx, text, stage: 'implementation' });
      assert.equal((await runStopPty(fx, basePayload(fx, s3, editTx))).json, undefined);
    }

    // Conflict bypasses mute!
    await seed(fx, { promptIndex: 5, text: "don't edit code yet, just explain", stage: 'idea' });
    const conflict = await runStopPty(fx, basePayload(fx, s3, editTx), [
      ['Workflow Orchestration ready', 'c'],
      ['Conflict detected', 'a'],
    ]);
    assert.match(conflict.json?.reason ?? '', /Conflict detected/);

    // New task resets mute!
    await seed(fx, { promptIndex: 6, text: 'nice! now build checkout flow', stage: 'implementation' });
    const reset = await runStopPty(fx, basePayload(fx, s3, editTx), [
      ['Workflow Orchestration ready', 'c'],
      ['REVIEW ONLY', 'a'],
    ]);
    assert.equal(reset.json?.decision, 'block');
    console.log('PASS E2E 3: vibe coder cancel mutes task, conflict bypasses mute, new task resets');
  }

  // 4. Degraded classifier without transcript edits stays silent
  {
    const fx = fixture('degraded');
    await level(fx, 3);
    const s4 = await seed(fx, { promptIndex: 2, text: 'continue working', stage: 'implementation', degraded: true });
    const res = await runStopPty(fx, basePayload(fx, s4));
    assert.equal(res.json, undefined, 'Degraded turn with no edits must stay silent');
    console.log('PASS E2E 4: degraded classifier with no transcript edits stays silent');
  }

  // 5. Non-Claude (no transcript): 2 consecutive high-confidence turns required
  {
    const fx = fixture('non-claude');
    await level(fx, 3);
    const s5 = await seed(fx, { promptIndex: 1, text: 'build login page', stage: 'implementation' });
    assert.equal((await runStopPty(fx, basePayload(fx, s5))).json, undefined, 'Turn 1 without transcript waits');

    await seed(fx, { promptIndex: 2, text: 'add password hashing', stage: 'implementation' });
    const t2 = await runStopPty(fx, basePayload(fx, s5), [
      ['Workflow Orchestration ready', 'c'],
      ['REVIEW ONLY', 'a'],
    ]);
    assert.equal(t2.json?.decision, 'block', 'Turn 2 confirming implementation shows');
    console.log('PASS E2E 5: non-Claude 2-turn agreement works without transcript');
  }

  console.log('\nALL 5 WORKFLOW TRANSITION E2E FLOWS PASSED');
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
