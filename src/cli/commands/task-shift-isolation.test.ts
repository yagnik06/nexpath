import { describe, it, expect, afterEach } from 'vitest';
import type OpenAI from 'openai';
import type { Store } from '../../store/db.js';
import { openStore, closeStore } from '../../store/db.js';
import { insertPrompt, getRecentPrompts } from '../../store/prompts.js';
import { upsertProject } from '../../store/projects.js';
import {
  setProjectEnvFacts,
  getProjectEnvFacts,
  setPromptDerivedFacts,
  getPromptDerivedFacts,
  clearPromptDerivedFacts,
} from '../../store/env-facts.js';
import { setConfig } from '../../store/config.js';
import { SessionStateManager } from '../../classifier/SessionStateManager.js';
import {
  classifyStage,
  parseStageClassifierReply,
  applyReleaseGuard,
  type StageClassifierResult,
} from '../../classifier/stage-classifier.js';
import {
  runAuto,
  detectDeterministicTaskShift,
  isShortOrFollowUpForLlmShift,
  isSummaryOrRecallRequest,
  buildPromptEnhancementGroundingRefsV1,
} from './auto.js';
import {
  upsertContextMemory,
  savePatternAlert,
} from '../../context-engineering/store/historical-map-store.js';
import { rankAndAllocateBudget } from '../../context-engineering/retrieval/budget-ranker.js';
import { preparePromptEnhancementWithSections } from '../../context-engineering/delivery/prompt-enhancer.js';
import { MemosDriver } from '../../context-engineering/sources/memos-driver.js';
import type { ContextMemoryRow, WorkspaceContext } from '../../context-engineering/types/context-engineering.js';

const openStores: Store[] = [];

async function makeStore(): Promise<Store> {
  const store = await openStore(':memory:');
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    const s = openStores.pop();
    if (s) closeStore(s);
  }
});

function makeReply(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    stage: 'Implementation',
    stage_confidence: 0.9,
    signals_present: [],
    signals_absent: [],
    fire_decision_session: false,
    selected_signal_key: '',
    reason: 'ok',
    ...overrides,
  });
}

