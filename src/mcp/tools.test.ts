import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { renderFactLine } from "../domain/fact-line.js";
import { FactId, NoteId } from "../schema/ids.js";
import { DEFAULT_NOTE_LIMIT } from "../services/note-store.js";
import { READING_RULE } from "./reading-rule.js";
import { renderFacts, renderNotes, TOOL_DEFINITIONS } from "./tools.js";

const byName = (name: string) => TOOL_DEFINITIONS.find((t) => t.name === name);

const factId = Schema.decodeUnknownSync(FactId)("8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b");
const noteId = Schema.decodeUnknownSync(NoteId)("8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6c");

const baseFact = {
  id: factId,
  statement: "prefers pnpm",
  subject: null,
  validFrom: new Date("2026-01-01T00:00:00Z"),
  validTo: null,
  recordedAt: new Date("2026-01-01T00:00:00Z"),
  invalidatedAt: null,
  supersedes: null,
  source: "test",
  sourceRef: null,
};

const baseNote = {
  id: noteId,
  title: "Deploy day",
  body: "Shipped it.",
  occurredAt: new Date("2026-01-01T00:00:00Z"),
  recordedAt: new Date("2026-01-01T00:00:00Z"),
  supersededBy: null,
  source: "test",
  sourceRef: null,
  rank: 1,
};

describe("tool definitions", () => {
  it("exposes exactly the six tools in the spec", () => {
    expect(TOOL_DEFINITIONS.map((t) => t.name).sort()).toEqual([
      "forget",
      "recall_facts",
      "remember_fact",
      "remember_note",
      "revise_fact",
      "search_notes",
    ]);
  });

  it("NEVER exposes a space parameter on any tool", () => {
    // Isolation must be structural. A space argument would make it a model
    // judgment call, which is the thing the design rejects outright.
    for (const tool of TOOL_DEFINITIONS) {
      const properties = Object.keys(tool.inputSchema.properties ?? {});
      expect(properties).not.toContain("space");
      expect(properties).not.toContain("space_id");
    }
  });

  it("emits flat JSON Schema with no $ref or $defs", () => {
    for (const tool of TOOL_DEFINITIONS) {
      const serialized = JSON.stringify(tool.inputSchema);
      expect(serialized).not.toContain("$defs");
      expect(serialized).not.toContain("$ref");
      expect(serialized).not.toContain("$schema");
    }
  });

  it("gives every property a human title, never a leaked filter name", () => {
    for (const tool of TOOL_DEFINITIONS) {
      for (const [key, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        const title = (schema as { title?: string }).title;
        expect(title, `${tool.name}.${key}`).toBeDefined();
        expect(title, `${tool.name}.${key}`).not.toMatch(/^(minLength|maxLength|between|int)\(/);
      }
    }
  });

  it("declares remember_fact's required and optional parameters", () => {
    const tool = byName("remember_fact");
    expect(tool?.inputSchema.required).toEqual(["statement"]);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      "statement",
      "subject",
      "valid_from",
    ]);
  });

  it("CONTRACT: the remember_fact subject description names the owning project or me", () => {
    const subject = byName("remember_fact")?.inputSchema.properties?.["subject"] as {
      description?: string;
    };
    expect(subject.description).toContain("the project that owns the decision");
    expect(subject.description).toContain("'me'");
    expect(subject.description).toContain("main checkout");
    // It used to suggest topic tags, which is how the stored subjects drifted.
    expect(subject.description).not.toMatch(/for example|tooling|employer/);
  });

  it("keeps revise_fact's reason discriminator required and closed", () => {
    const tool = byName("revise_fact");
    expect(tool?.inputSchema.required?.sort()).toEqual(["id", "reason"]);
    const reason = tool?.inputSchema.properties?.["reason"] as { enum?: string[] };
    // Never optional: it is the one distinction the whole model exists to preserve.
    expect(reason.enum).toEqual(["corrected", "ended"]);
  });

  it("CONTRACT: search_notes states the real default limit", () => {
    const limit = byName("search_notes")?.inputSchema.properties?.["limit"] as {
      description?: string;
    };
    expect(limit.description).toBe(`Maximum notes to return. Defaults to ${DEFAULT_NOTE_LIMIT}.`);
  });

  it("keeps forget.kind closed to fact and note", () => {
    const kind = byName("forget")?.inputSchema.properties?.["kind"] as { enum?: string[] };
    expect(kind.enum).toEqual(["fact", "note"]);
  });

  it("marks the two read tools as read-only and the destructive one as destructive", () => {
    expect(byName("recall_facts")?.annotations.readOnlyHint).toBe(true);
    expect(byName("search_notes")?.annotations.readOnlyHint).toBe(true);
    expect(byName("forget")?.annotations.destructiveHint).toBe(true);
    expect(byName("remember_fact")?.annotations.destructiveHint).toBe(false);
  });

  it("CONTRACT: forget requires full and every other tool requires write", () => {
    expect(Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.name, t.requires]))).toEqual({
      remember_fact: "write",
      remember_note: "write",
      recall_facts: "write",
      search_notes: "write",
      revise_fact: "write",
      forget: "full",
    });
  });
});

