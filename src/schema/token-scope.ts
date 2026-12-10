import { Schema } from "effect";

/**
 * The two token levels, ordered `write` < `full` (token scopes spec §3). The
 * level is a property of the token and the requirement a property of the tool:
 * a call is allowed when the token's level is at least the tool's. `write`
 * includes reading; a `read` level would slot in below `write` here and
 * nowhere else.
 */
export const TokenScope = Schema.Literal("write", "full");

export type TokenScope = typeof TokenScope.Type;

const rank: Record<TokenScope, number> = { write: 0, full: 1 };

export const scopeAllows = (has: TokenScope, needs: TokenScope): boolean =>
  rank[has] >= rank[needs];