function makeFact(overrides: Partial<ContextMemoryRow> & { id: number; key: string; content: string }): ContextMemoryRow {
  const now = Date.now();
  return {
    project_root: '/tmp/proj',
    kind: 'rule',
    verbatim: null,
    identities: null,
    locked: 1,
    confidence: 0.95,
    staleness: null,
    superseded_by: null,
    active: 1,
    evidence: null,
    session_id: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('Task-Shift & Cross-Task Isolation (TS-U01 .. TS-U12 + regressions)', () => {
  it('TS-U01: soft-parses task_continuity in stage-classifier and defaults safely on legacy/degrade', async () => {
    const shifted = parseStageClassifierReply(makeReply({ task_continuity: 'new_unrelated_task' }));
    expect(shifted.taskShifted).toBe(true);

    const same = parseStageClassifierReply(makeReply({ task_continuity: 'same_task' }));
    expect(same.taskShifted).toBe(false);

    const legacy = parseStageClassifierReply(makeReply());
    expect(legacy.taskShifted).toBe(false);

    const throwingClient = {
      chat: { completions: { create: async () => { throw new Error('offline'); } } },
    } as unknown as OpenAI;
    const degraded = await classifyStage(
      {
        promptText: 'implement jwt auth',
        window: [{ text: 'implement jwt auth' }],
        sessionStage: 'idea',
        sessionConfidence: 0.5,
        profile: null,
      },
      throwingClient,
    );
    expect(degraded.degraded).toBe(true);
    expect(degraded.taskShifted).toBe(false);
  });

  it('TS-U02: applyReleaseGuard checks only current promptText when taskShifted is true', () => {
    const fakeRelease: StageClassifierResult = {
      classification: { stage: 'release', confidence: 0.92, tier: 3, allScores: { release: 0.92 } },
      signalsPresent: [],
      signalsAbsent: [],
      fireRecommendation: true,
      selectedSignalKey: '',
      primaryIntent: '',
      intentConfidence: 0,
      debugEvidencePresent: [],
      capabilityCandidates: [],
      projectFactCandidates: [],
      sectionRelevanceOrder: [],
      taskShifted: true,
      reason: 'saw deploy in window',
      degraded: false,
    };
    const windowText = 'Deploy Stripe webhooks to production\nBuild Dark-mode theme toggle: scaffold ThemeToggle component';
    const currentPrompt = 'Start Dark-mode theme toggle: scaffold ThemeToggle component';

    const guarded = applyReleaseGuard(fakeRelease, windowText, currentPrompt);
    expect(guarded.classification.confidence).toBe(0);
    expect(guarded.fireRecommendation).toBe(false);

    // Same prompt WITH real release token is NOT suppressed even when taskShifted=true
    const realDeployPrompt = 'Deploy the new ThemeToggle module to staging and check release notes';
    const allowed = applyReleaseGuard(fakeRelease, windowText, realDeployPrompt);
    expect(allowed.classification.confidence).toBe(0.92);
    expect(allowed.fireRecommendation).toBe(true);
  });

  it('TS-U04 & ST-3: deterministic backup catches explicit cues & folder shifts without false-triggering short turns', () => {
    expect(detectDeterministicTaskShift({
      promptText: 'Task 1 is done. Starting a brand-new task: build CSV exporter in src/reports/csvStream.ts',
      recentTaskPrompts: ['Implement Stripe webhooks'],
    })).toBe(true);

    expect(detectDeterministicTaskShift({
      promptText: 'Add streaming CSV row serializer with BOM header encoding for spreadsheets',
      recentTaskPrompts: [
        'Handle Stripe webhook signature verification',
        'Retry invoice payment backoff logic',
        'Add Stripe webhook idempotency keys',
      ],
      activeFilePath: 'src/reports/csvStream.ts',
      recentModifiedFiles: ['src/billing/stripe.ts'],
    })).toBe(true);

    // Also detects switch even when recentModifiedFiles dropped old file and prior prompts named old file path
    expect(detectDeterministicTaskShift({
      promptText: 'Start Dark-mode theme toggle UI: scaffold ThemeToggle component with accessible contrast',
      recentTaskPrompts: [
        'Review security boundaries in src/billing/stripe.ts',
        'Prepare final summary of changes in src/billing/stripe.ts',
        'Verify Stripe webhook delivery before deploy',
      ],
      activeFilePath: 'src/components/ThemeToggle.tsx',
      recentModifiedFiles: ['src/components/ThemeToggle.tsx'],
    })).toBe(true);

    // Same folder or overlapping domain words -> false
    expect(detectDeterministicTaskShift({
      promptText: 'Add Stripe webhook retry backoff for failed invoices',
      recentTaskPrompts: [
        'Handle Stripe webhook signature verification',
        'Retry invoice payment logic',
        'Add idempotency keys',
      ],
      activeFilePath: 'src/billing/webhooks.ts',
      recentModifiedFiles: ['src/billing/stripe.ts'],
    })).toBe(false);

    // ST-3: Short continuation turn never false-triggers even on switched file
    expect(detectDeterministicTaskShift({
      promptText: 'looks good, continue',
      recentTaskPrompts: ['p1', 'p2', 'p3'],
      activeFilePath: 'src/reports/csvStream.ts',
      recentModifiedFiles: ['src/billing/stripe.ts'],
    })).toBe(false);

    // FP-03: snake_case / camelCase sub-tokens connect cross-folder work on the same feature
    expect(detectDeterministicTaskShift({
      promptText: 'Add composite SQL index for order_status and customer_id lookup in src/db/004_orders.sql',
      recentTaskPrompts: [
        'Scaffold checkout endpoint in src/api/checkout.ts',
        'Persist pending order_id row in src/api/checkout.ts',
        'Handle duplicate submit token in src/api/checkout.ts',
      ],
      activeFilePath: 'src/db/004_orders.sql',
      recentModifiedFiles: ['src/api/checkout.ts', 'src/db/004_orders.sql'],
    })).toBe(false);

    // FP-04: Infra / CI workflow / config edits do not falsely trigger cross-feature shift mid-task
    expect(detectDeterministicTaskShift({
      promptText: 'Fix failing Node 22 Vitest job in .github/workflows/ci.yml before merging',
      recentTaskPrompts: [
        'Implement RS256 JWT verification in src/auth/jwt.ts',
        'Rotate refresh_token via Redis in src/auth/jwt.ts',
        'Write unit tests for expired tokens in src/auth/jwt.ts',
      ],
      activeFilePath: '.github/workflows/ci.yml',
      recentModifiedFiles: ['src/auth/jwt.ts', '.github/workflows/ci.yml'],
    })).toBe(false);

    // FP-09..FP-11: Quoted literals, conditionals, and negations do not trip EXPLICIT_TASK_SHIFT_RE
    expect(detectDeterministicTaskShift({
      promptText: 'Once Task 1 is done we will run regression, for now finish webhook validation in src/billing/stripe.ts',
      recentTaskPrompts: ['Implement Stripe webhook handler'],
      activeFilePath: 'src/billing/stripe.ts',
    })).toBe(false);
    expect(detectDeterministicTaskShift({
      promptText: 'Add an assertion checking log line "task 1 is done" is emitted when sync finishes',
      recentTaskPrompts: ['Implement Stripe webhook handler'],
      activeFilePath: 'src/billing/stripe.ts',
    })).toBe(false);
    expect(detectDeterministicTaskShift({
      promptText: 'Do not assume finished the previous task yet — first fix retry backoff in src/billing/stripe.ts',
      recentTaskPrompts: ['Implement Stripe webhook handler'],
      activeFilePath: 'src/billing/stripe.ts',
    })).toBe(false);

    // Genuine shift after an unrelated prior sentence still triggers cleanly
    expect(detectDeterministicTaskShift({
      promptText: 'Once you check the logs, finish up. Task 1 is done. Starting a brand-new task: build DarkMode toggle.',
      recentTaskPrompts: ['Implement Stripe webhook handler'],
      activeFilePath: 'src/components/ThemeToggle.tsx',
    })).toBe(true);
  });

  it('TS-U05 & TS-U06: SessionStateManager isolates per hostSessionId and resetTaskBoundary preserves profile/lang', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-u05';

    const mgr1 = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-1' });
    mgr1.setProfile({ nature: 'senior_dev', mood: 'neutral', depth: 0.7, precisionOrdinal: 3, playfulnessOrdinal: 1, computedAt: Date.now() });
    mgr1.setDetectedLanguage(store, 'hi-latn');
    mgr1.processPrompt(store, 'Deploy Stripe webhooks', { stage: 'release', confidence: 0.9, tier: 3, allScores: { release: 0.9 } }, Date.now(), 0.5);
    mgr1.addAbsenceFlag(store, { signalKey: 'deploy_checklist', raisedAtIndex: 0, consecutiveAbsent: 1 });
    mgr1.markDecisionSessionFired(store, 'stage_transition:implementation->release');
    expect(mgr1.current.currentStage).toBe('release');

    // Separate chat opens in same project: clean slate without overwriting chat-1
    const mgr2 = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-2' });
    expect(mgr2.current.hostSessionId).toBe('chat-2');
    expect(mgr2.current.currentStage).toBe('idea');
    expect(mgr2.current.promptHistory).toEqual([]);
    expect(mgr2.current.absenceFlags).toEqual([]);

    // chat-1 state remains untouched on reload
    const mgr1Again = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-1' });
    expect(mgr1Again.current.currentStage).toBe('release');
    expect(mgr1Again.current.promptCount).toBe(1);

    // TS-U06: resetTaskBoundary resets task state while preserving profile + detectedLanguage
    mgr1Again.resetTaskBoundary(store, 42, 123456);
    expect(mgr1Again.current.currentStage).toBe('idea');
    expect(mgr1Again.current.promptCount).toBe(0);
    expect(mgr1Again.current.promptHistory).toEqual([]);
    expect(mgr1Again.current.absenceFlags).toEqual([]);
    expect(mgr1Again.current.firedDecisionSessions).toEqual([]);
    expect(mgr1Again.current.taskBoundaryPromptId).toBe(42);
    expect(mgr1Again.current.taskBoundaryAtMs).toBe(123456);
    expect(mgr1Again.current.profile?.nature).toBe('senior_dev');
    expect(mgr1Again.current.detectedLanguage).toBe('hi-latn');
  });

  it('TS-U07: getRecentPrompts respects minPromptId while remaining unchanged without it', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-u07';
    const id1 = insertPrompt(store, { projectRoot: root, promptText: 'Deploy Stripe to prod', sessionId: 's1' });
    insertPrompt(store, { projectRoot: root, promptText: 'Verify Stripe release notes', sessionId: 's1' });
    const id3 = insertPrompt(store, { projectRoot: root, promptText: 'Build DarkMode theme toggle', sessionId: 's1' });
    insertPrompt(store, { projectRoot: root, promptText: 'Update ThemeToggle CSS tokens', sessionId: 's1' });

    const all = getRecentPrompts(store, root, 10);
    expect(all).toHaveLength(4);
    expect(id3).toBeGreaterThan(id1);

    const bounded = getRecentPrompts(store, root, 10, id3);
    expect(bounded.map((p) => p.text)).toEqual([
      'Update ThemeToggle CSS tokens',
      'Build DarkMode theme toggle',
    ]);
  });

  it('TS-U08 & PR-1: clearPromptDerivedFacts clears prompt_facts immediately while preserving env_facts', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-u08';
    upsertProject(store, { projectRoot: root, name: 'ts-u08' });

    setProjectEnvFacts(
      store,
      root,
      { project_framework: { value: 'react', verifiedBy: 'package.json' } as never },
      Date.now(),
    );
    setPromptDerivedFacts(
      store,
      root,
      [{ key: 'target_module', value: 'src/billing/stripe.ts', rationale: 'mentioned in prompt' } as never],
      Date.now(),
      3,
    );

    expect(getPromptDerivedFacts(store, root)).not.toBeNull();
    clearPromptDerivedFacts(store, root);
    expect(getPromptDerivedFacts(store, root)).toBeNull();
    // Disk/repo env_facts must survive task shift!
    expect(getProjectEnvFacts(store, root)?.facts.project_framework).toBeTruthy();
  });

  it('TS-U09, TS-U10, TS-U11 & PR-2: Feature 1 isolates pattern_alerts, stems stop-words, guards cross-module rules, and blocks stale recentModifiedFiles', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-f1';
    upsertProject(store, { projectRoot: root, name: 'f1-iso' });

    const t1 = Date.now() - 10_000;
    const t2Boundary = Date.now();

    // Save turn-level alert from session s1 (before boundary)
    savePatternAlert(
      store,
      root,
      {
        kind: 'pattern_alert',
        category: 'under_implemented',
        text: 'Unresolved TODO: add webhook jitter backoff in stripe',
        evidence: 'TODO comment',
        confidence: 0.9,
        key: 'alert:under_implemented:session:stripe-todo',
      },
      's1',
    );
    // Backdate updated_at before task boundary for same-session pre-boundary test
    store.db.run('UPDATE context_memory SET updated_at = ? WHERE key = ?', [t1, 'alert:under_implemented:session:stripe-todo']);

    // Save locked Stripe rule
    const stripeRuleId = upsertContextMemory(store, {
      projectRoot: root,
      kind: 'rule',
      key: 'stripe-webhook-rule',
      content: 'Final decision: Stripe webhooks in src/billing/stripe.ts must verify signatures and handle invoice.paid idempotently',
      locked: true,
      confidence: 0.95,
      identities: [{ file: 'src/billing/stripe.ts' }],
    });
    expect(stripeRuleId).toBeGreaterThan(0);

    // Save repo-wide DB rule (requires >=2 meaningful domain matches when file-bound to src/db/postgres.ts)
    upsertContextMemory(store, {
      projectRoot: root,
      kind: 'rule',
      key: 'postgres-tenant-rule',
      content: 'Final decision: always scope PostgreSQL queries with tenant_id inside a database transaction',
      locked: true,
      confidence: 0.95,
      identities: [{ file: 'src/db/postgres.ts' }],
    });

    // TS-U09: s2 (or post-boundary s1) on unrelated elastic.ts must NOT receive s1 pattern_alert or Stripe rule via "handling"
    const resElastic = await preparePromptEnhancementWithSections(
      'Add error handling and input validation in src/search/elastic.ts',
      {
        workspacePath: root,
        store,
        sessionId: 's2',
        taskBoundaryAtMs: t2Boundary,
        activeFilePath: 'src/search/elastic.ts',
        recentModifiedFiles: ['src/billing/stripe.ts', 'src/search/elastic.ts'], // TS-U11 stale file in list
      },
      { skipLlmRewrite: true, recordDelivery: false },
    );
    expect(resElastic.isEnhanced).toBe(false);
    expect(resElastic.injectedContextTags).toEqual([]);

    // TS-U10: "Prepare summary of changes in presenceSocket.ts" must NOT match Stripe rule via stemmed "changes"->"change" or single generic word
    const resPresence = await preparePromptEnhancementWithSections(
      'Prepare summary of changes in src/realtime/presenceSocket.ts',
      {
        workspacePath: root,
        store,
        sessionId: 's2',
        taskBoundaryAtMs: t2Boundary,
        activeFilePath: 'src/realtime/presenceSocket.ts',
      },
      { skipLlmRewrite: true, recordDelivery: false },
    );
    expect(resPresence.injectedContextTags).toEqual([]);

    // Stem collision guard: pronoun "them" or "stay" must NOT pull a "theme CSS variables stay in src/styles/tokens.css" rule into elastic.ts,
    // while genuine "theme" queries still match!
    upsertContextMemory(store, {
      projectRoot: root,
      kind: 'rule',
      key: 'theme-tokens-rule',
      content: 'Final decision: theme CSS variables stay in src/styles/tokens.css and toggle persists in localStorage.',
      locked: true,
      confidence: 0.95,
    });
    const resRefactorElastic = await preparePromptEnhancementWithSections(
      'Refactor helper functions in src/search/elastic.ts to keep them clean and stay under 40ms',
      {
        workspacePath: root,
        store,
        sessionId: 's2-stem',
        taskBoundaryAtMs: t2Boundary,
        activeFilePath: 'src/search/elastic.ts',
      },
      { skipLlmRewrite: true, recordDelivery: false },
    );
    expect(resRefactorElastic.injectedContextTags).toEqual([]);
    const resRealTheme = await preparePromptEnhancementWithSections(
      'Update theme variables in ThemeToggle.tsx',
      {
        workspacePath: root,
        store,
        sessionId: 's2-stem-positive',
        taskBoundaryAtMs: t2Boundary,
        activeFilePath: 'src/components/ThemeToggle.tsx',
      },
      { skipLlmRewrite: true, recordDelivery: false },
    );
    expect(resRealTheme.injectedContextTags).toContain('@rule:theme-tokens-rule');

    // PR-2: Relevant new backend task touching Postgres + transaction DOES surface the locked Postgres rule!
    const resPostgres = await preparePromptEnhancementWithSections(
      'Implement PostgreSQL tenant_id transaction wrapper for billing repository in src/billing/repo.ts',
      {
        workspacePath: root,
        store,
        sessionId: 's2',
        taskBoundaryAtMs: t2Boundary,
        activeFilePath: 'src/billing/repo.ts',
      },
      { skipLlmRewrite: true, recordDelivery: false },
    );
    expect(resPostgres.isEnhanced).toBe(true);
    expect(resPostgres.injectedContextTags).toContain('@rule:postgres-tenant-rule');

    // Direct rankAndAllocateBudget unit check for TS-U09 pattern_alert non-exemption
    const alertFact = makeFact({
      id: 99,
      kind: 'pattern_alert',
      key: 'alert:under_implemented:session:t1',
      content: 'Unresolved TODO: finish stripe webhook backoff',
      locked: 0,
      confidence: 0.9,
      identities: null,
    });
    const ranked = rankAndAllocateBudget(
      'Update button contrast in ThemeToggle.tsx',
      [alertFact],
      'feature',
      { context: { workspacePath: root, activeFilePath: 'src/ui/ThemeToggle.tsx' } as WorkspaceContext },
    );
    expect(ranked.allocatedLines).toHaveLength(0);
  });

  it('TS-U12: MemosDriver scopes background recalled hits per sessionId', async () => {
    let scheduledJob: (() => Promise<void>) | undefined;
    const fakeCore = {
      shutdown: async () => {},
      onTurnStart: async () => ({}),
      onTurnEnd: async () => ({}),
      searchMemory: async () => ({
        hits: [
          { refId: 'mem-1', refKind: 'trace', score: 0.85, snippet: 'Stripe webhook uses HMAC SHA256 signature verification' },
        ],
      }),
    };
    const driver = new MemosDriver({
      home: '/tmp/memos-test',
      bridge: { chat: async () => '' } as never,
      boot: async () => fakeCore,
      schedule: (job) => { scheduledJob = job; },
    });

    // Prompt 1 boots MemOS under s1
    await driver.search({ prompt: 'verify stripe webhook signature', projectRoot: '/tmp/mem-proj', sessionId: 's1' }, Date.now() + 500);
    await new Promise((r) => setTimeout(r, 10));
    // Prompt 2 in s1 schedules background search
    await driver.search({ prompt: 'verify stripe webhook signature', projectRoot: '/tmp/mem-proj', sessionId: 's1' }, Date.now() + 500);
    expect(scheduledJob).toBeDefined();
    await scheduledJob!();

    // Query in same session s1 gets recalled hit; query in new session s2 gets []
    const hitsS1 = await driver.search({ prompt: 'check stripe hmac logic', projectRoot: '/tmp/mem-proj', sessionId: 's1' }, Date.now() + 500);
    const hitsS2 = await driver.search({ prompt: 'check stripe hmac logic', projectRoot: '/tmp/mem-proj', sessionId: 's2' }, Date.now() + 500);
    expect(hitsS1.length).toBeGreaterThan(0);
    expect(hitsS2).toEqual([]);
    await driver.close();
  });

  it('PR-5 & DS-4: offline runAuto task shift isolates Task 2, allows one-turn Task 1 summary recall without wiping Task 2, and isolates next turn again', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-auto-iso';
    upsertProject(store, { projectRoot: root, name: 'auto-iso' });
    setConfig(store, 'auto_history_import', 'off');

    const prevKey = process.env.OPENAI_API_KEY;
    const prevNexpathToken = process.env.NEXPATH_AUTH_TOKEN;
    delete process.env.OPENAI_API_KEY;
    delete process.env.NEXPATH_AUTH_TOKEN;
    try {
      // Run Task 1 prompts (offline client=undefined -> degrade fallback) with a deploy sensitive ask
      await runAuto(
        { projectRoot: root, promptText: 'Implement Stripe webhook verification and deploy to prod', agent: 'claude' },
        store,
        undefined,
        undefined,
        { host: { feature1SessionId: 'chat-a', onShownPromptEnhancement: () => {} } },
      );
      await runAuto(
        { projectRoot: root, promptText: 'Check Stripe webhook test suite before we deploy to prod', agent: 'claude' },
        store,
        undefined,
        undefined,
        { host: { feature1SessionId: 'chat-a', onShownPromptEnhancement: () => {} } },
      );

      const beforeShiftMgr = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-a', endPreviousSession: false });
      expect(beforeShiftMgr.current.promptCount).toBe(2);

      // Offline Task 2 prompt using explicit task-shift cue -> DS-4 deterministic backup must reset boundary!
      await runAuto(
        { projectRoot: root, promptText: 'Task 1 is done. Now starting a brand-new task: build ThemeToggle dark mode switch', agent: 'claude' },
        store,
        undefined,
        undefined,
        { host: { feature1SessionId: 'chat-a', onShownPromptEnhancement: () => {} } },
      );

      const afterShiftMgr = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-a', endPreviousSession: false });
      // After reset (count=0) + processPrompt -> promptCount is 1, and boundary points to prompt 3!
      expect(afterShiftMgr.current.promptCount).toBe(1);
      const boundaryId = afterShiftMgr.current.taskBoundaryPromptId!;
      expect(boundaryId).toBeGreaterThan(2);

      // Task 2 grounding refs must NOT contain Task 1's "deploy to prod" sensitive-action history!
      const t2Refs = buildPromptEnhancementGroundingRefsV1(store, root, [], boundaryId);
      expect(t2Refs.rightGoodWorkStyleEnvRuntimeRefs.some((r) => r.startsWith('history_sensitive_action:'))).toBe(false);

      // PR-4 & PR-5: Explicit topic & vague recall prompts see Task 1 history WITHOUT resetting Task 2 state
      expect(isSummaryOrRecallRequest('Give me a summary of the Stripe billing webhook work we finished earlier')).toBe(true);
      expect(isSummaryOrRecallRequest('Give me a summary of Task 1')).toBe(true);
      const recallRefs = buildPromptEnhancementGroundingRefsV1(store, root, [], undefined);
      expect(recallRefs.rightGoodWorkStyleEnvRuntimeRefs.some((r) => r.startsWith('history_sensitive_action:'))).toBe(true);

      // Next Task 2 turn remains isolated to boundaryId
      await runAuto(
        { projectRoot: root, promptText: 'Adjust button contrast tokens in ThemeToggle.tsx', agent: 'claude' },
        store,
        undefined,
        undefined,
        { host: { feature1SessionId: 'chat-a', onShownPromptEnhancement: () => {} } },
      );
      const nextT2Mgr = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-a', endPreviousSession: false });
      expect(nextT2Mgr.current.taskBoundaryPromptId).toBe(boundaryId);
      expect(nextT2Mgr.current.promptCount).toBe(2);
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
      if (prevNexpathToken !== undefined) process.env.NEXPATH_AUTH_TOKEN = prevNexpathToken;
    }
  });

  it('T2_TALK_1..T2_TALK_5: handles Task 2 integrating, casually referencing, contrasting, switching back, and post-recall editing Task 1', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-t2-talks-t1';
    upsertProject(store, { projectRoot: root, name: 't2-talks-t1' });
    setConfig(store, 'auto_history_import', 'off');

    const prevKey = process.env.OPENAI_API_KEY;
    const prevNexpathToken = process.env.NEXPATH_AUTH_TOKEN;
    delete process.env.OPENAI_API_KEY;
    delete process.env.NEXPATH_AUTH_TOKEN;
    try {
      // Seed Task 1 (Stripe) locked rule + stale Task 1 TODO alert
      upsertContextMemory(store, {
        projectRoot: root,
        kind: 'rule',
        key: 'stripe-process-retry-lock',
        content: 'Final decision: Stripe webhooks in src/billing/stripe.ts verify HMAC signatures and route retries through processRetry.',
        locked: true,
        confidence: 0.95,
        identities: [{ file: 'src/billing/stripe.ts', symbol: 'processRetry' }],
      });
      const t1AlertTs = Date.now() - 10_000;
      savePatternAlert(store, root, {
        kind: 'pattern_alert',
        category: 'under_implemented',
        text: 'Unresolved TODO: add stripe webhook jitter backoff',
        evidence: 'TODO comment',
        confidence: 0.9,
        key: 'alert:under_implemented:session:t1-stripe-alert',
      }, 'chat-talks');
      store.db.run('UPDATE context_memory SET updated_at = ? WHERE key = ?', [t1AlertTs, 'alert:under_implemented:session:t1-stripe-alert']);

      const hostFor = (file: string, recentFiles: string[], onF1?: (r: unknown) => void) => ({
        host: {
          feature1SessionId: 'chat-talks',
          feature1Context: { activeFilePath: file, recentModifiedFiles: recentFiles },
          onShownPromptEnhancement: () => {},
          ...(onF1 ? { onFeature1Memory: onF1 } : {}),
        },
      });

      // Run Task 1 prompts (includes deploy + stripe.ts work)
      for (const p of [
        'Scaffold Stripe webhook handler in src/billing/stripe.ts',
        'Implement signature validation and processRetry in src/billing/stripe.ts',
        'Deploy Stripe webhook service to production and verify database migrations',
      ]) {
        await runAuto({ projectRoot: root, promptText: p, agent: 'claude' }, store, undefined, undefined, hostFor('src/billing/stripe.ts', ['src/billing/stripe.ts']));
      }

      // Shift to Task 2 (DarkMode) cleanly
      for (const p of [
        'Start Dark-mode theme toggle UI: scaffold ThemeToggle component in src/components/ThemeToggle.tsx',
        'Done looks like smooth light/dark toggling in src/components/ThemeToggle.tsx',
        'Store theme tokens only in src/styles/tokens.css and keep ThemeToggle accessible',
      ]) {
        await runAuto({ projectRoot: root, promptText: p, agent: 'claude' }, store, undefined, undefined, hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']));
      }
      const t2MgrBefore = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-talks', endPreviousSession: false });
      const t2BoundaryId = t2MgrBefore.current.taskBoundaryPromptId!;
      const t2BoundaryAtMs = t2MgrBefore.current.taskBoundaryAtMs!;
      expect(t2MgrBefore.current.promptCount).toBe(3);

      // T2_TALK_1: Task 2 integrates with Task 1 module -> must NOT wipe Task 2, injects Stripe rule, hides Task 1 deploy & stale TODO
      await runAuto(
        { projectRoot: root, promptText: 'Update ThemeToggle.tsx billing badge to read subscription status from src/billing/stripe.ts webhooks via processRetry', agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']),
      );
      const t2AfterIntegration = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-talks', endPreviousSession: false });
      expect(t2AfterIntegration.current.taskBoundaryPromptId).toBe(t2BoundaryId);
      expect(t2AfterIntegration.current.promptCount).toBe(4);
      const f1Integration = await preparePromptEnhancementWithSections(
        'Update ThemeToggle.tsx billing badge to read subscription status from src/billing/stripe.ts webhooks via processRetry',
        { workspacePath: root, store, sessionId: 'chat-talks-int', taskBoundaryAtMs: t2BoundaryAtMs, activeFilePath: 'src/components/ThemeToggle.tsx' },
        { skipLlmRewrite: true, recordDelivery: false },
      );
      expect(f1Integration.injectedContextTags).toContain('@rule:stripe-process-retry-lock');
      expect(f1Integration.injectedContextTags).not.toContain('@alert:alert:under_implemented:session:t1-stripe-alert');
      const refsIntegration = buildPromptEnhancementGroundingRefsV1(store, root, [], t2BoundaryId);
      expect(refsIntegration.rightGoodWorkStyleEnvRuntimeRefs.some((r) => r.startsWith('history_sensitive_action:'))).toBe(false);

      // T2_TALK_2: Casual indirect back-reference without "summary"/"recap" -> recognized as recall without resetting Task 2
      const casualRecall = 'How did we structure error handling in the previous task? Follow the same approach for ThemeToggle preferences';
      expect(isSummaryOrRecallRequest(casualRecall)).toBe(true);
      await runAuto(
        { projectRoot: root, promptText: casualRecall, agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']),
      );
      const t2AfterCasualRecall = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-talks', endPreviousSession: false });
      expect(t2AfterCasualRecall.current.taskBoundaryPromptId).toBe(t2BoundaryId);
      expect(t2AfterCasualRecall.current.promptCount).toBe(5);
      const f1CasualRecall = await preparePromptEnhancementWithSections(
        casualRecall,
        { workspacePath: root, store, sessionId: 'chat-talks-casual', taskBoundaryAtMs: t2BoundaryAtMs, activeFilePath: 'src/components/ThemeToggle.tsx' },
        { skipLlmRewrite: true, recordDelivery: false, allowCrossTaskRecall: isSummaryOrRecallRequest(casualRecall) },
      );
      expect(f1CasualRecall.injectedContextTags).toContain('@rule:stripe-process-retry-lock');
      expect(f1CasualRecall.injectedContextTags).toContain('@alert:alert:under_implemented:session:t1-stripe-alert');

      // T2_TALK_3: Negative contrast & normal FP prompts must NOT trigger isSummaryOrRecallRequest
      expect(isSummaryOrRecallRequest('Build ThemeToggle preview without Stripe complexity in src/components/ThemeToggle.tsx')).toBe(false);
      expect(isSummaryOrRecallRequest('Wait, why did that assertion fail under an empty array payload?')).toBe(false);
      expect(isSummaryOrRecallRequest('Check backwards compatibility with older callers before changing the return shape')).toBe(false);

      // T2_TALK_5: Explicitly ask summary, then integrate, then pure UI follow-up returns to 0 Stripe leakage
      const sumPrompt = 'Give me a summary of Task 1';
      expect(isSummaryOrRecallRequest(sumPrompt)).toBe(true);
      const f1PureUiAfter = await preparePromptEnhancementWithSections(
        'Adjust button corner radius and focus ring in src/components/ThemeToggle.tsx',
        { workspacePath: root, store, sessionId: 'chat-talks-ui', taskBoundaryAtMs: t2BoundaryAtMs, activeFilePath: 'src/components/ThemeToggle.tsx' },
        { skipLlmRewrite: true, recordDelivery: false, allowCrossTaskRecall: false },
      );
      expect(f1PureUiAfter.injectedContextTags).toEqual([]);

      // T2_TALK_4: Switch back full-time to Task 1 (src/billing/stripe.ts) -> shifts away from ThemeToggle deploy/alert & restores Stripe rules
      const t2AlertTs = Date.now() - 5_000;
      savePatternAlert(store, root, {
        kind: 'pattern_alert',
        category: 'under_implemented',
        text: 'Unresolved TODO: check safari focus ring contrast in ThemeToggle',
        evidence: 'TODO comment',
        confidence: 0.9,
        key: 'alert:under_implemented:session:t2-safari-alert',
      }, 'chat-talks');
      store.db.run('UPDATE context_memory SET updated_at = ? WHERE key = ?', [t2AlertTs, 'alert:under_implemented:session:t2-safari-alert']);
      await runAuto(
        { projectRoot: root, promptText: 'Publish frontend UI bundle and check visual alignment in browser', agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']),
      );
      await runAuto(
        { projectRoot: root, promptText: 'Adjust padding in ThemeToggle.tsx after visual check', agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']),
      );
      await runAuto(
        { projectRoot: root, promptText: 'Adjust spacing tokens in ThemeToggle.tsx for dark contrast', agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']),
      );
      // T2_TALK_4a: Explicit switch back to Task 1 module -> shifts cleanly even soon after integration turn
      await runAuto(
        { projectRoot: root, promptText: 'Now switch back to src/billing/stripe.ts and fix webhook timeout handling', agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/billing/stripe.ts', ['src/billing/stripe.ts']),
      );
      const backToStripeMgr = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-talks', endPreviousSession: false });
      expect(backToStripeMgr.current.taskBoundaryPromptId).toBeGreaterThan(t2BoundaryId);
      expect(backToStripeMgr.current.promptCount).toBe(1);
      const backRefs = buildPromptEnhancementGroundingRefsV1(store, root, [], backToStripeMgr.current.taskBoundaryPromptId);
      expect(backRefs.rightGoodWorkStyleEnvRuntimeRefs.some((r) => r.startsWith('history_sensitive_action:'))).toBe(false);
      const f1BackToStripe = await preparePromptEnhancementWithSections(
        'Fix webhook signature replay protection and idempotency cleanup in src/billing/stripe.ts',
        { workspacePath: root, store, sessionId: 'chat-talks-back', taskBoundaryAtMs: backToStripeMgr.current.taskBoundaryAtMs, activeFilePath: 'src/billing/stripe.ts' },
        { skipLlmRewrite: true, recordDelivery: false },
      );
      expect(f1BackToStripe.injectedContextTags).toContain('@rule:stripe-process-retry-lock');
      expect(f1BackToStripe.injectedContextTags).not.toContain('@alert:alert:under_implemented:session:t2-safari-alert');

      // T2_TALK_4b: Implicit switch back without explicit cue when last >=5 prompts are pure UI work
      for (const p of [
        'Start Dark-mode theme toggle UI: scaffold ThemeToggle component in src/components/ThemeToggle.tsx',
        'Update CSS variables in src/components/ThemeToggle.tsx for dark mode palette',
        'Refine button hover ring in src/components/ThemeToggle.tsx',
        'Publish frontend UI bundle and check visual alignment in browser',
        'Verify contrast ratios across mobile viewports in src/components/ThemeToggle.tsx',
      ]) {
        await runAuto({ projectRoot: root, promptText: p, agent: 'claude' }, store, undefined, undefined, hostFor('src/components/ThemeToggle.tsx', ['src/components/ThemeToggle.tsx']));
      }
      const pureUiBoundary = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-talks', endPreviousSession: false }).current.taskBoundaryPromptId!;
      await runAuto(
        { projectRoot: root, promptText: 'Add webhook signature replay guard in src/billing/stripe.ts', agent: 'claude' },
        store,
        undefined,
        undefined,
        hostFor('src/billing/stripe.ts', ['src/components/ThemeToggle.tsx', 'src/billing/stripe.ts']),
      );
      const implicitBackMgr = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-talks', endPreviousSession: false });
      expect(implicitBackMgr.current.taskBoundaryPromptId).toBeGreaterThan(pureUiBoundary);
      expect(implicitBackMgr.current.promptCount).toBe(1);
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
      if (prevNexpathToken !== undefined) process.env.NEXPATH_AUTH_TOKEN = prevNexpathToken;
    }
  });

  it('CD-1: resetTaskBoundary preserves cooldownPromptCount and cooldown indexes across task shifts', async () => {
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-cooldown';
    upsertProject(store, { projectRoot: root, name: 'cooldown-iso' });
    setConfig(store, 'auto_history_import', 'off');

    const mgr = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-cd', endPreviousSession: false });
    const fakeCls = { stage: 'prd' as const, confidence: 0.9, tier: 3 as const, allScores: { prd: 0.9 } };
    mgr.processPrompt(store, 'Build billing webhook verifier', fakeCls, Date.now(), 0.7);
    mgr.processPrompt(store, 'Review webhook retry logic', fakeCls, Date.now(), 0.7);
    mgr.markAdvisoryFired(store);
    mgr.markPromptEnhancementPopupShown(store);

    expect(mgr.current.promptCount).toBe(2);
    expect(mgr.cooldownPromptCount).toBe(2);
    expect(mgr.current.lastAdvisoryPromptIndex).toBe(2);
    expect(mgr.current.lastPromptEnhancementPromptIndex).toBe(2);

    // Genuine task shift resets task-scoped promptCount but must NOT wipe cooldown state.
    mgr.resetTaskBoundary(store, 3, Date.now());
    expect(mgr.current.promptCount).toBe(0);
    expect(mgr.cooldownPromptCount).toBe(2);
    expect(mgr.current.lastAdvisoryPromptIndex).toBe(2);
    expect(mgr.current.lastPromptEnhancementPromptIndex).toBe(2);

    // Next Task 2 prompt advances both counters so cooldown gap is 1 (still inside cooldown 3).
    mgr.processPrompt(store, 'Build dark mode theme toggle UI', fakeCls, Date.now(), 0.7);
    expect(mgr.current.promptCount).toBe(1);
    expect(mgr.cooldownPromptCount).toBe(3);
    expect(mgr.cooldownPromptCount - (mgr.current.lastPromptEnhancementPromptIndex ?? -1)).toBe(1);
  });

  it('CD-2: suppresses task_shift_detected when earlier_topic is none, promptCountBefore is 0, or LLM shift hits short/follow-up prompt', async () => {
    // Parser defense-in-depth: earlier_topic === "none" must never report taskShifted=true.
    const noEarlier = parseStageClassifierReply(makeReply({
      earlier_topic: 'none',
      current_topic: 'spec review',
      task_continuity: 'new_unrelated_task',
    }));
    expect(noEarlier.taskShifted).toBe(false);

    // Real #84-style follow-up and short turns must be rejected as LLM shift false-positives.
    expect(isShortOrFollowUpForLlmShift(
      'docs onlyy, i told you we are not doing devlopment of it, i told you when we do the devlopment',
      ['okay now all files related to part 1 is done, ready to work on part 2'],
    )).toBe(true);
    expect(isShortOrFollowUpForLlmShift('hey', ['something earlier'])).toBe(true);
    expect(isShortOrFollowUpForLlmShift('season resume', ['previous prompt text'])).toBe(true);
    expect(isShortOrFollowUpForLlmShift(
      'Build CSV export streaming pipeline for analytics dashboard reports',
      ['Implement Stripe webhook signature verification', 'Add unit tests for Stripe webhook retries'],
    )).toBe(false);

    // runAuto at promptCountBefore === 0 must ignore llmShifted: true and NOT clear prompt_facts.
    const store = await makeStore();
    const root = '/tmp/nexpath-ts-zero-shift';
    upsertProject(store, { projectRoot: root, name: 'zero-shift' });
    setConfig(store, 'auto_history_import', 'off');
    setPromptDerivedFacts(store, root, [{ key: 'env', value: 'staging', confidence: 0.9 }], Date.now(), 0);

    const alwaysShiftClient = {
      chat: {
        completions: {
          create: async () => ({
            choices: [{
              message: {
                content: makeReply({
                  earlier_topic: 'prior topic',
                  current_topic: 'brand new topic',
                  task_continuity: 'new_unrelated_task',
                }),
              },
            }],
          }),
        },
      },
    } as unknown as OpenAI;

    await runAuto(
      { projectRoot: root, promptText: 'Start reviewing payment webhook retry behavior in billing module', agent: 'claude' },
      store,
      alwaysShiftClient,
      undefined,
      { host: { feature1SessionId: 'chat-zero', onShownPromptEnhancement: () => {} } },
    );

    const afterFirst = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-zero', endPreviousSession: false });
    expect(afterFirst.current.promptCount).toBe(1);
    expect(getPromptDerivedFacts(store, root)?.facts.length).toBe(1);

    // Second turn is a #84-style follow-up -> LLM shift must be suppressed, promptCount advances to 2.
    await runAuto(
      { projectRoot: root, promptText: 'docs onlyy, i told you we are not doing devlopment of it yet', agent: 'claude' },
      store,
      alwaysShiftClient,
      undefined,
      { host: { feature1SessionId: 'chat-zero', onShownPromptEnhancement: () => {} } },
    );

    const afterFollowUp = SessionStateManager.load(store, root, Date.now(), { hostSessionId: 'chat-zero', endPreviousSession: false });
    expect(afterFollowUp.current.promptCount).toBe(2);
    expect(afterFollowUp.cooldownPromptCount).toBe(2);
    expect(getPromptDerivedFacts(store, root)?.facts.length).toBe(1);
  });
});
