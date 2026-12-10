import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { renderRecallText } from "../cli/recall.js";
import { FactId } from "../schema/ids.js";
import type { FactRow } from "../services/fact-store.js";
import { renderFacts } from "./tools.js";

const row = (id: string, sourceRef: string | null): FactRow => ({
  id: Schema.decodeUnknownSync(FactId)(id),
  statement: "prefers pnpm",
  subject: "acme",
  validFrom: new Date("2026-10-25T23:30:00.000Z"),
  validTo: null,
  recordedAt: new Date("2026-10-25T23:30:00.000Z"),
  invalidatedAt: null,
  supersedes: null,
  source: "test",
  sourceRef,
});

const FULL_LINES = [
  "- prefers pnpm [acme] (id=8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b, since=2026-10-25T23:30:00.000Z, source=test)",
  "- prefers pnpm [acme] (id=00000000-0000-4000-8000-000000000002, since=2026-10-25T23:30:00.000Z, source=test)",
];

describe("fact lines outside the session start", () => {
  it("CONTRACT: recall_facts and lontar recall keep id and source in every fact line", () => {
    const rows = [
      row("8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b", null),
      row("00000000-0000-4000-8000-000000000002", "session_01RQ"),
    ];
    const renders = [
      renderFacts(rows, null),
      renderRecallText({ facts: rows, capTripped: false, warning: null }),
    ];
    for (const text of renders) {
      expect(text.split("\n").filter((line) => line.startsWith("- "))).toEqual(FULL_LINES);
      // source_ref is left to lontar export.
      expect(text).not.toContain("session_01RQ");
    }
  });
});
