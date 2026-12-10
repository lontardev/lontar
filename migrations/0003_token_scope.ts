import { SqlClient } from "@effect/sql";
import { Effect } from "effect";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Every token carries a scope (token scopes spec §4.1). The DEFAULT exists
  // for this statement only: Postgres fills every existing row from a constant
  // default as the column is added, so live tokens become `full` and keep
  // working without being re-created. The CHECK mirrors TokenScope, as 0002's
  // name CHECK mirrors TokenName.
  yield* sql`
    ALTER TABLE access_token
      ADD COLUMN scope text NOT NULL DEFAULT 'full' CHECK (scope IN ('write', 'full'))
  `;

  // Then no default at all, so an INSERT that forgets the scope fails NOT NULL
  // instead of quietly granting `full`: the reason fact.valid_from has none.
  yield* sql`ALTER TABLE access_token ALTER COLUMN scope DROP DEFAULT`;
});
