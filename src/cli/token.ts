import type { SqlClient } from "@effect/sql";
import type { SqlError } from "@effect/sql/SqlError";
import { Console, Effect } from "effect";
import type { ParseError } from "effect/ParseResult";
import type { TokenNameTaken } from "../errors/app-error.js";
import type { TokenRow } from "../services/token-store.js";
import { createToken } from "../services/token-store.js";

/**
 * `lontar token create`: the secret alone on stdout, so `lontar token create x
 * > credentials` writes a usable file; the warning goes to stderr, where a
 * redirect cannot swallow it. Run it in your own terminal, never through an
 * AI agent's shell: whatever an agent's command prints lands in a model
 * conversation (spec §2). `cli/main.ts` wires the command; the channel split
 * is pinned against this function by `cli/token.integration.test.ts`.
 *
 * The row is committed before the secret is printed, and Node's console drops
 * a failed stdout write silently (a full disk, a pipe into a missing command).
 * So the warning names the way out: a secret that never arrived is recovered
 * by revoking the name and creating it again.
 */
export const createTokenAndPrint = (
  name: string,
  scope: string,
): Effect.Effect<void, SqlError | ParseError | TokenNameTaken, SqlClient.SqlClient> =>
  createToken(name, scope).pipe(
    Effect.tap((created) => Console.log(created.token)),
    Effect.flatMap((created) =>
      Console.error(
        `Created token "${created.name}" (scope: ${created.scope}). It is shown once and cannot be recovered; store it now. ` +
          `If it did not reach you, run \`lontar token revoke ${created.name}\` and create it again.`,
      ),
    ),
  );

const when = (date: Date | null): string => (date === null ? "never" : date.toISOString());

/**
 * `lontar token list`: one line per token, in the order given (`listTokens`
 * returns oldest first). It cannot show a secret, because the store holds none
 * to show — only the display prefix.
 */
export const renderTokenList = (rows: readonly TokenRow[]): string => {
  if (rows.length === 0) {
    return "No tokens.";
  }
  return rows
    .map((row) => {
      const status = row.revokedAt === null ? "live" : `revoked ${row.revokedAt.toISOString()}`;
      return `${row.name}  ${row.prefix}…  ${row.scope}  created ${row.createdAt.toISOString()}  last used ${when(row.lastUsedAt)}  ${status}`;
    })
    .join("\n");
};

export const renderRevoke = (name: string, revoked: boolean): string =>
  revoked ? `Revoked token "${name}".` : `No live token named "${name}"; nothing was revoked.`;
