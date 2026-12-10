import { SqlClient } from "@effect/sql";
import { Cause, Effect, Either, Exit, Option, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../cli/migrate.js";
import { TokenName } from "../schema/ids.js";
import { runDb } from "../test-helpers/db.js";
import { sqlErrorDetail } from "../utils/sql-error-detail.js";
import {
  authenticate,
  createToken,
  generateToken,
  hashToken,
  listTokens,
  parseBearer,
  revokeToken,
} from "./token-store.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

describe("parseBearer", () => {
  const token = `lontar_pat_${"A".repeat(43)}`;

  it.each([
    ["no header", null],
    ["an empty header", ""],
    ["another scheme", `Basic ${token}`],
    ["a bare token", token],
    ["a token one character short", `Bearer lontar_pat_${"A".repeat(42)}`],
    ["a token without the prefix", `Bearer ${"A".repeat(54)}`],
  ])("rejects %s", (_label, header) => {
    expect(Option.isNone(parseBearer(header))).toBe(true);
  });

  it("accepts any capitalization of the scheme", () => {
    expect(Option.getOrNull(parseBearer(`bearer ${token}`))).toBe(token);
  });

  it("accepts every base64url character, hyphen and underscore included", () => {
    const urlSafe = `lontar_pat_Az09-_${"A".repeat(37)}`;
    expect(Option.getOrNull(parseBearer(`Bearer ${urlSafe}`))).toBe(urlSafe);
  });
});

describe("hashToken", () => {
  it("is the SHA-256 hex of the whole token", () => {
    // Computed outside this code (`printf '%s' … | sha256sum`), so a change that
    // hashes part of the token, or anything but its exact bytes, fails here even
    // though every test that compares the store against hashToken would pass.
    expect(hashToken("lontar_pat_known-answer")).toBe(
      "969a1b2578810f23e5915af119828c3cf2758072a04e163390b22d488b295b35",
    );
  });
});

describe("token store", () => {
  it("CONTRACT: a token exists in the database only as its hash", async () => {
    const { created, stored } = await runDb(
      Effect.gen(function* () {
        const created = yield* createToken("claude-code", "full");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ row: string }>`
          SELECT row_to_json(t)::text AS row FROM access_token t
        `;
        return { created, stored: rows.map((r) => r.row).join("\n") };
      }),
    );

    expect(created.token).toMatch(/^lontar_pat_[A-Za-z0-9_-]{43}$/);
    expect(stored).not.toContain(created.token);
    expect(stored).toContain(hashToken(created.token));
    expect(created.prefix).toBe(created.token.slice(0, 15));
  });

  it("authenticates a live token as its name", async () => {
    const principal = await runDb(
      Effect.gen(function* () {
        const { token } = yield* createToken("claude-ai", "full");
        return yield* authenticate(`Bearer ${token}`);
      }),
    );
    expect(Option.getOrNull(principal)?.name).toBe("claude-ai");
  });

  it("refuses an unknown token and a revoked one", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        const { token } = yield* createToken("old-laptop", "full");
        yield* revokeToken("old-laptop");
        return {
          revoked: yield* authenticate(`Bearer ${token}`),
          unknown: yield* authenticate(`Bearer ${generateToken()}`),
        };
      }),
    );
    expect(Option.isNone(result.revoked)).toBe(true);
    expect(Option.isNone(result.unknown)).toBe(true);
  });

  it("refuses a token that differs from a live one in its last character only", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        const { token } = yield* createToken("claude-code", "full");
        const nearMiss = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
        return yield* authenticate(`Bearer ${nearMiss}`);
      }),
    );
    expect(Option.isNone(result)).toBe(true);
  });

  it("refuses a second live token under one name, and allows the name again after revoke", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* createToken("hermes", "full");
        const clash = yield* Effect.flip(createToken("hermes", "full"));
        yield* revokeToken("hermes");
        const rotated = yield* createToken("hermes", "full");
        return { clash: clash._tag, rotated: rotated.name };
      }),
    );
    expect(result).toEqual({ clash: "TokenNameTaken", rotated: "hermes" });
  });

  it("leaves a unique violation on any other constraint a SqlError", async () => {
    const error = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // A throwaway index that admits one row, so the second create fails
        // with 23505 on a constraint that is not the live-name index. The probe
        // never succeeds — it fails or dies — so the transaction always rolls
        // back and the index never outlives this test, even if the process
        // dies mid-way.
        const probe = Effect.gen(function* () {
          yield* sql`CREATE UNIQUE INDEX probe_one_row ON access_token ((true))`;
          yield* createToken("first", "full");
          yield* createToken("second", "full");
          return yield* Effect.dieMessage("the second create got past a one-row index");
        });
        return yield* sql.withTransaction(probe).pipe(Effect.flip);
      }),
    );
    // The constraint name proves the error came from the second create, not
    // from the probe's own setup failing.
    expect({ tag: error._tag, ...sqlErrorDetail(error) }).toEqual({
      tag: "SqlError",
      sqlstate: "23505",
      constraint: "probe_one_row",
    });
  });

  it("rejects a malformed name before touching the database", async () => {
    const error = await runDb(Effect.flip(createToken("Claude AI", "full")));
    expect(error._tag).toBe("ParseError");
  });

  it("reports whether a revoke found a live token", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* createToken("claude-code", "full");
        return {
          live: yield* revokeToken("claude-code"),
          again: yield* revokeToken("claude-code"),
          typo: yield* revokeToken("claude-cdoe"),
        };
      }),
    );
    expect(result).toEqual({ live: true, again: false, typo: false });
  });

  it("writes last_used_at at most once an hour, on the authenticated token only", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const header = `Bearer ${(yield* createToken("claude-code", "full")).token}`;
        yield* createToken("idle", "full");
        const fresh = sql<{ fresh: boolean }>`
          SELECT last_used_at > now() - interval '1 minute' AS fresh
          FROM access_token WHERE name = 'claude-code'
        `;
        const setLastUsed = (minutesAgo: number) =>
          sql`
            UPDATE access_token SET last_used_at = now() - make_interval(mins => ${minutesAgo})
            WHERE name = 'claude-code'
          `;

        yield* authenticate(header);
        const first = yield* fresh;
        // 59 and 61 minutes sit either side of the hour, so the threshold is
        // pinned to within the two minutes between them.
        yield* setLastUsed(59);
        yield* authenticate(header);
        const withinHour = yield* fresh;
        yield* setLastUsed(61);
        yield* authenticate(header);
        const afterHour = yield* fresh;
        const idle = yield* sql<{ last_used_at: Date | null }>`
          SELECT last_used_at FROM access_token WHERE name = 'idle'
        `;

        return {
          stamps: [first[0]?.fresh, withinHour[0]?.fresh, afterHour[0]?.fresh],
          idleLastUsed: idle[0]?.last_used_at,
        };
      }),
    );
    expect(result).toEqual({ stamps: [true, false, true], idleLastUsed: null });
  });

  it("lists every token, revoked ones included, without a secret", async () => {
    const { rows, secrets } = await runDb(
      Effect.gen(function* () {
        const a = yield* createToken("claude-code", "full");
        const b = yield* createToken("claude-ai", "full");
        yield* revokeToken("claude-ai");
        return { rows: yield* listTokens, secrets: [a.token, b.token] };
      }),
    );
    expect(rows.map((r) => [r.name, r.revokedAt === null])).toEqual([
      ["claude-code", true],
      ["claude-ai", false],
    ]);
    const rendered = JSON.stringify(rows);
    for (const secret of secrets) {
      expect(rendered).not.toContain(secret);
    }
  });

  it("CONTRACT: the name CHECK accepts exactly what TokenName accepts", async () => {
    const samples = [
      ["a".repeat(64), "accepted"],
      ["a".repeat(65), "23514"],
      ["", "23514"],
      ["Claude", "23514"],
      ["claude_ai", "23514"],
      // Postgres's default regex flavor treats newline as an ordinary
      // character, so ^ and $ anchor the whole string, as they do in a JS
      // pattern without the m flag. This row pins that: a later (?n) flag, or
      // any weaker pattern, would accept it.
      ["claude-ai\nX", "23514"],
    ] as const;

    const results = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Raw INSERTs that bypass the brand; each gets its own hash so only
        // the name CHECK can reject it. 23514 is check_violation.
        return yield* Effect.forEach(samples, ([name], index) =>
          sql`
            INSERT INTO access_token (name, token_hash, token_prefix, scope)
            VALUES (${name}, ${String(index).padStart(64, "a")}, 'lontar_pat_AAAA', 'full')
          `.pipe(
            Effect.as("accepted"),
            Effect.catchTag("SqlError", (error) =>
              Effect.succeed(sqlErrorDetail(error).sqlstate ?? "error"),
            ),
          ),
        );
      }),
    );

    expect(results).toEqual(samples.map(([, expected]) => expected));
    expect(
      samples.map(([name]) => Either.isRight(Schema.decodeUnknownEither(TokenName)(name))),
    ).toEqual(samples.map(([, expected]) => expected === "accepted"));
  });

  it("CONTRACT: the hash CHECK rejects anything but 64 lowercase hex digits", async () => {
    const results = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const attempt = (name: string, hash: string) =>
          sql`
            INSERT INTO access_token (name, token_hash, token_prefix, scope)
            VALUES (${name}, ${hash}, 'lontar_pat_AAAA', 'full')
          `.pipe(
            Effect.as("accepted"),
            Effect.catchTag("SqlError", (error) =>
              Effect.succeed(sqlErrorDetail(error).sqlstate ?? "error"),
            ),
          );
        return {
          trailingNewline: yield* attempt("hash-newline", "a".repeat(64) + "\n"),
          uppercase: yield* attempt("hash-upper", "A".repeat(64)),
          // The control keeps this from passing on a CHECK that rejects everything.
          control: yield* attempt("hash-ok", hashToken("lontar_pat_known-answer")),
        };
      }),
    );
    expect(results).toEqual({ trailingNewline: "23514", uppercase: "23514", control: "accepted" });
  });

  it("CONTRACT: refuses an unknown scope before writing any row", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tags = yield* Effect.forEach(["admin", "Write", ""], (scope) =>
          Effect.flip(createToken("hermes", scope)).pipe(Effect.map((error) => error._tag)),
        );
        const rows = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM access_token`;
        return { tags, rows: rows[0]?.n };
      }),
    );
    expect(outcome).toEqual({ tags: ["ParseError", "ParseError", "ParseError"], rows: 0 });
  });

  it("stores the scope each token was created with", async () => {
    const rows = await runDb(
      Effect.gen(function* () {
        yield* createToken("claude-code", "full");
        yield* createToken("hermes", "write");
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ name: string; scope: string }>`
          SELECT name, scope FROM access_token ORDER BY name
        `;
      }),
    );
    expect(rows).toEqual([
      { name: "claude-code", scope: "full" },
      { name: "hermes", scope: "write" },
    ]);
  });

  it("CONTRACT: authenticate returns the token's stored scope", async () => {
    const scopes = await runDb(
      Effect.gen(function* () {
        const full = yield* createToken("claude-code", "full");
        const write = yield* createToken("hermes", "write");
        const principals = [
          yield* authenticate(`Bearer ${full.token}`),
          yield* authenticate(`Bearer ${write.token}`),
        ];
        return principals.map((p) => Option.getOrNull(p)?.scope);
      }),
    );
    expect(scopes).toEqual(["full", "write"]);
  });

  it("rotation can change a name's scope, and the revoked row keeps its own", async () => {
    const result = await runDb(
      Effect.gen(function* () {
        yield* createToken("hermes", "write");
        yield* revokeToken("hermes");
        const { token } = yield* createToken("hermes", "full");
        const principal = yield* authenticate(`Bearer ${token}`);
        const rows = yield* listTokens;
        return {
          scope: Option.getOrNull(principal)?.scope,
          rows: rows.map((r) => [r.scope, r.revokedAt === null]),
        };
      }),
    );
    expect(result).toEqual({
      scope: "full",
      rows: [
        ["write", false],
        ["full", true],
      ],
    });
  });

  it("CONTRACT: a stored scope outside the two levels kills the request instead of granting one", async () => {
    const outcome = await runDb(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Only a broken invariant reaches this, so the CHECK goes first. The
        // probe always fails, so the transaction rolls back and keeps the CHECK.
        const probe = Effect.gen(function* () {
          yield* sql`ALTER TABLE access_token DROP CONSTRAINT access_token_scope_check`;
          const { token } = yield* createToken("hermes", "write");
          yield* sql`UPDATE access_token SET scope = 'admin' WHERE name = 'hermes'`;
          return yield* Effect.fail(yield* Effect.exit(authenticate(`Bearer ${token}`)));
        });
        return yield* sql.withTransaction(probe).pipe(Effect.flip);
      }),
    );
    expect(Exit.isExit(outcome) && Exit.isFailure(outcome) && Cause.isDie(outcome.cause)).toBe(
      true,
    );
  });
});
