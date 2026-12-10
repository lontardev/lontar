import { NodeContext } from "@effect/platform-node";
import { SqlClient } from "@effect/sql";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { recallRendered, renderRecallJson } from "./recall.js";
import { FactId, SpaceId } from "../schema/ids.js";
import { runDb } from "../test-helpers/db.js";

const root = mkdtempSync(join(tmpdir(), "lontar-recall-"));
const personalDir = join(root, "personal-repo");
const workDir = join(root, "work-repo");
mkdirSync(personalDir);
mkdirSync(workDir);
const configPath = join(root, "config.toml");
writeFileSync(
  configPath,
  `default_space = "alpha"

[[space]]
id    = "alpha"
paths = ["${personalDir}"]

[[space]]
id    = "beta"
paths = ["${workDir}"]
`,
);

const original = process.cwd();
beforeAll(async () => {
  process.env["LONTAR_CONFIG_PATH"] = configPath;
  await Effect.runPromise(runMigrations);
}, 60_000);
afterEach(() => {
  process.chdir(original);
});

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO space (id, label) VALUES ('alpha', 'Alpha'), ('beta', 'Beta')`;
  yield* sql`
    INSERT INTO fact (space_id, statement, subject, valid_from, source)
    VALUES ('alpha', 'alpha one', 'proj-a', now(), 'test'),
           ('alpha', 'alpha two', 'proj-b', now(), 'test'),
           ('beta',  'beta one',  'proj-c', now(), 'test')
  `;
});

// JSON.parse returns `any`, which strictTypeChecked rejects on every member
// access. Decoding through a Schema gives real types and names the offending
// field when the shape drifts, instead of surfacing as undefined two lines later.
const Output = Schema.Struct({
  space: Schema.String,
  capTripped: Schema.Boolean,
  facts: Schema.Array(Schema.Struct({ statement: Schema.String })),
});
const decode = (json: string): Schema.Schema.Type<typeof Output> =>
  Schema.decodeUnknownSync(Output)(JSON.parse(json));

const run = (cwd: string, options: Parameters<typeof recallRendered>[0]) =>
  runDb(
    Effect.gen(function* () {
      yield* seed;
      yield* Effect.sync(() => {
        process.chdir(cwd);
      });
      return yield* recallRendered(options);
    }).pipe(Effect.provide(NodeContext.layer), Effect.orDie),
  );

describe("recallRendered", () => {
  it("resolves the space from cwd, exactly as the MCP path does", async () => {
    const alpha = await run(personalDir, { format: "json" });
    const beta = await run(workDir, { format: "json" });
    expect(decode(alpha).space).toBe("alpha");
    expect(decode(beta).space).toBe("beta");
  });

  it("writes NO usage_event row", async () => {
    const events = await runDb(
      Effect.gen(function* () {
        yield* seed;
        yield* Effect.sync(() => {
          process.chdir(personalDir);
        });
        yield* recallRendered({ format: "text" });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`SELECT count(*) AS n FROM usage_event`;
        return Number(rows[0]?.n ?? -1);
      }).pipe(Effect.provide(NodeContext.layer), Effect.orDie),
    );
    expect(events).toBe(0);
  });

  it("renders NOTHING for an empty result, not renderFacts' sentinel", async () => {
    const out = await run(personalDir, { format: "text", subject: "no-such-subject" });
    expect(out).toBe("");
  });

  it("applies --subject before the cap", async () => {
    const out = await run(personalDir, { format: "text", subject: "proj-a" });
    expect(out).toContain("alpha one");
    expect(out).not.toContain("alpha two");
  });

  it("renders a retired fact's temporal bounds as ISO strings, not nulls", () => {
    // Tested directly, not through the CLI: recallRendered has no as_of/as_believed
    // option, so its filter is always currentBelief() — which selects on
    // `invalidated_at IS NULL AND valid_to IS NULL`. A retired fact can therefore
    // never reach the renderer by that route, and an integration test asserting
    // this would pass on an empty result while exercising nothing. The branches
    // are live the moment `lontar recall --as-of` exists; pin the shape now.
    const rendered = renderRecallJson(Schema.decodeUnknownSync(SpaceId)("alpha"), {
      facts: [
        {
          id: Schema.decodeUnknownSync(FactId)("00000000-0000-4000-8000-000000000001"),
          statement: "retired",
          subject: "proj-a",
          validFrom: new Date("2020-01-01T00:00:00Z"),
          validTo: new Date("2021-01-01T00:00:00Z"),
          recordedAt: new Date("2020-01-01T00:00:00Z"),
          invalidatedAt: new Date("2022-01-01T00:00:00Z"),
          supersedes: null,
          source: "test",
          sourceRef: null,
        },
      ],
      capTripped: false,
      warning: null,
    });
    const parsed: unknown = JSON.parse(rendered);
    expect(parsed).toMatchObject({
      space: "alpha",
      facts: [
        {
          validFrom: "2020-01-01T00:00:00.000Z",
          validTo: "2021-01-01T00:00:00.000Z",
          invalidatedAt: "2022-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("honors --limit as an override of FACT_CAP", async () => {
    const out = decode(await run(personalDir, { format: "json", limit: 1 }));
    expect(out.facts).toHaveLength(1);
    expect(out.capTripped).toBe(true);
  });
});
