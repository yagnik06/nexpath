import { describe, it, expect } from 'vitest';
import { openStore, closeStore } from '../../store/db.js';
import {
  extractResourceConstraints,
  hasExplicitResourceUpdate,
  isSameResourceOverride,
  conflictsWithActiveResourceConstraint,
} from '../core/resource-constraint.js';
import { extractFacts } from '../ingestion/fact-extractor.js';
import { ingestSessionFacts } from '../ingestion/decision-chainer.js';
import { getActiveContextMemory, getContextMemoryHistory } from '../store/historical-map-store.js';
import { selectCandidates } from '../sources/candidate-filter.js';
import { routeSectionsAndCompose, pruneSections } from '../delivery/section-router.js';
import { formatEnhancementChatMessages } from '../clients/f6-delegation-client.js';
import type { ContextMemoryRow, ScoredFact } from '../types/context-engineering.js';

const PROJECT = '/tmp/stale-resource-regression';

function makeRow(id: number, content: string, overrides: Partial<ContextMemoryRow> = {}): ContextMemoryRow {
  return {
    id,
    project_root: PROJECT,
    kind: 'rule',
    key: `rule-${id}`,
    content,
    verbatim: null,
    identities: undefined,
    locked: 0,
    confidence: 0.85,
    staleness: null,
    superseded_by: null,
    active: 1,
    evidence: null,
    created_at: 1000 + id,
    updated_at: 1000 + id,
    ...overrides,
  };
}

function makeScored(row: ContextMemoryRow, score = 0.6): ScoredFact {
  return {
    fact: row,
    score,
    tag: `@${row.kind}:${row.key}`,
    formattedLine: `• ${row.content}`,
    isLocked: row.locked === 1,
  };
}

describe('resource-constraint parsing (narrow, resource-scoped)', () => {
  it('parses disk_space limit, available, and lifted statements', () => {
    expect(extractResourceConstraints('the 15 gb disk space limitation')).toEqual([
      { resource: 'disk_space', state: 'value', valueMb: 15 * 1024, rawValue: '15 GB', polarity: 'limit' },
    ]);
    expect(extractResourceConstraints('now 600 gb space available in the system')).toEqual([
      { resource: 'disk_space', state: 'value', valueMb: 600 * 1024, rawValue: '600 GB', polarity: 'available' },
    ]);
    expect(extractResourceConstraints('The 15 GB disk limit is lifted.')).toEqual([
      { resource: 'disk_space', state: 'lifted' },
    ]);
  });

  it('keeps separate clauses isolated so 32 GB VRAM never leaks onto disk_space', () => {
    const parsed = extractResourceConstraints('RTX 5090 has 32 GB VRAM. The disk space issue is solved.');
    expect(parsed).toEqual([
      { resource: 'vram', state: 'value', valueMb: 32 * 1024, rawValue: '32 GB', polarity: 'unknown' },
      { resource: 'disk_space', state: 'lifted' },
    ]);
  });

  it('never matches bare durations, section numbers, or unrelated resources', () => {
    expect(extractResourceConstraints('GPU samples every 15 s')).toEqual([]);
    expect(extractResourceConstraints('All 24 §15 areas completed')).toEqual([]);
    expect(isSameResourceOverride('RTX 5090 has 32 GB VRAM.', 'now 600 gb space available')).toBe(false);
    expect(isSameResourceOverride('HTTP timeout is 15 s.', 'now 600 gb space available')).toBe(false);
    expect(hasExplicitResourceUpdate('now 600 gb space available')).toBe(true);
    expect(hasExplicitResourceUpdate('HTTP timeout is 15 s')).toBe(false);
  });

  it('detects stale MemOS conflicts conservatively on the exact same resource only', () => {
    expect(
      conflictsWithActiveResourceConstraint(
        'now do you remember about the 15 gb disk space limitation in this system due to which some of your phases were blocked?',
        ['you can now start the entire recovery process. and now 600 gb space available in the system']
      )
    ).toBe(true);

    // Negative: different resource (VRAM) and unrelated question
    expect(
      conflictsWithActiveResourceConstraint(
        'RTX 5090 has 32 GB VRAM available.',
        ['now 600 gb space available in the system']
      )
    ).toBe(false);
    expect(
      conflictsWithActiveResourceConstraint(
        'Why are the computeBackoff delays exponential now? They use jitter too.',
        ['now 600 gb space available in the system']
      )
    ).toBe(false);
  });
});

