import { SqlClient } from "@effect/sql";
import { Cause, Effect, Exit, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { recallFacts, rememberFact } from "../services/fact-store.js";
import { rememberNote } from "../services/note-store.js";
import { SpaceId } from "../schema/ids.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import { runDb } from "../test-helpers/db.js";
import { renderSessionFactLine } from "../domain/fact-line.js";
import { READING_RULE } from "./reading-rule.js";
import { TOOL_DEFINITIONS } from "./tools.js";

/**
 * Task 13's e2e test (server.integration.test.ts) proves the six tools work
 * end to end over a real stdio subprocess — but that also makes their
 * `handle` bodies structurally invisible to V8 coverage (see vitest.config.ts).
 * These tests call `handle` directly, the same way fact-store/note-store's
 * own integration tests call their services directly, to get real coverage on
 * the decode → service-call → render path each tool actually runs.
 */

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

const sid = (s: string): SpaceId => Schema.decodeUnknownSync(SpaceId)(s);
const personal = unsafeMakeSpaceScope(sid("personal"), []);
// Reads personal, writes work: the asymmetric widening that lets a rendered
// personal id reach a work-scoped forget.
const work = unsafeMakeSpaceScope(sid("work"), [sid("personal")]);

const seedSpaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO space (id, label) VALUES ('personal','Personal'), ('work','Work')`;
});

// Seven notes holding "postgres", two more than the default search limit of 5.
const seedSevenMatchingNotes = Effect.gen(function* () {
  yield* seedSpaces;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO note (space_id, title, body, occurred_at, source)
    SELECT 'personal', 'Note ' || g, 'postgres is mentioned here', now(), 'test'
    FROM generate_series(1, 7) AS g
  `;
});

// Two tool-use ids of the shape Claude Code sends (`toolu_` plus 24 characters).
const TOOL_USE_A = "toolu_01AAAAAAAAAAAAAAAAAAAAAAAA";
const TOOL_USE_B = "toolu_01BBBBBBBBBBBBBBBBBBBBBBBB";

/** The longest MCP text result Claude Code shows whole (measured on 2.1.358; its docs agree). */
const CLAUDE_CODE_RESULT_LIMIT = 50_000;

const byName = (name: string) => {
  const tool = TOOL_DEFINITIONS.find((t) => t.name === name);
  if (tool === undefined) {
    throw new Error(`no such tool: ${name}`);
  }
  return tool;
};

