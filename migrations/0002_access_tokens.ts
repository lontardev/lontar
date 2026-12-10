import { SqlClient } from "@effect/sql";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A token is stored as its SHA-256 plus a display prefix (the fixed
  // `lontar_pat_` and 4 characters); `lontar token create` prints the secret
  // once and lontar never stores it. Revoked rows are kept, so the token list
  // stays an audit trail of every client that ever had access.
  yield* sql`
    CREATE TABLE access_token (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name          text NOT NULL CHECK (name ~ '^[a-z0-9-]{1,64}$'),
      token_hash    text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
      token_prefix  text NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      last_used_at  timestamptz,
      revoked_at    timestamptz
    )
  `;

  // One LIVE token per name, not one token per name: rotation is "revoke, then
  // create the same name again", and a plain UNIQUE (name) would collide with
  // the revoked row that rotation deliberately keeps.
  yield* sql`
    CREATE UNIQUE INDEX access_token_live_name ON access_token (name)
    WHERE revoked_at IS NULL
  `;
});
