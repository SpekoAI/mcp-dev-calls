import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OPT_OUT_RE,
  appendDialLedger,
  dncAdd,
  dncList,
  dncReason,
  dncRemove,
  isTrustedNumber,
  normalizeE164,
  rateCapReason,
  resolveGuardStateDir,
  scanCalleeTurnsForOptOut,
  trustedNumbers,
} from "../src/safety/guard.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "speko-guard-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("guard normalization", () => {
  it("normalizes formatted E.164-ish strings with the shared strip", () => {
    expect(normalizeE164("+1 (415) 555-0142")).toBe("+14155550142");
    expect(normalizeE164("tel:+1.415.555.0142")).toBe("+14155550142");
  });

  it("resolves the guard state directory from env or the default home path", () => {
    expect(resolveGuardStateDir({ SPEKO_GUARD_STATE_DIR: dir })).toBe(dir);
    expect(resolveGuardStateDir({})).toMatch(/\.speko[/\\]calls$/);
  });
});

describe("dial ledger rate caps", () => {
  const e164 = "+14155550142";
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);

  it("allows the third hourly call and blocks the fourth with minutes to free", () => {
    appendDialLedger({ ts: new Date(now - 50 * 60_000).toISOString(), e164, call_id: "call-1" }, dir);
    appendDialLedger({ ts: new Date(now - 20 * 60_000).toISOString(), e164, call_id: "call-2" }, dir);

    expect(rateCapReason(e164, { dir, now, perHour: 3 })).toBeNull();

    appendDialLedger({ ts: new Date(now - 5 * 60_000).toISOString(), e164, call_id: "call-3" }, dir);
    const reason = rateCapReason(e164, { dir, now, perHour: 3 });
    expect(reason).toMatch(/60 minutes/);
    expect(reason).toMatch(/10 minutes/);
  });

  it("blocks at the 24-hour cap when the hourly cap is not reached", () => {
    for (let i = 0; i < 8; i += 1) {
      appendDialLedger({ ts: new Date(now - (23 - i * 2) * 60 * 60_000).toISOString(), e164, call_id: `call-${i}` }, dir);
    }

    const reason = rateCapReason(e164, { dir, now, perHour: 100, perDay: 8 });
    expect(reason).toMatch(/24 hours/);
    expect(reason).toMatch(/60 minutes/);
  });

  it("keeps rate caps isolated by normalized number", () => {
    for (let i = 0; i < 3; i += 1) {
      appendDialLedger({ ts: new Date(now - i * 60_000).toISOString(), e164, call_id: `call-${i}` }, dir);
    }

    expect(rateCapReason("+14155550143", { dir, now, perHour: 3 })).toBeNull();
  });

  it("skips malformed ledger lines", () => {
    writeFileSync(join(dir, "ledger.jsonl"), "{not json}\n", "utf-8");
    appendFileSync(join(dir, "ledger.jsonl"), `${JSON.stringify({ ts: "not a date", e164 })}\n`, "utf-8");

    expect(rateCapReason(e164, { dir, now, perHour: 1 })).toBeNull();
  });
});

describe("do-not-call ledger", () => {
  it("adds, checks, lists, and removes entries with tombstones and normalized numbers", () => {
    expect(dncReason("+14155550142", dir)).toBeNull();

    dncAdd("+1 (415) 555-0142", { source: "manual", call_id: "call-1", phrase: "stop calling me" }, dir);
    expect(dncReason("+14155550142", dir)).toMatch(/local do-not-call list/);
    expect(dncReason("+14155550142", dir)).toMatch(/speko dnc remove \+14155550142/);

    expect(dncList(dir)).toMatchObject([
      { e164: "+14155550142", source: "manual", call_id: "call-1", phrase: "stop calling me" },
    ]);

    expect(dncRemove("+1 415 555 0142", dir)).toBe(true);
    expect(dncReason("+14155550142", dir)).toBeNull();
    expect(dncList(dir)).toEqual([]);
    expect(readFileSync(join(dir, "dnc.jsonl"), "utf-8")).toContain('"removed":true');

    // Removing a never-listed number is a no-op: false, and NO tombstone line written.
    const linesBefore = readFileSync(join(dir, "dnc.jsonl"), "utf-8").split("\n").filter(Boolean).length;
    expect(dncRemove("+16505550100", dir)).toBe(false);
    const linesAfter = readFileSync(join(dir, "dnc.jsonl"), "utf-8").split("\n").filter(Boolean).length;
    expect(linesAfter).toBe(linesBefore);
  });
});

