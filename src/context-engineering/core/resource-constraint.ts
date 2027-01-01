/**
 * Feature 1 — Context Engineering: Resource-Scoped Constraint Parsing
 *
 * Parses narrow, unambiguous numeric capacity/limit statements tied to a specific
 * resource bucket (`disk_space`, `vram`, `ram`) so updates like "now 600 gb space
 * available" can safely supersede stale constraints on the SAME resource (e.g.
 * "15 gb disk space limit") without ever touching unrelated resources (e.g.
 * "32 GB VRAM" or "15 s timeout").
 *
 * Kept intentionally strict to avoid false-positive supersessions on generic
 * words like "GB" or "limit".
 */

export type ResourceBucket = 'disk_space' | 'vram' | 'ram';
export type ConstraintPolarity = 'limit' | 'available' | 'unknown';

export type ResourceConstraint =
  | {
      resource: ResourceBucket;
      state: 'value';
      /** Normalized size in MiB (1 GiB = 1024 MiB, 1 TiB = 1024 * 1024 MiB). */
      valueMb: number;
      rawValue: string;
      polarity: ConstraintPolarity;
    }
  | {
      resource: ResourceBucket;
      state: 'lifted';
    };

/** Clause-local regexes — order matters (`vram` wins over generic `ram`). */
const RESOURCE_PATTERNS: ReadonlyArray<{ resource: ResourceBucket; re: RegExp }> = [
  {
    resource: 'disk_space',
    re: /\b(?:disk(?:\s+space)?|storage(?:\s+space)?|free\s+space|available\s+space|filesystem\s+space|space\s+(?:limit|limits|limitation|cap|issue|constraint|available|free|left|remaining)|hdd|ssd)\b/gi,
  },
  {
    resource: 'vram',
    re: /\b(?:vram|gpu\s+memory|video\s+memory)\b/gi,
  },
  {
    resource: 'ram',
    re: /\b(?:system\s+ram|host\s+ram|host\s+memory|\bram\b)\b/gi,
  },
];

const SIZE_RE = /\b(\d+(?:\.\d+)?)\s*(tib|tb|gib|gb|mib|mb)\b/i;

const LIFT_RE =
  /\b(?:lifted|removed|cleared|resolved|solved|no\s+longer\s+(?:limited|capped|blocked)|no\s+(?:more\s+)?(?:limit|cap|limitation)|(?:limit|cap|limitation)\s+(?:is\s+|has\s+been\s+|was\s+)?(?:lifted|removed|gone|resolved|solved)|space\s+issue\s+(?:is\s+|has\s+been\s+|was\s+)?(?:solved|resolved|fixed))\b/i;

const LIMIT_POLARITY_RE =
  /\b(?:limit|limits|limitation|limitations|cap|capped|max|maximum|only|quota|blocked|under|within|at\s+most)\b/i;

const AVAILABLE_POLARITY_RE =
  /\b(?:available|free|freed|expanded|upgraded|increased|now\s+have|now\s+\d)\b/i;

/** Maximum character distance on either side of the resource noun to inspect. */
const CLAUSE_WINDOW_CHARS = 55;

function toMb(amount: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'tb' || u === 'tib') return amount * 1024 * 1024;
  if (u === 'gb' || u === 'gib') return amount * 1024;
  return amount;
}

/**
 * Splits text into small clauses so a size mentioned for one resource (e.g.
 * "32 GB VRAM") cannot leak onto a different resource in another clause
 * (e.g. "disk space issue solved").
 */