describe("renderFacts", () => {
  it("omits the bracketed subject when none is set", () => {
    // The fact is the last line; the reading rule above it mentions "[me]".
    expect(renderFacts([baseFact], null).split("\n").at(-1)).not.toContain("[");
  });

  it("brackets the subject when one is set", () => {
    expect(renderFacts([{ ...baseFact, subject: "tooling" }], null)).toContain("[tooling]");
  });

  it("omits the source ref suffix when none is set", () => {
    const rendered = renderFacts([baseFact], null);
    expect(rendered).toContain("source=test)");
  });

  it("CONTRACT: a recall fact line never shows source_ref, which only machine output shows", () => {
    const rendered = renderFacts(
      [{ ...baseFact, sourceRef: "toolu_01A9xQ7bKcLmN3pR5sT8vW2y" }],
      null,
    );
    expect(rendered).toContain("source=test)");
    expect(rendered).not.toContain("toolu_01A9xQ7bKcLmN3pR5sT8vW2y");
  });

  it("CONTRACT: puts the warning on line 2, between the reading rule and the facts", () => {
    expect(renderFacts([baseFact], "dump-all has been outgrown").split("\n")).toEqual([
      READING_RULE,
      "⚠ dump-all has been outgrown",
      renderFactLine(baseFact),
    ]);
  });

  it("carries no warning marker when none is given", () => {
    expect(renderFacts([baseFact], null)).not.toContain("⚠");
  });
});

describe("renderNotes", () => {
  it("omits the source ref suffix when none is set", () => {
    const rendered = renderNotes([baseNote], 1);
    expect(rendered).toContain("source=test)");
  });

  it("CONTRACT: a search_notes header never shows source_ref, which only machine output shows", () => {
    const rendered = renderNotes([{ ...baseNote, sourceRef: "toolu_01A9xQ7bKcLmN3pR5sT8vW2y" }], 1);
    expect(rendered).toContain("source=test)");
    expect(rendered).not.toContain("toolu_01A9xQ7bKcLmN3pR5sT8vW2y");
  });

  it("adds no footer when every match is shown", () => {
    expect(renderNotes([baseNote], 1)).not.toContain("more note");
  });

  it("CONTRACT: ends with how many more notes matched", () => {
    expect(renderNotes([baseNote], 4)).toMatch(
      /Shipped it\.\n\n---\n\n3 more notes matched; raise limit to see them$/,
    );
  });

  it("says note, not notes, when one more matched", () => {
    expect(renderNotes([baseNote], 2)).toMatch(/\n\n1 more note matched; raise limit to see it$/);
  });
});