describe("opt-out detection", () => {
  it("matches FCC per-se opt-out phrases", () => {
    for (const phrase of [
      "stop",
      "stop calling",
      "stop calling me",
      "quit calling",
      "cancel",
      "opt out",
      "unsubscribe",
      "never call me again",
      "never contact me",
      "do not call",
      "don't call me",
      "take me off your list",
      "take my number off",
      "remove me from your list",
      "remove my number",
      "lose my number",
      "stop bothering me",
    ]) {
      expect(phrase.match(OPT_OUT_RE)?.[0]).toBeTruthy();
    }
  });

  it("does not match pinned benign stop/never phrases", () => {
    for (const phrase of ["no, don't stop by", "the bus stop", "we never close"]) {
      expect(phrase.match(OPT_OUT_RE)).toBeNull();
    }
  });

  it("matches 'cancel' only as a bare utterance, not inside a cancellation confirmation", () => {
    expect("cancel".match(OPT_OUT_RE)?.[0]).toBeTruthy();
    expect("Please cancel.".match(OPT_OUT_RE)?.[0]).toBeTruthy();
    // The CALLEE confirming a cancellation the caller asked for must not self-DNC the business.
    for (const phrase of ["sure, I will cancel it", "I'll cancel your reservation right away", "it's been canceled"]) {
      expect(phrase.match(OPT_OUT_RE)).toBeNull();
    }
  });

  it("matches don't/never-call opt-outs beyond 'don't call me' and 'never call me again'", () => {
    for (const phrase of [
      "Please don't call this number again.",
      "Don't call us again",
      "don't call here anymore",
      "never call this number again",
      "never call us again",
      "don't call my number again",
      "don't call this line",
      "don't call again",
      "don't call anymore",
      "don't call any more.",
      "Please don't call back.",
      "No thanks, don't call back",
      "Don't call back ever again.",
      "Please don\u2019t call back\u2026",
      "Don't call us back.",
      // A request, not a statement: "you" before "don't" does not skip the match.
      "I'm asking that you don't call us again.",
      // The statement guard stays on its own line.
      "Thank you\nDon't call this number again.",
    ]) {
      expect(scanCalleeTurnsForOptOut([{ text: phrase }]).matched, phrase).toBe(true);
    }
  });

  it("matches an optional ever / ever again / please between the negation and 'call'", () => {
    for (const phrase of [
      "don't ever call me again",
      "do not ever call this number",
      "never ever call me again",
      "please don't ever call here",
      "Don't ever again call us.",
      "do not please call me again",
      "don't please call this line",
      // "just" before the negation already matched and still does.
      "just don't call me again",
    ]) {
      expect(scanCalleeTurnsForOptOut([{ text: phrase }]).matched, phrase).toBe(true);
    }
  });

  it("normalizes a curly apostrophe before matching and stores the straight form", () => {
    expect(scanCalleeTurnsForOptOut([{ text: "please don\u2019t call me again" }])).toEqual({
      matched: true,
      phrase: "don't call me again",
    });
  });

  it("collapses spaces but keeps line breaks, so the stored phrase stops at the line end", () => {
    expect(scanCalleeTurnsForOptOut([{ text: "Don't   call me again\nMy reference is BLUE" }])).toEqual({
      matched: true,
      phrase: "Don't call me again",
    });
    expect(scanCalleeTurnsForOptOut([{ text: "Don't call me\nMy reference is BLUE" }])).toEqual({
      matched: true,
      phrase: "Don't call me",
    });
    expect(scanCalleeTurnsForOptOut([{ text: "Don't call me again\rMy reference is BLUE" }])).toEqual({
      matched: true,
      phrase: "Don't call me again",
    });
    expect(scanCalleeTurnsForOptOut([{ text: "Don't call me again\u2028My reference is BLUE" }])).toEqual({
      matched: true,
      phrase: "Don't call me again",
    });
    expect(scanCalleeTurnsForOptOut([{ text: "Don't call this\nnumber again." }])).toEqual({
      matched: true,
      phrase: "Don't call this number again",
    });
  });

  it("does not turn a prime mark into a quote in the stored phrase", () => {
    expect(scanCalleeTurnsForOptOut([{ text: "Don't call me about the 12\u2033 bracket." }])).toEqual({
      matched: true,
      phrase: "Don't call me about the 12\u2033 bracket",
    });
  });

  it("does not match call-back, complaint, statement, or cancel phrases", () => {
    for (const phrase of [
      "I'll call you back",
      "they never call me back about my order",
      "you never call me anymore",
      "If they never call again, please let us know.",
      "we don't call it that",
      "If we don't call back today, please call us tomorrow.",
      "We don't call back on weekends.",
      "They don't call us anymore, they fax it.",
      "Don't call back before three. Call me at four.",
      "Don't call any more customers today.",
      // "don't just call" means "not only": a business saying it must not self-DNC.
      "Don't just call us, you can also book online.",
      "We don't ever call back on weekends.",
      "They don't ever call me back.",
      "I don't call back.",
      "WE don't call back.",
      "We usually don't call back.",
      "If they never call us again, who should we contact?",
      // A time limit is not an opt-out.
      "Don't call us back before three. Call us at four.",
      "Don't call again until Friday.",
      "Don't call this number after six.",
      // The callee keeping a booking the caller asked about must not self-DNC the business.
      "don't cancel it",
    ]) {
      expect(scanCalleeTurnsForOptOut([{ text: phrase }]).matched, phrase).toBe(false);
    }
  });

  it("matches list-removal, no-contact and no-more-calls opt-outs", () => {
    for (const phrase of [
      "Please take us off your list.",
      "take us off the calling list",
      "Get me off this list!",
      "take this number off your call list",
      "Can you remove us from your list?",
      "remove me from the list",
      "Please remove this number from your list.",
      "delete our number from all your lists",
      "Please remove this number.",
      "don't contact me again",
      "please don\u2019t contact us again",
      "do not contact me",
      "never contact us again",
      "do not contact this number",
      "stop contacting us",
      "No more calls please.",
      "Please, no more calls.",
      "Thank you. No more calls to this number.",
      "I don't want any more calls",
      "We do not want any more calls from you.",
      "I don't want your calls",
      // A request in the second person is not a statement.
      "I'd like you to take us off your list.",
    ]) {
      expect(scanCalleeTurnsForOptOut([{ text: phrase }]).matched, phrase).toBe(true);
    }
  });

  it("does not match list, contact or call phrases a business says in ordinary talk", () => {
    for (const phrase of [
      "Let me take you off hold.",
      "Can you take us off speaker?",
      "I can take that item off your order.",
      "I'll remove this number from the invoice.",
      "Should I remove this number from your account?",
      "We'll take you off the waiting list.",
      "You are on the list.",
      "I'll put you on our list.",
      "We don't contact customers by phone.",
      "They don't contact us directly.",
      "They never contact us.",
      "Don't contact the front desk, use the website.",
      "Don't contact us before nine.",
      "Please do not contact us until Monday.",
      "Sorry, we take no more calls after five.",
      "No more calls after five.",
      "There are no more calls in the queue.",
      "We don't want any more calls today, the kitchen is closed.",
      "I don't want to miss your call.",
      "We don't want any more delays.",
    ]) {
      expect(scanCalleeTurnsForOptOut([{ text: phrase }]).matched, phrase).toBe(false);
    }
  });

  it("scans callee turns and returns the first matched phrase trimmed to 80 chars", () => {
    const longOptOut = `stop calling me ${"right now ".repeat(20)}`;
    const result = scanCalleeTurnsForOptOut([{ text: "hello" }, { text: longOptOut }]);

    expect(result.matched).toBe(true);
    expect(result.phrase).toHaveLength(80);
    expect(result.phrase).toBe(longOptOut.slice(0, 80));
  });
});

describe("trusted numbers", () => {
  it("parses and normalizes trusted numbers from env without caching", () => {
    const env = { SPEKO_TRUSTED_NUMBERS: "+1 (415) 555-0142, +44 20 7946 0958, ," };
    expect(trustedNumbers(env)).toEqual(new Set(["+14155550142", "+442079460958"]));
    expect(isTrustedNumber("+1 415 555 0142", env)).toBe(true);
    expect(isTrustedNumber("+14155550143", env)).toBe(false);
    expect(trustedNumbers({})).toEqual(new Set());
  });
});