describe('emptyops 715 -> 716 -> R1 regression sequence', () => {
  it('ignores question 715, captures unlocked 716 override, and drops stale 15 GB MemOS trace', async () => {
    const store = await openStore(':memory:');
    try {
      // Prompt 715 (question — must NOT become a rule)
      const q715 = extractFacts({
        projectRoot: PROJECT,
        prompt: 'now do you remember about the 15 gb disk space limitation in this system due to which some of your phases were blocked?',
        assistantResponse: '',
      });
      expect(q715.filter((f) => f.kind === 'rule')).toHaveLength(0);

      // Prompt 716 (real user update with NO lock keyword)
      const r716 = ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt:
          'We had not started any recovery builds or downloads. I haven’t rechecked disk space now.\n' +
          '=> you can now start the entire recovery process. and now 600 gb space available in the system so you do not need to worry about disk space',
        assistantResponse: '',
      });
      const active = getActiveContextMemory(store, PROJECT);
      expect(r716.insertedCount).toBeGreaterThanOrEqual(1);
      const overrideRow = active.find((r) => r.content.includes('600 gb'));
      expect(overrideRow).toBeDefined();
      expect(overrideRow!.locked).toBe(0); // never auto-locked

      // Next turn R1: MemOS returns BOTH the stale 15 GB question trace AND an unrelated question trace
      const sel = selectCandidates(
        active,
        {
          succeeded: ['memos'],
          failed: [],
          candidates: [
            {
              source: 'memos',
              ref: 'tr_ezkrhs799h8e',
              text: 'now do you remember about the 15 gb disk space limitation in this system due to which some of your phases were blocked?',
              score: 0.9,
            },
            {
              source: 'memos',
              ref: 'tr_unrelated_q',
              text: 'Why are the computeBackoff delays exponential now? They use jitter too.',
              score: 0.8,
            },
          ],
        },
        []
      );

      expect(sel.droppedReplaced).toBe(1);
      expect(sel.rows.some((r) => r.content.includes('15 gb'))).toBe(false);
      expect(sel.rows.some((r) => r.content.includes('computeBackoff'))).toBe(true);
    } finally {
      closeStore(store);
    }
  });

  it('supersedes a locked disk rule on explicit lift or new disk capacity, without touching VRAM or other locked rules', async () => {
    const store = await openStore(':memory:');
    try {
      ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt: 'Final decision: disk space limit is 15 GB.',
        assistantResponse: '',
      });
      ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt: 'Final decision: RTX 5090 has 32 GB VRAM.',
        assistantResponse: '',
      });
      ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt: 'Final decision: never modify character files.',
        assistantResponse: '',
      });

      const res = ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt: 'now 600 gb space available in the system',
        assistantResponse: '',
      });

      expect(res.supersededCount).toBe(1);
      const active = getActiveContextMemory(store, PROJECT);
      const history = getContextMemoryHistory(store, PROJECT);

      // Old 15 GB disk rule is superseded (preserved in history, absent from active)
      expect(active.some((r) => r.content.includes('15 GB'))).toBe(false);
      expect(history.some((r) => r.content.includes('15 GB') && r.superseded_by !== null)).toBe(true);

      // Unrelated locked rules remain active and untouched
      expect(active.some((r) => r.content.includes('32 GB VRAM'))).toBe(true);
      expect(active.some((r) => r.content.includes('never modify character files'))).toBe(true);
      expect(active.some((r) => r.content.includes('600 gb'))).toBe(true);
    } finally {
      closeStore(store);
    }
  });

  it('supersedes a locked disk rule when explicitly lifted without a new number', async () => {
    const store = await openStore(':memory:');
    try {
      ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt: 'Final decision: disk space limit is 15 GB.',
        assistantResponse: '',
      });
      const lift = ingestSessionFacts(store, {
        projectRoot: PROJECT,
        prompt: 'The 15 GB disk limit is lifted.',
        assistantResponse: '',
      });
      expect(lift.supersededCount).toBe(1);
      const active = getActiveContextMemory(store, PROJECT);
      expect(active.some((r) => r.content.includes('disk space limit is 15 GB'))).toBe(false);
    } finally {
      closeStore(store);
    }
  });
});

describe('section routing & composer separation for memos_recall', () => {
  it('routes memos_recall to non-mandatory historical_session_notes while preserving project_grounding_facts', () => {
    const memosRow = makeRow(-1, 'Earlier session asked about timeout retries.', { kind: 'memos_recall', key: 'memos-1' });
    const ruleRow = makeRow(1, 'Use SQLite WAL mode for local persistence.', { kind: 'rule', key: 'rule-wal', locked: 0 });

    const routed = routeSectionsAndCompose(
      'Check storage setup',
      [makeScored(ruleRow, 0.3), makeScored(memosRow, 0.4)],
      ['Active branch: feature1/context-engineering']
    );

    const grounding = routed.sections.find((s) => s.id === 'project_grounding_facts');
    const historical = routed.sections.find((s) => s.id === 'historical_session_notes');

    expect(grounding).toBeDefined();
    expect(grounding!.isMandatorySurvivorSection).toBe(true);
    expect(grounding!.lines.join('\n')).not.toContain('timeout retries');

    expect(historical).toBeDefined();
    expect(historical!.title).toBe('Historical session notes (unverified)');
    expect(historical!.isMandatorySurvivorSection).toBe(false);
    expect(historical!.lines.join('\n')).toContain('timeout retries');

    // Pruner drops non-mandatory historical notes while preserving project_grounding_facts
    const pruned = pruneSections(routed.sections, 2);
    expect(pruned.some((s) => s.id === 'project_grounding_facts')).toBe(true);
    expect(pruned.some((s) => s.id === 'historical_session_notes')).toBe(false);

    // Composer system prompt warns not to treat historical notes as locked decisions
    const messages = formatEnhancementChatMessages('Check storage setup', routed.sections);
    expect(messages[0].content).toContain('Historical session notes (unverified)');
    expect(messages[0].content).toContain('never state it as a current locked decision');
  });
});
