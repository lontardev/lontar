import { SqlClient } from "@effect/sql";
import { DateTime, Effect } from "effect";
import type { FactTimes } from "../domain/temporal.js";
import {
  beliefAt,
  currentBelief,
  matchesFilter,
  worldAndBeliefAt,
  worldAt,
} from "../domain/temporal.js";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { SpaceId } from "../schema/ids.js";
import { unsafeMakeSpaceScope } from "../schema/space-scope.js";
import {
  FACT_CAP,
  FACT_LINES_CAP,
  countCurrentFactsBySubject,
  recallFacts,
  rememberFact,
  reviseFact,
} from "./fact-store.js";
import { runDb } from "../test-helpers/db.js";
import { renderFactLine } from "../domain/fact-line.js";
import { Schema } from "effect";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

const sid = (s: string): SpaceId => Schema.decodeUnknownSync(SpaceId)(s);
const personal = unsafeMakeSpaceScope(sid("personal"), []);
const work = unsafeMakeSpaceScope(sid("work"), [sid("personal")]);

const seedSpaces = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO space (id, label) VALUES ('personal','Personal'), ('work','Work')`;
});

describe("rememberFact", () => {
  it("CONTRACT: substitutes now() for an omitted valid_from, and accepts a past date", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "omitted", source: "test" });
        yield* rememberFact(personal, {
          statement: "backdated",
          validFrom: DateTime.unsafeMake("2020-06-01T00:00:00Z"),
          source: "test",
        });
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ statement: string; valid_from: Date; recorded_at: Date }>`
          SELECT statement, valid_from, recorded_at FROM fact ORDER BY statement
        `;
      }),
    );

    const backdated = result[0];
    const omitted = result[1];

    // The omitted case: valid_from is set by the APPLICATION to ~now, not by a
    // column DEFAULT. It must be close to recorded_at.
    expect(
      Math.abs((omitted?.valid_from.getTime() ?? 0) - (omitted?.recorded_at.getTime() ?? 0)),
    ).toBeLessThan(5_000);

    // The backdated case is what separates bi-temporal from uni-temporal: the
    // world time is 2020 while the transaction time is today.
    expect(backdated?.valid_from.getUTCFullYear()).toBe(2020);
    expect(backdated?.recorded_at.getUTCFullYear()).toBeGreaterThan(2020);
  });

  it("rejects a statement longer than 500 characters", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* rememberFact(personal, { statement: "x".repeat(501), source: "test" }).pipe(
          Effect.as("accepted"),
          Effect.catchAll(() => Effect.succeed("rejected")),
        );
      }),
    );
    expect(outcome).toBe("rejected");
  });

  it("writes into the scope's WRITE space, never a read-widened one", async () => {
    const spaces = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(work, { statement: "a work fact", source: "test" });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ space_id: string }>`SELECT space_id FROM fact`;
        return rows.map((r) => r.space_id);
      }),
    );
    expect(spaces).toEqual(["work"]);
  });
});

describe("recallFacts", () => {
  it("CONTRACT: a personal-scoped query never returns work rows", async () => {
    const statements = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        // The fixture MUST contain work rows a broken filter would return.
        // On an empty work space this test passes while guarding nothing.
        yield* rememberFact(work, { statement: "client ACME renewal is in March", source: "t" });
        yield* rememberFact(work, { statement: "globex uses Camunda", source: "t" });
        yield* rememberFact(personal, { statement: "prefers pnpm", source: "t" });

        const sql = yield* SqlClient.SqlClient;
        const total = yield* sql<{ n: string }>`SELECT count(*) AS n FROM fact`;
        // Guard the guard: prove the work rows are actually on disk.
        expect(Number(total[0]?.n ?? 0)).toBe(3);

        const result = yield* recallFacts(personal, {});
        return result.facts.map((f) => f.statement);
      }),
    );
    expect(statements).toEqual(["prefers pnpm"]);
  });

  it("lets a work scope read personal, because reads_from is asymmetric", async () => {
    const statements = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "prefers pnpm", source: "t" });
        yield* rememberFact(work, { statement: "globex uses Camunda", source: "t" });
        const result = yield* recallFacts(work, {});
        return result.facts.map((f) => f.statement).sort();
      }),
    );
    expect(statements).toEqual(["globex uses Camunda", "prefers pnpm"]);
  });

  it("filters by subject when one is given", async () => {
    const statements = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "uses pnpm", subject: "tooling", source: "t" });
        yield* rememberFact(personal, {
          statement: "lives in Jakarta",
          subject: "home",
          source: "t",
        });
        const result = yield* recallFacts(personal, { subject: "tooling" });
        return result.facts.map((f) => f.statement);
      }),
    );
    expect(statements).toEqual(["uses pnpm"]);
  });

  it("rejects a negative limit rather than reaching Postgres as a negative LIMIT", async () => {
    // lontar recall --limit -5 is directly reachable by a human at a terminal --
    // unlike the MCP path, which never sets `limit` at all. Without this guard,
    // a negative cap reaches `LIMIT ${cap + 1}` and Postgres itself rejects it
    // with a raw SqlError instead of a clean, named failure.
    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        return yield* recallFacts(personal, { limit: -1 }).pipe(
          Effect.as("accepted"),
          Effect.catchTag("InvalidRecallLimit", (e) => Effect.succeed(e.message)),
        );
      }),
    );
    expect(outcome).toBe("limit must be 0 or greater, got -1");
  });

  it("returns provenance on every row", async () => {
    const row = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, {
          statement: "recorded from a session",
          source: "claude-code",
          sourceRef: "session_01RQ",
        });
        const result = yield* recallFacts(personal, {});
        return result.facts[0];
      }),
    );
    expect(row?.source).toBe("claude-code");
    expect(row?.sourceRef).toBe("session_01RQ");
    expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("trips the count cap and returns the most recently recorded facts", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        // Insert CAP + 10 rows with strictly increasing recorded_at so
        // "most recently recorded" is unambiguous.
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, recorded_at, source)
          SELECT 'personal', 'fact ' || g, now(), now() + (g || ' seconds')::interval, 'test'
          FROM generate_series(1, ${FACT_CAP + 10}) AS g
        `;
        return yield* recallFacts(personal, {});
      }),
    );

    expect(result.facts).toHaveLength(FACT_CAP);
    expect(result.capTripped).toBe(true);
    expect(result.warning).toContain("outgrown");
    // The newest row must be present and the oldest absent.
    const statements = result.facts.map((f) => f.statement);
    expect(statements).toContain(`fact ${FACT_CAP + 10}`);
    expect(statements).not.toContain("fact 1");
  });

  it("CONTRACT: the character cap counts each fact's whole rendered line", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        // A 360-character statement renders as a 449-character line, 450 with its
        // newline, so the newest 100 facts fill the 45,000-character cap exactly.
        // The older facts are short, so a cap that forgot the newlines, or counted
        // statements alone, would let more of them in.
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, recorded_at, source)
          SELECT 'personal', CASE WHEN g > 50 THEN repeat('x', 360) ELSE 'x' END,
                 now(), now() + (g || ' seconds')::interval, 'test'
          FROM generate_series(1, 150) AS g
        `;
        return yield* recallFacts(personal, {});
      }),
    );

    const rendered = result.facts.reduce((sum, f) => sum + renderFactLine(f).length + 1, 0);
    expect(rendered).toBe(FACT_LINES_CAP);
    expect(result.facts).toHaveLength(100);
    expect(result.capTripped).toBe(true);
  });

  it("does not trip either cap on a small store", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "only one", source: "t" });
        return yield* recallFacts(personal, {});
      }),
    );
    expect(result.capTripped).toBe(false);
    expect(result.warning).toBeNull();
  });

  it("CONTRACT: a capped unfiltered recall names every subject with its count", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        // The oldest rows carry 'alpha' and no subject, so the cap hides all of
        // them: the warning is the only place a reader learns they exist.
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, recorded_at, source)
          SELECT 'personal', 'fact ' || g,
                 CASE WHEN g <= 3 THEN 'alpha' WHEN g = 4 THEN NULL ELSE 'beta' END,
                 now(), now() + (g || ' seconds')::interval, 'test'
          FROM generate_series(1, ${FACT_CAP + 10}) AS g
        `;
        return yield* recallFacts(personal, {});
      }),
    );

    expect(result.facts.map((f) => f.subject)).not.toContain("alpha");
    expect(result.warning).toBe(
      `dump-all has been outgrown: showing the ${FACT_CAP} most recently recorded of ${FACT_CAP + 10} facts. Facts by subject: alpha 3, beta ${FACT_CAP + 6}, (untagged) 1. Call recall_facts with a subject to see that subject's facts. Consider a ranked retriever.`,
    );
  });

  it("a capped subject recall gives that subject's total and no subject list", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, recorded_at, source)
          SELECT 'personal', 'fact ' || g, CASE WHEN g <= 3 THEN 'alpha' ELSE 'beta' END,
                 now(), now() + (g || ' seconds')::interval, 'test'
          FROM generate_series(1, ${FACT_CAP + 10}) AS g
        `;
        return yield* recallFacts(personal, { subject: "beta" });
      }),
    );

    expect(result.warning).toBe(
      `dump-all has been outgrown: showing the ${FACT_CAP} most recently recorded of ${FACT_CAP + 7} facts. Consider a ranked retriever.`,
    );
  });

  it("CONTRACT: the subject counts follow the call's time filter, not current belief", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, recorded_at, source)
          SELECT 'personal', 'fact ' || g, 'beta', now(), now() + (g || ' seconds')::interval, 'test'
          FROM generate_series(1, ${FACT_CAP + 10}) AS g
        `;
        // Current (a future-dated fact is current) but not true at as_of.
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, source)
          VALUES ('personal', 'not yet', 'gamma', '2100-01-01T00:00:00Z', 'test')
        `;
        const asOf = DateTime.addDuration(yield* DateTime.now, "1 day");
        return yield* recallFacts(personal, { asOf });
      }),
    );

    expect(result.warning).toContain(`Facts by subject: beta ${FACT_CAP + 10}.`);
    expect(result.warning).not.toContain("gamma");
  });

  it("CONTRACT: point-in-time belief query includes since-corrected facts", async () => {
    const seen = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, recorded_at, invalidated_at, source)
          VALUES ('personal', 'job title was wrong', '2026-01-01', '2026-01-01', '2026-06-01', 'test')
        `;

        const current = yield* recallFacts(personal, {});
        const believedInMarch = yield* recallFacts(personal, {
          asBelieved: DateTime.unsafeMake("2026-03-01T00:00:00Z"),
        });
        const believedInJuly = yield* recallFacts(personal, {
          asBelieved: DateTime.unsafeMake("2026-07-01T00:00:00Z"),
        });

        return {
          current: current.facts.length,
          march: believedInMarch.facts.length,
          july: believedInJuly.facts.length,
        };
      }),
    );

    // Current belief drops it; March belief keeps it; July belief drops it again.
    // This is the query that catches memory being wrong rather than the world moving.
    expect(seen).toEqual({ current: 0, march: 1, july: 0 });
  });

  it("filters world time with as_of, independently of belief", async () => {
    const seen = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, valid_to, recorded_at, source)
          VALUES ('personal', 'worked at Acme', '2026-01-01', '2026-03-01', '2026-01-01', 'test')
        `;
        const inFebruary = yield* recallFacts(personal, {
          asOf: DateTime.unsafeMake("2026-02-01T00:00:00Z"),
        });
        const inApril = yield* recallFacts(personal, {
          asOf: DateTime.unsafeMake("2026-04-01T00:00:00Z"),
        });
        return { february: inFebruary.facts.length, april: inApril.facts.length };
      }),
    );
    expect(seen).toEqual({ february: 1, april: 0 });
  });

  it("CONTRACT: as_of and as_believed together apply BOTH axes (spec section 6)", async () => {
    // Three rows chosen so world-only, belief-only and the conjunction each
    // return a DIFFERENT set — otherwise the assertion could not tell them
    // apart. Query point: as_of = 2026-02-01, as_believed = 2026-03-01.
    //   acme  — believed in March, world window covers February  -> conjunction only
    //   beta  — believed in March, world window ended in 2025    -> belief only
    //   delta — recorded in August, world window covers February -> world only
    const seen = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, valid_to, recorded_at, invalidated_at, source)
          VALUES
            ('personal', 'acme',  '2026-01-01', NULL,         '2026-01-01', '2026-06-01', 'test'),
            ('personal', 'beta',  '2025-01-01', '2025-06-01', '2026-01-01', NULL,         'test'),
            ('personal', 'delta', '2026-01-01', NULL,         '2026-08-01', NULL,         'test')
        `;

        const asOf = DateTime.unsafeMake("2026-02-01T00:00:00Z");
        const asBelieved = DateTime.unsafeMake("2026-03-01T00:00:00Z");
        const statements = (r: { readonly facts: readonly { readonly statement: string }[] }) =>
          r.facts.map((f) => f.statement).sort();

        return {
          worldOnly: statements(yield* recallFacts(personal, { asOf })),
          beliefOnly: statements(yield* recallFacts(personal, { asBelieved })),
          both: statements(yield* recallFacts(personal, { asOf, asBelieved })),
        };
      }),
    );

    expect(seen.worldOnly).toEqual(["delta"]);
    expect(seen.beliefOnly).toEqual(["acme", "beta"]);
    // Not the belief answer and not the world answer — the conjunction. Before
    // the fix `filterFor` returned beliefAt and silently discarded as_of, so
    // this read ["acme", "beta"].
    expect(seen.both).toEqual(["acme"]);
  });
  it("CONTRACT: the SQL predicates agree with domain/temporal.ts on every boundary", async () => {
    // temporal.ts calls itself "the reference implementation" and says the SQL
    // "must agree with this function" -- but recallFacts hand-writes its own SQL
    // in `temporalFor` and never calls matchesFilter, so nothing enforced the
    // claim. The boundary cases in temporal.test.ts guard a function no
    // production path runs, and every query point in the other integration
    // fixtures here sits strictly BETWEEN row timestamps -- so all eight
    // comparison operators in temporalFor could be flipped (<= to <, > to >=)
    // with the entire suite staying green.
    //
    // This drives BOTH implementations over the SAME rows with query points that
    // land exactly ON valid_from, valid_to, recorded_at and invalidated_at, and
    // asserts they agree. matchesFilter becomes load-bearing; the operators
    // become pinned.
    const A = "2026-01-01T00:00:00Z";
    const B = "2026-03-01T00:00:00Z";

    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, valid_from, valid_to, recorded_at, invalidated_at, source)
          VALUES
            ('personal', 'vf-at-B', ${B}::timestamptz, NULL,            ${A}::timestamptz, NULL,             'test'),
            ('personal', 'vt-at-B', ${A}::timestamptz, ${B}::timestamptz, ${A}::timestamptz, NULL,           'test'),
            ('personal', 'ra-at-B', ${A}::timestamptz, NULL,            ${B}::timestamptz, NULL,             'test'),
            ('personal', 'ia-at-B', ${A}::timestamptz, NULL,            ${A}::timestamptz, ${B}::timestamptz, 'test'),
            ('personal', 'open',    ${A}::timestamptz, NULL,            ${A}::timestamptz, NULL,             'test')
        `;

        // The oracle's input: every row, independent of any filter.
        const all = yield* sql<{
          statement: string;
          valid_from: Date;
          valid_to: Date | null;
          recorded_at: Date;
          invalidated_at: Date | null;
        }>`
          SELECT statement, valid_from, valid_to, recorded_at, invalidated_at
          FROM fact WHERE space_id = 'personal'
        `;

        const times = (r: (typeof all)[number]): FactTimes => ({
          validFrom: DateTime.unsafeFromDate(r.valid_from),
          validTo: r.valid_to === null ? null : DateTime.unsafeFromDate(r.valid_to),
          recordedAt: DateTime.unsafeFromDate(r.recorded_at),
          invalidatedAt:
            r.invalidated_at === null ? null : DateTime.unsafeFromDate(r.invalidated_at),
        });

        const at = DateTime.unsafeMake(B);
        const cases = [
          { name: "current", filter: currentBelief(), options: {} },
          { name: "world", filter: worldAt(at), options: { asOf: at } },
          { name: "belief", filter: beliefAt(at), options: { asBelieved: at } },
          {
            name: "worldAndBelief",
            filter: worldAndBeliefAt(at, at),
            options: { asOf: at, asBelieved: at },
          },
        ] as const;

        const compared = [];
        for (const c of cases) {
          const viaSql = yield* recallFacts(personal, c.options);
          compared.push({
            name: c.name,
            sql: viaSql.facts.map((f) => f.statement).sort(),
            predicate: all
              .filter((r) => matchesFilter(c.filter, times(r)))
              .map((r) => r.statement)
              .sort(),
          });
        }
        return { total: all.length, compared };
      }),
    );

    expect(outcome.total).toBe(5);
    for (const c of outcome.compared) {
      expect({ name: c.name, rows: c.sql }).toEqual({ name: c.name, rows: c.predicate });
    }

    // Guard the guard: if the oracle selected everything (or nothing) for every
    // filter, the agreement above would be vacuous. These are the counts the
    // boundary semantics REQUIRE -- valid_to and invalidated_at exclusive,
    // valid_from and recorded_at inclusive.
    expect(outcome.compared.map((c) => `${c.name}=${String(c.predicate.length)}`)).toEqual([
      "current=3",
      "world=3",
      "belief=4",
      "worldAndBelief=3",
    ]);
  });
});

describe("countCurrentFactsBySubject", () => {
  it("counts current facts per subject, untagged as null, and skips ended and corrected facts", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, { statement: "acme one", subject: "acme", source: "test" });
        yield* rememberFact(personal, { statement: "acme two", subject: "acme", source: "test" });
        yield* rememberFact(personal, { statement: "about me", subject: "me", source: "test" });
        yield* rememberFact(personal, { statement: "untagged", source: "test" });
        // Retired with no replacement, so reviseFact inserts no successor and
        // neither fact is current afterwards.
        const toEnd = yield* rememberFact(personal, {
          statement: "acme ended",
          subject: "acme",
          source: "test",
        });
        const toCorrect = yield* rememberFact(personal, {
          statement: "acme corrected",
          subject: "acme",
          source: "test",
        });
        yield* reviseFact(personal, { id: toEnd, reason: "ended", source: "test" });
        yield* reviseFact(personal, { id: toCorrect, reason: "corrected", source: "test" });
        return yield* countCurrentFactsBySubject(personal);
      }),
    );

    expect(rows).toEqual([
      { subject: "acme", count: 2 },
      { subject: "me", count: 1 },
      { subject: null, count: 1 },
    ]);
  });

  it("CONTRACT: a personal-scoped count never counts work rows", async () => {
    const seen = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        yield* rememberFact(personal, {
          statement: "personal acme",
          subject: "acme",
          source: "test",
        });
        yield* rememberFact(work, {
          statement: "work initech",
          subject: "initech",
          source: "test",
        });
        return {
          fromPersonal: yield* countCurrentFactsBySubject(personal),
          // work reads from personal, so it sees both.
          fromWork: yield* countCurrentFactsBySubject(work),
        };
      }),
    );

    expect(seen.fromPersonal).toEqual([{ subject: "acme", count: 1 }]);
    expect(seen.fromWork).toEqual([
      { subject: "acme", count: 1 },
      { subject: "initech", count: 1 },
    ]);
  });

  it("CONTRACT: the count agrees with recallFacts on every temporal boundary", async () => {
    // The same five boundary rows as the predicate CONTRACT above, each given a
    // subject. "Current" admits 'vf-at-B', 'ra-at-B' and 'open' and rejects
    // 'vt-at-B' (valid_to set) and 'ia-at-B' (invalidated); the count must equal
    // what recallFacts returns per subject.
    const A = "2026-01-01T00:00:00Z";
    const B = "2026-03-01T00:00:00Z";

    const outcome = await runDb(
      Effect.gen(function* () {
        yield* seedSpaces;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO fact (space_id, statement, subject, valid_from, valid_to, recorded_at, invalidated_at, source)
          VALUES
            ('personal', 'vf-at-B', 's1', ${B}::timestamptz, NULL,            ${A}::timestamptz, NULL,             'test'),
            ('personal', 'vt-at-B', 's1', ${A}::timestamptz, ${B}::timestamptz, ${A}::timestamptz, NULL,           'test'),
            ('personal', 'ra-at-B', 's2', ${A}::timestamptz, NULL,            ${B}::timestamptz, NULL,             'test'),
            ('personal', 'ia-at-B', 's2', ${A}::timestamptz, NULL,            ${A}::timestamptz, ${B}::timestamptz, 'test'),
            ('personal', 'open',    's1', ${A}::timestamptz, NULL,            ${A}::timestamptz, NULL,             'test')
        `;

        const counts = yield* countCurrentFactsBySubject(personal);
        const compared = [];
        for (const subject of ["s1", "s2"]) {
          const recalled = yield* recallFacts(personal, { subject });
          compared.push({
            subject,
            counted: counts.find((c) => c.subject === subject)?.count ?? 0,
            recalled: recalled.facts.length,
          });
        }
        return compared;
      }),
    );

    for (const c of outcome) {
      expect({ subject: c.subject, count: c.counted }).toEqual({
        subject: c.subject,
        count: c.recalled,
      });
    }
    // Guard the guard: the agreement is vacuous if both sides are zero.
    expect(outcome.map((c) => `${c.subject}=${String(c.recalled)}`)).toEqual(["s1=2", "s2=1"]);
  });
});
