import { createHash, randomBytes } from "node:crypto";
import { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Effect, Option, Schema } from "effect";
import type { ParseError } from "effect/ParseResult";
import { TokenNameTaken } from "../errors/app-error.js";
import { TokenName } from "../schema/ids.js";
import { TokenScope } from "../schema/token-scope.js";
import { sqlErrorDetail } from "../utils/sql-error-detail.js";

export const TOKEN_PREFIX = "lontar_pat_";

/** 32 random bytes, base64url without padding: exactly 43 characters. */
const TOKEN_SHAPE = /^lontar_pat_[A-Za-z0-9_-]{43}$/;

/** What `token list` shows: the fixed prefix plus four characters, enough to tell tokens apart. */
const DISPLAY_LENGTH = TOKEN_PREFIX.length + 4;

/** Who a request acts as. `name` becomes `source` on every write it makes. */
export interface Principal {
  readonly tokenId: string;
  readonly name: TokenName;
  readonly scope: TokenScope;
}

export interface CreatedToken {
  readonly name: TokenName;
  /** The secret. Returned once, here, and never stored. */
  readonly token: string;
  readonly prefix: string;
  readonly scope: TokenScope;
}

export interface TokenRow {
  readonly name: string;
  readonly prefix: string;
  /** Deliberately undecoded: the list is where an operator looks at a broken row, so it must show what is stored rather than die. */
  readonly scope: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  readonly revokedAt: Date | null;
}

export const hashToken = (token: string): string =>
  createHash("sha256").update(token, "utf8").digest("hex");

export const generateToken = (): string =>
  `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;

/**
 * The token in an `Authorization` header, or none.
 *
 * The scheme is case-insensitive (RFC 9110 §11.1). The token's shape is checked
 * here, before any query, so a malformed header costs no database work. Missing
 * and malformed headers return none here, as unknown and revoked tokens do in
 * `authenticate`, so the HTTP layer can answer all four with one identical 401.
 */
export const parseBearer = (header: string | null): Option.Option<string> => {
  if (header === null) {
    return Option.none();
  }
  const token = /^Bearer +(\S+)$/i.exec(header.trim())?.[1];
  return token !== undefined && TOKEN_SHAPE.test(token) ? Option.some(token) : Option.none();
};

export const createToken = (
  name: string,
  scope: string,
): Effect.Effect<CreatedToken, SqlError | ParseError | TokenNameTaken, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tokenName = yield* Schema.decodeUnknown(TokenName)(name);
    // The service decodes the scope although the CLI parser already restricts
    // the flag: no test reaches @effect/cli's Options layer, so this is where
    // an unknown value is refused and pinned; a missing flag is the parser's
    // case alone.
    const tokenScope = yield* Schema.decodeUnknown(TokenScope)(scope);
    const token = generateToken();
    const prefix = token.slice(0, DISPLAY_LENGTH);

    yield* sql`
      INSERT INTO access_token (name, token_hash, token_prefix, scope)
      VALUES (${tokenName}, ${hashToken(token)}, ${prefix}, ${tokenScope})
    `.pipe(
      Effect.catchTag("SqlError", (error): Effect.Effect<never, SqlError | TokenNameTaken> =>
        sqlErrorDetail(error).constraint === "access_token_live_name"
          ? Effect.fail(new TokenNameTaken({ name: tokenName }))
          : Effect.fail(error),
      ),
    );

    return { name: tokenName, token, prefix, scope: tokenScope };
  });

export const listTokens: Effect.Effect<readonly TokenRow[], SqlError, SqlClient.SqlClient> =
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      name: string;
      token_prefix: string;
      scope: string;
      created_at: Date;
      last_used_at: Date | null;
      revoked_at: Date | null;
    }>`
      SELECT name, token_prefix, scope, created_at, last_used_at, revoked_at
      FROM access_token
      ORDER BY created_at, name
    `;
    return rows.map((row) => ({
      name: row.name,
      prefix: row.token_prefix,
      scope: row.scope,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      revokedAt: row.revoked_at,
    }));
  });

/**
 * True when a live token was revoked. A name with no live token is not an
 * error — the caller wanted it unusable, and it is — but the caller is told, so
 * a typo cannot pass for a revocation (the same honesty `forget` keeps).
 */
export const revokeToken = (
  name: string,
): Effect.Effect<boolean, SqlError | ParseError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tokenName = yield* Schema.decodeUnknown(TokenName)(name);
    const rows = yield* sql<{ id: string }>`
      UPDATE access_token SET revoked_at = now()
      WHERE name = ${tokenName} AND revoked_at IS NULL
      RETURNING id
    `;
    return rows.length > 0;
  });

/**
 * The principal behind an `Authorization` header, or none.
 *
 * `last_used_at` is written at most once an hour per token: the conditional
 * UPDATE runs on every request but matches no row in between, so a busy client
 * causes one row update an hour rather than one per request.
 */
export const authenticate = (
  header: string | null,
): Effect.Effect<Option.Option<Principal>, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const token = parseBearer(header);
    if (Option.isNone(token)) {
      return Option.none();
    }

    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string; name: string; scope: string }>`
      SELECT id, name, scope FROM access_token
      WHERE token_hash = ${hashToken(token.value)} AND revoked_at IS NULL
    `;
    const row = rows[0];
    if (row === undefined) {
      return Option.none();
    }

    yield* sql`
      UPDATE access_token SET last_used_at = now()
      WHERE id = ${row.id}
        AND (last_used_at IS NULL OR last_used_at < now() - interval '1 hour')
    `;

    // The columns' CHECKs mirror TokenName and TokenScope, so a row failing
    // either is a broken invariant, not a bad request: die at the cause rather
    // than answer 401. A stored scope outside the two levels is a broken
    // invariant that must never be read as either level — the request dies
    // here and http/handler.ts answers it 503 (spec §5.2).
    const name = yield* Schema.decodeUnknown(TokenName)(row.name).pipe(Effect.orDie);
    const scope = yield* Schema.decodeUnknown(TokenScope)(row.scope).pipe(Effect.orDie);
    return Option.some({ tokenId: row.id, name, scope });
  });