describe("tool handlers", () => {
  it("remember_fact records a fact and returns a confirmation", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* byName("remember_fact").handle(
          personal,
          { statement: "lontar stores memory in Postgres" },
          "test-source",
        );
      }),
    );
    expect(text).toContain("Remembered fact");
  });

  it("remember_fact accepts an explicit valid_from instead of defaulting to now", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* byName("remember_fact").handle(
          personal,
          { statement: "backdated", valid_from: "2020-06-01T00:00:00Z" },
          "test-source",
        );
      }),
    );
    expect(text).toContain("Remembered fact");
  });

  it("remember_fact rejects invalid arguments instead of silently coercing them", async () => {
    const exit = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* Effect.exit(
          byName("remember_fact").handle(personal, { statement: "" }, "test-source"),
        );
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("remember_note records a note and returns a confirmation", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* byName("remember_note").handle(
          personal,
          { title: "Deploy", body: "Shipped Task 15." },
          "test-source",
        );
      }),
    );
    expect(text).toContain("Remembered note");
  });

  it("recall_facts renders recorded facts, with provenance, and logs a usage_event", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "prefers pnpm", source: "test" });
        const text = yield* byName("recall_facts").handle(personal, {}, "test-source");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`
          SELECT count(*) AS n FROM usage_event WHERE tool = 'recall_facts'
        `;
        return { text, reads: Number(rows[0]?.n ?? 0) };
      }),
    );
    expect(result.text).toContain("prefers pnpm");
    expect(result.text).toContain("source=");
    expect(result.reads).toBe(1);
  });

  it("CONTRACT: a capped recall_facts fits what Claude Code shows whole, warning on line 2", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        // Close to the real store's average line. The line break in each
        // statement must neither move the warning nor go uncounted.
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, recorded_at, source)
          SELECT 'personal', repeat('x', 150) || chr(10) || repeat('y', 150), 'subject-' || (g % 30),
                 now(), now() + (g || ' seconds')::interval, 'test'
          FROM generate_series(1, 190) AS g
        `;
        return yield* byName("recall_facts").handle(personal, {}, "test-source");
      }),
    );

    expect(text.length).toBeLessThanOrEqual(CLAUDE_CODE_RESULT_LIMIT);
    const lines = text.split("\n");
    expect(lines[0]).toBe(READING_RULE);
    expect(lines[1]).toMatch(
      /^⚠ dump-all has been outgrown: showing the \d+ most recently recorded/,
    );
    expect(lines[2]).toMatch(/^- x/);
  });

  it("returns 'No facts recorded for this space.' when there are none", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* byName("recall_facts").handle(personal, {}, "test-source");
      }),
    );
    expect(text).toBe("No facts recorded for this space.");
  });

  it("search_notes finds a matching note by full-text query", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* byName("remember_note").handle(
          personal,
          { title: "Deploy day", body: "Shipped the memory substrate to Postgres." },
          "test-source",
        );
        return yield* byName("search_notes").handle(personal, { query: "memory" }, "test-source");
      }),
    );
    expect(text).toContain("Deploy day");
  });

  it("search_notes ends with how many more notes matched", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSevenMatchingNotes;
        return yield* byName("search_notes").handle(personal, { query: "postgres" }, "test-source");
      }),
    );
    expect(text.match(/^## /gm)).toHaveLength(5);
    expect(text).toMatch(/\n\n---\n\n2 more notes matched; raise limit to see them$/);
  });

  it("CONTRACT: search_notes logs the notes it returned as usage, not every match", async () => {
    const counts = await runDb(
      Effect.gen(function* () {
        yield* seedSevenMatchingNotes;
        yield* byName("search_notes").handle(personal, { query: "postgres" }, "test-source");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ result_count: number }>`
          SELECT result_count FROM usage_event WHERE tool = 'search_notes'
        `;
        return rows.map((r) => r.result_count);
      }),
    );
    expect(counts).toEqual([5]);
  });

  it("returns 'No notes matched.' when nothing matches", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* byName("search_notes").handle(
          personal,
          { query: "nonexistent" },
          "test-source",
        );
      }),
    );
    expect(text).toBe("No notes matched.");
  });

  it("revise_fact retires a fact and reports no successor when none is given", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, { statement: "worked at Acme", source: "test" });
        return yield* byName("revise_fact").handle(
          personal,
          { id, reason: "ended" },
          "test-source",
        );
      }),
    );
    expect(text).toContain("Retired fact");
    expect(text).not.toContain("successor is");
  });

  it("revise_fact reports the successor id when a replacement is given", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, {
          statement: "job title was wrong",
          source: "test",
        });
        return yield* byName("revise_fact").handle(
          personal,
          { id, reason: "corrected", replacement: "job title was right" },
          "test-source",
        );
      }),
    );
    expect(text).toContain("Retired fact");
    expect(text).toContain("successor is");
  });

  it("CONTRACT: remember_fact stores the call's tool-use id as source_ref", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* byName("remember_fact").handle(personal, { statement: "a fact" }, "test-source", {
          sessionStart: false,
          toolUseId: TOOL_USE_A,
        });
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ source_ref: string | null }>`SELECT source_ref FROM fact`;
      }),
    );
    expect(rows).toEqual([{ source_ref: TOOL_USE_A }]);
  });

  it("CONTRACT: remember_note stores the call's tool-use id as source_ref", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* byName("remember_note").handle(personal, { title: "t", body: "b" }, "test-source", {
          sessionStart: false,
          toolUseId: TOOL_USE_A,
        });
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ source_ref: string | null }>`SELECT source_ref FROM note`;
      }),
    );
    expect(rows).toEqual([{ source_ref: TOOL_USE_A }]);
  });

  it("CONTRACT: a revise_fact successor stores the revising call's tool-use id", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* byName("remember_fact").handle(
          personal,
          { statement: "job title was wrong" },
          "test-source",
          { sessionStart: false, toolUseId: TOOL_USE_A },
        );
        const sql = yield* SqlClient.SqlClient;
        const [original] = yield* sql<{ id: string }>`SELECT id FROM fact`;
        yield* byName("revise_fact").handle(
          personal,
          { id: original?.id, reason: "corrected", replacement: "job title was right" },
          "test-source",
          { sessionStart: false, toolUseId: TOOL_USE_B },
        );
        return yield* sql<{ statement: string; source_ref: string | null }>`
          SELECT statement, source_ref FROM fact ORDER BY recorded_at, statement
        `;
      }),
    );
    expect(rows).toEqual([
      { statement: "job title was wrong", source_ref: TOOL_USE_A },
      { statement: "job title was right", source_ref: TOOL_USE_B },
    ]);
  });

  it("a write with no tool-use id stores NULL", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* byName("remember_fact").handle(personal, { statement: "a fact" }, "test-source");
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ source_ref: string | null }>`SELECT source_ref FROM fact`;
      }),
    );
    expect(rows).toEqual([{ source_ref: null }]);
  });

  it("forget deletes a fact by id", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, { statement: "temporary", source: "test" });
        const text = yield* byName("forget").handle(personal, { kind: "fact", id }, "test-source");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM fact`;
        return { text, remaining: Number(rows[0]?.n ?? 0) };
      }),
    );
    expect(result.text).toContain("Forgot fact");
    expect(result.remaining).toBe(0);
  });

  /**
   * Deviation D8 says a bad argument is a TOOL error, never a thrown protocol
   * error. `Effect.exit` catches a defect too, so `Exit.isFailure` alone cannot
   * tell the two apart — every row below therefore also asserts the cause is a
   * Fail and NOT a Die. A Die is precisely what a `DateTime.unsafeMake` /
   * `decodeUnknownSync` throw inside `Effect.gen` produces, and what
   * `mcp/server.ts`'s `Effect.catchAll` cannot intercept.
   */
  const badInputs: readonly {
    readonly tool: string;
    readonly args: unknown;
    readonly why: string;
  }[] = [
    { tool: "remember_fact", args: { statement: "" }, why: "empty statement" },
    {
      tool: "remember_fact",
      args: { statement: "ok", valid_from: "2026-13-45T99:99:99Z" },
      why: "calendrically impossible valid_from",
    },
    { tool: "remember_note", args: { title: "t" }, why: "missing body" },
    {
      tool: "remember_note",
      args: { title: "t", body: "b", occurred_at: "2026-01-32T00:00:00Z" },
      why: "calendrically impossible occurred_at",
    },
    { tool: "recall_facts", args: { as_of: "yesterday" }, why: "unparseable as_of" },
    {
      tool: "recall_facts",
      args: { as_believed: "2026-13-45T99:99:99Z" },
      why: "calendrically impossible as_believed",
    },
    { tool: "search_notes", args: { query: "x", limit: 0 }, why: "limit below the allowed range" },
    {
      tool: "revise_fact",
      args: { id: "----------------------------------aa", reason: "ended" },
      why: "36 characters of hyphen-and-hex that is not a UUID",
    },
    {
      tool: "revise_fact",
      args: { id: "8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b", reason: "sideways" },
      why: "reason outside the closed discriminator",
    },
    {
      tool: "forget",
      args: { kind: "note", id: "----------------------------------aa" },
      why: "36 characters of hyphen-and-hex that is not a UUID",
    },
    {
      tool: "forget",
      args: { kind: "ledger", id: "8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b" },
      why: "kind outside the closed discriminator",
    },
  ];

  it.each(badInputs)(
    "$tool rejects $why as a tool error, never a defect",
    async ({ tool, args }) => {
      const exit = await runDb(
        Effect.gen(function* () {
          yield* seedSpaces;
          return yield* Effect.exit(byName(tool).handle(personal, args, "test-source"));
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.isDie(exit.cause), Cause.pretty(exit.cause)).toBe(false);
        expect(Cause.isFailure(exit.cause)).toBe(true);
      }
    },
  );

  it("forget deletes a note by id", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberNote(personal, {
          title: "Scratch",
          body: "Not needed.",
          source: "test",
        });
        const text = yield* byName("forget").handle(personal, { kind: "note", id }, "test-source");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM note`;
        return { text, remaining: Number(rows[0]?.n ?? 0) };
      }),
    );
    expect(result.text).toContain("Forgot note");
    expect(result.remaining).toBe(0);
  });
  it("CONTRACT: forget does not claim success for an id it cannot write to", async () => {
    // Read widening means recall_facts renders ids from spaces this scope may
    // READ but not WRITE. forget's DELETE is correctly scoped to the write space,
    // so it removes nothing -- but the handler reported "Forgot fact <id>."
    // regardless. On the right-to-be-forgotten path a false confirmation is the
    // worst possible outcome: the user is told their data is gone and it is not.
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const id = yield* rememberFact(personal, { statement: "private", source: "t" });
        return yield* byName("forget").handle(work, { kind: "fact", id }, "test-source");
      }),
    );
    expect(text).not.toContain("Forgot fact");
    expect(text.toLowerCase()).toContain("nothing was deleted");
  });
});

describe("recall_facts at session start", () => {
  const sessionStart = { sessionStart: true };
  const recallFor = (project: string, args: unknown = {}) =>
    byName("recall_facts").handle(personal, args, "test-source", { sessionStart: true, project });
  const seed = (subject: string | undefined, statement: string) =>
    rememberFact(personal, { statement, subject, source: "test-source" });
  // A fact with an explicit recorded_at, for an assertion that relies on which
  // fact is newer: two consecutive inserts can share a millisecond of now().
  const seedAt = (subject: string, statement: string, recordedAt: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO fact (space_id, statement, subject, valid_from, recorded_at, source)
        VALUES ('personal', ${statement}, ${subject}, ${recordedAt}, ${recordedAt}, 'test-source')
      `;
    });
  const usageRows = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM usage_event`;
    return Number(rows[0]?.n ?? 0);
  });

  it("CONTRACT: session-start recall renders at most 8,000 characters, ending with the N-more line when cut", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* Effect.forEach(
          Array.from({ length: 120 }, (_, i) => i),
          (i) =>
            rememberFact(personal, {
              statement: `fact ${String(i)} `.padEnd(150, "x"),
              source: "test-source",
            }),
        );
        return yield* byName("recall_facts").handle(personal, {}, "test-source", sessionStart);
      }),
    );
    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text).toMatch(/\n\d+ more facts in lontar; call recall_facts to see them$/);
  });

  it("CONTRACT: session-start recall writes no usage_event; an ordinary recall_facts call still writes one", async () => {
    const counts = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "a fact", source: "test-source" });
        yield* byName("recall_facts").handle(personal, {}, "test-source", sessionStart);
        const afterSessionStart = yield* usageRows;
        yield* byName("recall_facts").handle(personal, {}, "test-source");
        return { afterSessionStart, afterOrdinary: yield* usageRows };
      }),
    );
    expect(counts).toEqual({ afterSessionStart: 0, afterOrdinary: 1 });
  });

  it("CONTRACT: with a project, session start injects that project's facts, then [me] facts, then one count line per other subject", async () => {
    const { text, lines } = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seedAt("acme", "A1 acme fact", "2026-10-01T10:00:00Z");
        yield* seedAt("me", "M1 personal fact", "2026-10-01T10:00:05Z");
        yield* seed("beta", "B1 beta fact");
        yield* seed("beta", "B2 beta fact");
        yield* seed(undefined, "U1 untagged fact");
        const all = yield* recallFacts(personal, {});
        const lineFor = (statement: string) => {
          const row = all.facts.find((f) => f.statement === statement);
          if (row === undefined) {
            throw new Error(`not seeded: ${statement}`);
          }
          return renderSessionFactLine(row);
        };
        return {
          text: yield* recallFor("acme"),
          lines: [lineFor("A1 acme fact"), lineFor("M1 personal fact")],
        };
      }),
    );
    expect(text).toBe(
      [
        READING_RULE,
        ...lines,
        "beta: 2 facts; call recall_facts to see them",
        "(untagged): 1 fact; call recall_facts to see them",
      ].join("\n"),
    );
  });

  /** The statement `seedMany` gives the `g`th fact of `subject`. */
  const nthStatement = (subject: string, g: number) =>
    `${subject} fact ${String(g)} `.padEnd(150, "x");
  // `n` facts of one subject, recorded one second apart after `from`.
  const seedMany = (subject: string, n: number, from: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO fact (space_id, statement, subject, valid_from, recorded_at, source)
        SELECT 'personal', rpad(${subject}::text || ' fact ' || g || ' ', 150, 'x'), ${subject},
          ${from}::timestamptz, ${from}::timestamptz + make_interval(secs => g), 'test-source'
        FROM generate_series(1, ${n}::int) AS g
      `;
    });
  const factLinesOf = (text: string) => text.split("\n").filter((line) => line.startsWith("- "));
  /** The session start for `acme` when it and `me` each hold more than the budget. */
  const bothOverBudget = Effect.gen(function* () {
    yield* seedSpaces;
    yield* seedMany("me", 100, "2026-10-01T10:00:00Z");
    yield* seedMany("acme", 100, "2026-10-02T10:00:00Z");

    return yield* recallFor("acme");
  });

  it("CONTRACT: newer me facts cannot crowd out the project's facts", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seedMany("acme", 5, "2026-10-01T10:00:00Z");
        yield* seedMany("me", 150, "2026-10-02T10:00:00Z");

        return yield* recallFor("acme");
      }),
    );
    const lines = factLinesOf(text);
    // Among fact lines only: the reading rule above them says "[me]" too.
    const firstMe = lines.findIndex((line) => line.includes(" [me] "));
    for (let g = 1; g <= 5; g++) {
      const at = lines.findIndex((line) => line.startsWith(`- ${nthStatement("acme", g)}`));
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(firstMe);
    }
    expect(lines.filter((line) => line.includes(" [me] ")).length).toBeGreaterThan(20);
    expect(text.length).toBeLessThanOrEqual(8_000);
  });

  it("CONTRACT: me keeps a share when the project's facts could fill the budget", async () => {
    const lines = factLinesOf(await runDb(bothOverBudget));
    const chars = (of: readonly string[]) => of.join("").length;
    const share = chars(lines.filter((line) => line.includes(" [me] "))) / chars(lines);
    expect(share).toBeGreaterThan(0.2);
    expect(share).toBeLessThan(0.3);
  });

  it("CONTRACT: each hidden subject is named with its exact count", async () => {
    const text = await runDb(bothOverBudget);
    for (const subject of ["acme", "me"]) {
      const shown = factLinesOf(text).filter((line) =>
        line.startsWith(`- ${subject} fact `),
      ).length;
      expect(text).toContain(
        `${subject}: ${String(100 - shown)} more facts; call recall_facts with subject "${subject}" to see them`,
      );
    }
    expect(text).not.toContain("more facts in lontar");
  });

  it("CONTRACT: other projects' newer facts cannot push this project's facts out", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seedAt("acme", "A1 acme fact", "2026-10-01T10:00:00Z");
        // 200 beta facts, each recorded after the acme fact above, so an
        // unfiltered recall (newest 200 first) would drop it.
        yield* seedMany("beta", 200, "2026-10-02T10:00:00Z");
        return yield* recallFor("acme");
      }),
    );
    expect(text).toContain("A1 acme fact");
    expect(text).toContain("beta: 200 facts; call recall_facts to see them");
  });

  it("a project named me reads [me] facts once", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seed("me", "M1 personal fact");
        yield* seed("acme", "A1 acme fact");
        return yield* recallFor("me");
      }),
    );
    expect(text.split("M1 personal fact")).toHaveLength(2);
    expect(text).toContain("acme: 1 fact; call recall_facts to see them");
    expect(text).not.toContain("A1 acme fact");
  });

  it("CONTRACT: a project-filtered session start writes no usage_event", async () => {
    const count = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seed("acme", "A1 acme fact");
        yield* recallFor("acme");
        return yield* usageRows;
      }),
    );
    expect(count).toBe(0);
  });

  it("CONTRACT: recall_facts without the session-start flag returns every fact, project or not", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seed("acme", "A1 acme fact");
        yield* seed("beta", "B1 beta fact");
        return yield* byName("recall_facts").handle(personal, {}, "test-source", {
          sessionStart: false,
          project: "acme",
        });
      }),
    );
    expect(text).toContain("A1 acme fact");
    expect(text).toContain("B1 beta fact");
  });

  it("a session-start call with recall arguments ignores the project", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* seed("acme", "A1 acme fact");
        yield* seed("beta", "B1 beta fact");
        return yield* recallFor("acme", { subject: "beta" });
      }),
    );
    expect(text).toContain("B1 beta fact");
    expect(text).not.toContain("A1 acme fact");
    expect(text).not.toContain("call recall_facts to see them");
  });

  it("is empty text for an empty space, so the hook injects nothing", async () => {
    const text = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* byName("recall_facts").handle(personal, {}, "test-source", sessionStart);
      }),
    );
    expect(text).toBe("");
  });
});
