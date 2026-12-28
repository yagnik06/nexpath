import { createHash, randomUUID } from 'node:crypto';
import { readWorkflowState, writeWorkflowState } from '../store/nexpath-files.js';
import type { MaturityLevel } from '../decision-session/content-template-schema.js';
import type { OrchestrationOutcome } from './popup.js';

type Offer = { token: string; promptIndex: number; level: MaturityLevel; expiresAt: number };
type SessionOrchestration = {
  handled?: { promptIndex: number; level: MaturityLevel };
  offer?: Offer;
  echo?: { digest: string; expiresAt: number };
};

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const ECHO_PREFIX = 'For the coding agent — this message is for you and is part of this task.';

function read(root: string): Record<string, SessionOrchestration> {
  return (readWorkflowState(root).orchestration as Record<string, SessionOrchestration> | undefined) ?? {};
}

function write(root: string, sessionId: string, value: SessionOrchestration): void {
  const state = readWorkflowState(root);
  const previous = Object.entries(read(root)).filter(([key]) => key !== sessionId).slice(-31);
  writeWorkflowState(root, { ...state, orchestration: Object.fromEntries([...previous, [sessionId, value]]) });
}

export function beginOrchestrationOffer(
  root: string, sessionId: string, promptIndex: number, level: MaturityLevel, now: number,
): Offer | undefined {
  const sessions = read(root);
  const session = Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : {};
  if (session.offer && session.offer.expiresAt > now) return undefined;
  if (session.handled?.promptIndex === promptIndex && session.handled.level === level) return undefined;
  const offer = { token: randomUUID(), promptIndex, level, expiresAt: now + 65_000 };
  write(root, sessionId, { ...session, offer });
  return offer;
}

export function noteSilentLevel(root: string, sessionId: string, promptIndex: number): void {
  const session = read(root)[sessionId];
  if (!session?.handled || session.handled.level === 1 || (session.offer && session.offer.expiresAt > Date.now())) return;
  write(root, sessionId, { ...session, handled: { promptIndex, level: 1 } });
}

export function finishOrchestrationOffer(
  root: string, sessionId: string, offer: Offer, outcome?: OrchestrationOutcome, basePrompt?: string,
): boolean {
  const session = read(root)[sessionId];
  if (session?.offer?.token !== offer.token) return false;
  const { offer: _offer, ...next } = session;
  if (outcome) next.handled = { promptIndex: offer.promptIndex, level: offer.level };
  if (basePrompt) next.echo = { digest: digest(basePrompt), expiresAt: Date.now() + 120_000 };
  write(root, sessionId, next);
  return true;
}

/** Only check synthetic-looking text, with exact matching against this module's own delivery record. */
export function isWorkflowOrchestrationEcho(root: string, prompt: string): boolean {
  if (!prompt.startsWith(ECHO_PREFIX)) return false;
  try {
    const fingerprint = digest(prompt.trimEnd());
    const now = Date.now();
    return Object.values(read(root)).some(({ echo }) => echo && echo.expiresAt > now && echo.digest === fingerprint);
  } catch {
    return false;
  }
}

export function milestoneId(sessionId: string, promptIndex: number): string {
  return digest(JSON.stringify([sessionId, promptIndex])).slice(0, 12);
}
