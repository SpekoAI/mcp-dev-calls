import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RATE_CAP_PER_NUMBER_DAY, RATE_CAP_PER_NUMBER_HOUR } from "../constants.js";

const LEDGER_FILE = "ledger.jsonl";
const DNC_FILE = "dnc.jsonl";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60 * 1000;

export function normalizeE164(raw: string): string {
  return raw.replace(/[^\d+]/g, "");
}

export function resolveGuardStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.SPEKO_GUARD_STATE_DIR ?? "").trim();
  return override || join(homedir(), ".speko", "calls");
}

function ensureGuardStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function appendJsonLine(dir: string, file: string, record: Record<string, unknown>): void {
  ensureGuardStateDir(dir);
  appendFileSync(join(dir, file), `${JSON.stringify(record)}\n`, { encoding: "utf-8", flag: "a" });
}

function readLines(file: string): string[] {
  try {
    return readFileSync(file, "utf-8").split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function parseObject(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function appendDialLedger(
  entry: { ts?: string; e164: string; call_id: string | null; after_hours_confirmation?: string },
  dir = resolveGuardStateDir(),
): void {
  const record: Record<string, unknown> = {
    ts: entry.ts ?? new Date().toISOString(),
    e164: normalizeE164(entry.e164),
    call_id: entry.call_id,
  };
  if (entry.after_hours_confirmation !== undefined) {
    record.after_hours_confirmation = entry.after_hours_confirmation;
  }
  appendJsonLine(dir, LEDGER_FILE, record);
}

interface LedgerEntry {
  tsMs: number;
  e164: string;
}

function readLedger(dir: string): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  for (const line of readLines(join(dir, LEDGER_FILE))) {
    const record = parseObject(line);
    if (!record || typeof record.ts !== "string" || typeof record.e164 !== "string") continue;
    const tsMs = Date.parse(record.ts);
    const e164 = normalizeE164(record.e164);
    if (!Number.isFinite(tsMs) || !e164) continue;
    entries.push({ tsMs, e164 });
  }
  return entries;
}

function positiveCap(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function entriesWithin(entries: LedgerEntry[], normalized: string, nowMs: number, windowMs: number): LedgerEntry[] {
  return entries
    .filter((entry) => entry.e164 === normalized && entry.tsMs <= nowMs && nowMs - entry.tsMs < windowMs)
    .sort((a, b) => a.tsMs - b.tsMs);
}

function rateCapMessage(normalized: string, count: number, windowLabel: string, windowMs: number, oldestTsMs: number, nowMs: number): string {
  const minutes = Math.max(1, Math.ceil((windowMs - (nowMs - oldestTsMs)) / MINUTE_MS));
  return (
    `Rate cap reached for ${normalized}: ${count} calls in the last ${windowLabel}. ` +
    `Retry in ${minutes} minute${minutes === 1 ? "" : "s"} when the oldest counted attempt ages out.`
  );
}

export function rateCapReason(
  e164: string,
  opts: { dir?: string; perHour?: number; perDay?: number; now?: number } = {},
): string | null {
  const normalized = normalizeE164(e164);
  if (!normalized) return null;

  const dir = opts.dir ?? resolveGuardStateDir();
  const nowMs = opts.now ?? Date.now();
  const perHour = positiveCap(opts.perHour, RATE_CAP_PER_NUMBER_HOUR);
  const perDay = positiveCap(opts.perDay, RATE_CAP_PER_NUMBER_DAY);
  const entries = readLedger(dir);

  const hourEntries = entriesWithin(entries, normalized, nowMs, HOUR_MS);
  if (hourEntries.length >= perHour) {
    return rateCapMessage(normalized, hourEntries.length, "60 minutes", HOUR_MS, hourEntries[0].tsMs, nowMs);
  }

  const dayEntries = entriesWithin(entries, normalized, nowMs, DAY_MS);
  if (dayEntries.length >= perDay) {
    return rateCapMessage(normalized, dayEntries.length, "24 hours", DAY_MS, dayEntries[0].tsMs, nowMs);
  }

  return null;
}

interface DncEntry {
  e164: string;
  ts: string;
  source: string;
  call_id?: string;
  phrase?: string;
}

function readDncNet(dir: string): Map<string, DncEntry> {
  const net = new Map<string, DncEntry>();
  for (const line of readLines(join(dir, DNC_FILE))) {
    const record = parseObject(line);
    if (!record || typeof record.e164 !== "string") continue;
    const e164 = normalizeE164(record.e164);
    if (!e164) continue;

    if (record.removed === true) {
      net.delete(e164);
      continue;
    }

    if (typeof record.ts !== "string" || typeof record.source !== "string") continue;
    const entry: DncEntry = { e164, ts: record.ts, source: record.source };
    if (typeof record.call_id === "string") entry.call_id = record.call_id;
    if (typeof record.phrase === "string") entry.phrase = record.phrase;
    net.set(e164, entry);
  }
  return net;
}

export function dncReason(e164: string, dir = resolveGuardStateDir()): string | null {
  const normalized = normalizeE164(e164);
  if (!normalized || !readDncNet(dir).has(normalized)) return null;
  return (
    `Dialing ${normalized} is blocked: the number is on the local do-not-call list. ` +
    `Remove it with: speko dnc remove ${normalized}.`
  );
}

export function dncAdd(
  e164: string,
  meta: { source: "auto" | "manual"; call_id?: string; phrase?: string },
  dir = resolveGuardStateDir(),
): void {
  const record: Record<string, unknown> = {
    e164: normalizeE164(e164),
    ts: new Date().toISOString(),
    source: meta.source,
  };
  if (meta.call_id !== undefined) record.call_id = meta.call_id;
  if (meta.phrase !== undefined) record.phrase = meta.phrase;
  appendJsonLine(dir, DNC_FILE, record);
}

export function dncRemove(e164: string, dir = resolveGuardStateDir()): boolean {
  const normalized = normalizeE164(e164);
  if (!normalized) return false;
  const wasListed = readDncNet(dir).has(normalized);
  // Only write a tombstone for a live entry — removing a never-listed number is a no-op,
  // not a useless ledger record.
  if (wasListed) {
    appendJsonLine(dir, DNC_FILE, { e164: normalized, ts: new Date().toISOString(), removed: true });
  }
  return wasListed;
}

export function dncList(dir = resolveGuardStateDir()): Array<{ e164: string; ts: string; source: string; call_id?: string; phrase?: string }> {
  return [...readDncNet(dir).values()];
}

// The tail stays on one line, so a stored phrase never carries the next line of the transcript.
const OPT_OUT_TAIL = String.raw`(?:[^\S\n]+[^.!?\n]{0,160})?`;
// Who or what the callee tells us not to call: "don't call us", "never call this number again".
const OPT_OUT_CALL_TARGET = String.raw`(?:me|us|this\s+(?:number|line)|my\s+number|here)`;
// Optional word between the negation and "call": "don't ever call me again", "never ever call".
// Not "just": "don't just call us, you can also book online" means "not only", not an opt-out.
const OPT_OUT_CALL_ADVERB = String.raw`(?:(?:ever(?:\s+again)?|please)\s+)?`;
// Skips a statement on the same line: "we don't call back", "we usually don't call back", "if they
// never call us again". Not "you": "I'm asking that you don't call us again" is a request.
const OPT_OUT_NOT_A_STATEMENT = String.raw`(?<!\b(?:i|we|they)(?:[^\S\n]+(?:\w+ly|just))?[^\S\n]+)`;
// A time limit is not an opt-out: "don't call us back before three", "don't call again until Friday".
const OPT_OUT_NO_TIME_LIMIT = String.raw`(?!(?:[^\S\n]+(?:back|again))?[^\S\n]+(?:before|until|till|after)\b)`;
// A bare "back" or "any more" counts only at a clause end, so "don't call any more customers" and
// "don't call back today" stay unmatched.
const OPT_OUT_CLAUSE_END = String.raw`(?=\s*(?:[.!?,;\n]|$))`;

// A caller's list, as the callee names it: "your list", "the calling list", "all your call lists".
const OPT_OUT_LIST = String.raw`(?:all\s+)?(?:of\s+)?(?:your|the|this|that)\s+(?:(?:call|calling|phone|contact|marketing|mailing)\s+)?lists?`;
// Who must not be contacted. Narrower than OPT_OUT_CALL_TARGET: "contact here" is not a phrase.
const OPT_OUT_CONTACT_TARGET = String.raw`(?:me|us|this\s+(?:number|line))`;
// What the callee wants off that list. "me" and "my number" keep their own wider lines below.
const OPT_OUT_LIST_ENTRY = String.raw`(?:me|us|(?:this|my|our)\s+(?:phone\s+)?number)`;
// "until" and the like, hours and weekdays: "no more calls after five" limits when, not whether.
const OPT_OUT_NO_LATER_LIMIT = String.raw`(?![^.!?\n]{0,60}\b(?:before|until|till|after|today|tonight|tomorrow|this\s+(?:morning|afternoon|evening|week)|right\s+now|at\s+the\s+moment)\b)`;

export const OPT_OUT_RE = new RegExp(
  [
    String.raw`^\s*(?:please\s+)?stop\s*[.!?]*\s*$`,
    String.raw`\bstop\s+calling(?:\s+me)?${OPT_OUT_TAIL}\b`,
    String.raw`\bstop\s+contacting\s+${OPT_OUT_CONTACT_TARGET}${OPT_OUT_TAIL}\b`,
    String.raw`\bstop\s+bothering\s+me${OPT_OUT_TAIL}\b`,
    String.raw`\bquit\s+calling${OPT_OUT_TAIL}\b`,
    // Bare-utterance only: businesses legitimately say "I'll cancel it" when the CALLER
    // asked to cancel a booking — that must not self-DNC the business's number.
    String.raw`^\s*(?:please\s+)?cancel\s*[.!?]*\s*$`,
    String.raw`\bopt\s+out\b`,
    String.raw`\bunsubscribe\b`,
    // Needs a target and "again": "they never call me back", "you never call me anymore" and
    // "if they never call again" are complaints or asides, not opt-outs.
    String.raw`${OPT_OUT_NOT_A_STATEMENT}\bnever\s+${OPT_OUT_CALL_ADVERB}call\s+${OPT_OUT_CALL_TARGET}\s+again${OPT_OUT_TAIL}\b`,
    String.raw`\bnever\s+contact\s+me${OPT_OUT_TAIL}\b`,
    String.raw`\bdo\s+not\s+${OPT_OUT_CALL_ADVERB}call${OPT_OUT_TAIL}\b`,
    String.raw`\bdon'?t\s+call\s+me${OPT_OUT_TAIL}\b`,
    // Wider "don't call" forms. The adverb sits here, not on the plain "don't call me" line above
    // (unchanged from before), so the statement guard also covers "they don't ever call me back".
    // "we don't call it that" has no target and never matches.
    String.raw`${OPT_OUT_NOT_A_STATEMENT}\bdon'?t\s+${OPT_OUT_CALL_ADVERB}call\s+(?:${OPT_OUT_CALL_TARGET}|again|anymore|(?:back(?:\s+(?:ever\s+)?again)?|any\s+more)${OPT_OUT_CLAUSE_END})${OPT_OUT_NO_TIME_LIMIT}${OPT_OUT_TAIL}\b`,
    String.raw`\btake\s+me\s+off(?:\s+your\s+list)?${OPT_OUT_TAIL}\b`,
    String.raw`\btake\s+my\s+number\s+off(?:\s+your\s+list)?${OPT_OUT_TAIL}\b`,
    String.raw`\bremove\s+me\s+from\s+your\s+list${OPT_OUT_TAIL}\b`,
    String.raw`\bremove\s+my\s+number${OPT_OUT_TAIL}\b`,
    String.raw`\blose\s+my\s+number${OPT_OUT_TAIL}\b`,
    // The list must be named: "take us off hold" and "remove this number from the invoice" are not
    // opt-outs. "we'll take you off the list" has no entry word and never matches.
    String.raw`${OPT_OUT_NOT_A_STATEMENT}\b(?:take|get)\s+${OPT_OUT_LIST_ENTRY}\s+off\s+(?:of\s+)?${OPT_OUT_LIST}\b`,
    String.raw`${OPT_OUT_NOT_A_STATEMENT}\b(?:remove|delete)\s+${OPT_OUT_LIST_ENTRY}\s+from\s+${OPT_OUT_LIST}\b`,
    // Bare "remove this number" only at a clause end, for the same reason.
    String.raw`${OPT_OUT_NOT_A_STATEMENT}\bremove\s+this\s+(?:phone\s+)?number${OPT_OUT_CLAUSE_END}`,
    String.raw`${OPT_OUT_NOT_A_STATEMENT}\b(?:don'?t|do\s+not|never)\s+${OPT_OUT_CALL_ADVERB}contact\s+${OPT_OUT_CONTACT_TARGET}\b${OPT_OUT_NO_LATER_LIMIT}${OPT_OUT_TAIL}`,
    // "No more calls" opens a clause as a demand; mid-clause it is a report ("we got no more calls").
    String.raw`(?:^|[.!?,;\n][^\S\n]*|\bplease\s+)no\s+more\s+(?:phone\s+)?calls(?:\s+(?:please|to\s+${OPT_OUT_CONTACT_TARGET}|from\s+you))?${OPT_OUT_CLAUSE_END}`,
    String.raw`\b(?:i|we)\s+(?:don'?t|do\s+not)\s+want\s+(?:any\s+more|any\s+further|more|(?:any\s+)?(?:of\s+)?(?:your|these))\s+(?:phone\s+)?calls\b${OPT_OUT_NO_LATER_LIMIT}${OPT_OUT_TAIL}`,
  ].join("|"),
  "i",
);

// Transcripts often spell "don't" with a typographic apostrophe (U+2019), which OPT_OUT_RE would
// miss. Straighten quotes and the ellipsis, and collapse runs of spaces before matching. Every
// line break becomes "\n" and stays: OPT_OUT_TAIL stops at one.
function normalizeCalleeText(text: string): string {
  return text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\u2018\u2019\u201A\u201B\u02BC]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/[^\S\n]+/g, " ");
}

export function scanCalleeTurnsForOptOut(turns: Array<{ text: string }>): { matched: boolean; phrase?: string } {
  for (const turn of turns) {
    const match = normalizeCalleeText(turn.text).match(OPT_OUT_RE);
    if (match?.[0]) {
      // A target can span a line break ("this\nnumber"); store the phrase on one line.
      return { matched: true, phrase: match[0].replace(/\s+/g, " ").trim().slice(0, 80) };
    }
  }
  return { matched: false };
}

export function trustedNumbers(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    (env.SPEKO_TRUSTED_NUMBERS ?? "")
      .split(",")
      .map((number) => normalizeE164(number.trim()))
      .filter(Boolean),
  );
}

export function isTrustedNumber(e164: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return trustedNumbers(env).has(normalizeE164(e164));
}