function splitClauses(text: string): string[] {
  return text
    .split(/(?:[\r\n]+|=>|[.;!?]+)/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

/**
 * Extracts explicit resource-scoped capacity/limit constraints from text.
 * Returns at most one entry per resource bucket (last explicit mention wins).
 */
export function extractResourceConstraints(text: string): ResourceConstraint[] {
  if (!text) return [];
  const byResource = new Map<ResourceBucket, ResourceConstraint>();

  for (const clause of splitClauses(text)) {
    for (const { resource, re } of RESOURCE_PATTERNS) {
      re.lastIndex = 0;
      const match = re.exec(clause);
      if (!match) continue;

      const start = Math.max(0, match.index - CLAUSE_WINDOW_CHARS);
      const end = Math.min(clause.length, match.index + match[0].length + CLAUSE_WINDOW_CHARS);
      const window = clause.slice(start, end);

      const sizeMatch = SIZE_RE.exec(window);
      const isLifted = LIFT_RE.test(window);

      if (sizeMatch) {
        const amount = Number.parseFloat(sizeMatch[1]);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const unit = sizeMatch[2];
        const polarity: ConstraintPolarity = AVAILABLE_POLARITY_RE.test(window)
          ? 'available'
          : LIMIT_POLARITY_RE.test(window)
            ? 'limit'
            : 'unknown';
        // Guard against "limit of 15 GB is lifted" being parsed as an active limit.
        if (isLifted && polarity !== 'available') {
          byResource.set(resource, { resource, state: 'lifted' });
        } else {
          byResource.set(resource, {
            resource,
            state: 'value',
            valueMb: toMb(amount, unit),
            rawValue: `${sizeMatch[1]} ${unit.toUpperCase()}`,
            polarity,
          });
        }
        continue;
      }

      if (isLifted) {
        byResource.set(resource, { resource, state: 'lifted' });
      }
    }
  }

  return Array.from(byResource.values());
}

/**
 * True when `text` is an explicit declarative resource constraint update
 * (a lift/resolution, or a numeric limit/available statement).
 */
export function hasExplicitResourceUpdate(text: string): boolean {
  const constraints = extractResourceConstraints(text);
  return constraints.some((c) => c.state === 'lifted' || c.polarity !== 'unknown');
}

/**
 * True when `newerText` explicitly overrides/supersedes `olderText` on the
 * exact same resource bucket (e.g. `disk_space: 15 GB limit` → `disk_space: 600 GB available`,
 * or `disk_space: 15 GB limit` → `disk_space: lifted`).
 * Never returns true across different resources (`disk_space` ≠ `vram` ≠ `ram`).
 */
export function isSameResourceOverride(olderText: string, newerText: string): boolean {
  const older = extractResourceConstraints(olderText);
  const newer = extractResourceConstraints(newerText);
  if (older.length === 0 || newer.length === 0) return false;

  for (const n of newer) {
    for (const o of older) {
      if (o.resource !== n.resource) continue;
      if (n.state === 'lifted') return true;
      if (o.state === 'lifted' && n.state === 'value' && n.polarity === 'limit') return true;
      if (o.state === 'value' && n.state === 'value' && o.valueMb !== n.valueMb) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when an unverified tool candidate (e.g. a raw MemOS trace) quotes a
 * stale/conflicting value for a resource that already has an active constraint
 * in `context_memory`.
 *
 * Intentionally conservative:
 *  - Only fires on exact same `ResourceBucket`.
 *  - Drops when active is `lifted` and candidate quotes a numeric value/limit.
 *  - Drops when active is `value` (e.g. 600 GB available) and candidate quotes
 *    a different numeric value on that resource (e.g. 15 GB limit).
 *  - Never drops traces that don't mention a conflicting resource constraint.
 */
export function conflictsWithActiveResourceConstraint(
  candidateText: string,
  activeTexts: readonly string[]
): boolean {
  const candidate = extractResourceConstraints(candidateText);
  if (candidate.length === 0) return false;

  for (const activeText of activeTexts) {
    const active = extractResourceConstraints(activeText);
    if (active.length === 0) continue;

    for (const a of active) {
      for (const c of candidate) {
        if (a.resource !== c.resource) continue;
        // Do not drop a trace that itself states the lifted state unless active sets a new limit.
        if (a.state === 'lifted' && c.state === 'value' && c.polarity !== 'available') {
          return true;
        }
        if (a.state === 'value' && c.state === 'value' && c.valueMb !== a.valueMb) {
          // Only treat as conflicting when the candidate states a limit or different available cap.
          if (c.polarity === 'limit' || a.polarity === 'available') {
            return true;
          }
        }
      }
    }
  }

  return false;
}
