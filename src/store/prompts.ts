import { saveStore, type Store } from './db.js';
import { redactSecrets } from './redact.js';
import { getConfig } from './config.js';

const DEFAULT_MAX_PER_PROJECT = 500;

export type InsertParams = {
  projectRoot: string;
  promptText: string;
  agent?: string;
  /**
   * Historical capture time (Unix ms). Live prompts omit it and get Date.now();
   * the historical backfill passes the transcript row's real timestamp so recency
   * reads and `captured_at`-based reasoning see true time, not import time.
   */
  capturedAt?: number;
  /** Optional session id (e.g. Desktop host session or Nexpath session) for session-level lineage. */
  sessionId?: string;
};

export type PromptStats = {
  totalPrompts: number;
  dbSizeBytes: number;
  perProject: Array<{
    projectRoot: string;
    count: number;
    oldest: number; // Unix ms
    newest: number; // Unix ms
  }>;
};

/** Insert a prompt, applying secret redaction and enforcing the per-project FIFO cap. Returns row id. */
export function insertPrompt(store: Store, params: InsertParams): number {
  const { projectRoot, promptText, agent, capturedAt, sessionId } = params;
  const text = redactSecrets(promptText);

  store.db.run(
    'INSERT INTO prompts (project_root, prompt_text, agent, captured_at, session_id) VALUES (?, ?, ?, ?, ?)',
    [projectRoot, text, agent ?? null, capturedAt ?? Date.now(), sessionId ?? null]
  );

  const idRes = store.db.exec('SELECT last_insert_rowid()');
  const insertedId = (idRes[0]?.values[0]?.[0] as number) ?? 0;

  // Enforce per-project cap (default 500, user-configurable)
  const maxRaw = getConfig(store.db, 'prompt_store_max_per_project');
  const max = maxRaw !== undefined ? parseInt(maxRaw, 10) : DEFAULT_MAX_PER_PROJECT;

  if (max > 0) {
    store.db.run(
      `DELETE FROM prompts
       WHERE project_root = ?
         AND id NOT IN (
           SELECT id FROM prompts
           WHERE project_root = ?
           ORDER BY id DESC
           LIMIT ?
         )`,
      [projectRoot, projectRoot, max]
    );
  }

  saveStore(store);
  return insertedId;
}

export type BatchPromptRow = Omit<InsertParams, 'projectRoot'>;

/**
 * Insert several prompts for one project, in the given order, with the same redaction and
 * per-project cap as `insertPrompt` — but the store file is written once, not once per row.
 *
 * Used by the history import, which can insert hundreds of rows on a project's first prompt:
 * one save per row rewrites the whole store each time, which on a large store takes long
 * enough to matter inside a hook. The rows go in as one transaction, so a failure leaves the
 * project as it was. The result is identical to calling `insertPrompt` for each row in order.
 */
export function insertPromptsBatch(store: Store, projectRoot: string, rows: readonly BatchPromptRow[]): void {
  if (rows.length === 0) return;
  store.db.run('BEGIN');
  try {
    for (const row of rows) {
      store.db.run(
        'INSERT INTO prompts (project_root, prompt_text, agent, captured_at) VALUES (?, ?, ?, ?)',
        [projectRoot, redactSecrets(row.promptText), row.agent ?? null, row.capturedAt ?? Date.now()]
      );
    }

    // The same cap rule as `insertPrompt`, applied once after the whole batch: keeping the newest
    // `max` ids once gives the same rows as keeping them after every insert.
    const maxRaw = getConfig(store.db, 'prompt_store_max_per_project');
    const max = maxRaw !== undefined ? parseInt(maxRaw, 10) : DEFAULT_MAX_PER_PROJECT;
    if (max > 0) {
      store.db.run(
        `DELETE FROM prompts
         WHERE project_root = ?
           AND id NOT IN (
             SELECT id FROM prompts
             WHERE project_root = ?
             ORDER BY id DESC
             LIMIT ?
           )`,
        [projectRoot, projectRoot, max]
      );
    }
    store.db.run('COMMIT');
  } catch (err) {
    store.db.run('ROLLBACK');
    throw err;
  }

  saveStore(store);
}

/** Delete all prompts for a specific project. */
export function deleteProjectPrompts(store: Store, projectRoot: string): void {
  store.db.run('DELETE FROM prompts WHERE project_root = ?', [projectRoot]);
  saveStore(store);
}

/** Delete all prompts across every project and VACUUM the DB. */
export function deleteAllPrompts(store: Store): void {
  store.db.run('DELETE FROM prompts');
  store.db.run('VACUUM');
  saveStore(store);
}

/**
 * Remove prompts older than `olderThanMs` milliseconds.
 * Optionally scoped to a single project.
 * Returns the number of rows deleted.
 */
export function pruneOlderThan(store: Store, olderThanMs: number, projectRoot?: string): number {
  const cutoff = Date.now() - olderThanMs;

  if (projectRoot) {
    store.db.run(
      'DELETE FROM prompts WHERE project_root = ? AND captured_at < ?',
      [projectRoot, cutoff]
    );
  } else {
    store.db.run('DELETE FROM prompts WHERE captured_at < ?', [cutoff]);
  }

  const deleted = store.db.getRowsModified();
  saveStore(store);
  return deleted;
}

export type RecentPrompt = {
  text:        string;
  capturedAt:  number;
};

/** Return the most recent `limit` prompts for a project, newest first (optionally bounded to id >= minPromptId). */
export function getRecentPrompts(
  store: Store,
  projectRoot: string,
  limit: number,
  minPromptId?: number,
): RecentPrompt[] {
  const hasMinId = minPromptId !== undefined && minPromptId > 0;
  const res = hasMinId
    ? store.db.exec(
        'SELECT prompt_text, captured_at FROM prompts WHERE project_root = ? AND id >= ? ORDER BY id DESC LIMIT ?',
        [projectRoot, minPromptId, limit],
      )
    : store.db.exec(
        'SELECT prompt_text, captured_at FROM prompts WHERE project_root = ? ORDER BY id DESC LIMIT ?',
        [projectRoot, limit],
      );
  return (res[0]?.values ?? []).map((row) => ({
    text:       row[0] as string,
    capturedAt: row[1] as number,
  }));
}

/** Aggregate statistics for the status command. */
export function getPromptStats(store: Store): PromptStats {
  const totalRes = store.db.exec('SELECT COUNT(*) FROM prompts');
  const totalPrompts = (totalRes[0]?.values[0]?.[0] as number) ?? 0;

  const perProjectRes = store.db.exec(
    `SELECT project_root, COUNT(*), MIN(captured_at), MAX(captured_at)
     FROM prompts
     GROUP BY project_root
     ORDER BY project_root`
  );

  const perProject = (perProjectRes[0]?.values ?? []).map((row) => ({
    projectRoot: row[0] as string,
    count: row[1] as number,
    oldest: row[2] as number,
    newest: row[3] as number,
  }));

  const dbSizeBytes = store.db.export().byteLength;

  return { totalPrompts, dbSizeBytes, perProject };
}
