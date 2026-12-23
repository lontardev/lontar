import { Cause, Predicate } from "effect";
import { sqlErrorDetail } from "../utils/sql-error-detail.js";

/**
 * The migrator turns a migration's failure into a defect that wraps it, so the
 * `SqlError` sits one level deeper there than in any other command's failure.
 */
const unwrapMigration = (error: unknown): unknown =>
  Predicate.isTagged(error, "MigrationError") && "cause" in error ? error.cause : error;

const postgresLine = (error: unknown): string[] => {
  const inner = unwrapMigration(error);
  if (!Predicate.isTagged(inner, "SqlError")) {
    return [];
  }
  const { constraint, sqlstate } = sqlErrorDetail(inner);
  if (sqlstate === undefined) {
    return [];
  }
  return [
    `Postgres error: SQLSTATE ${sqlstate}${constraint === undefined ? "" : `, constraint ${constraint}`}`,
  ];
};

/**
 * What the CLI writes to stderr when a command fails: `Cause.pretty`, which
 * leaves an error's own `cause` out, then one line per Postgres failure.
 *
 * A deploy runs `lontar migrate`, and its output is a PUBLIC Actions log. So the
 * line carries only what `sqlErrorDetail` returns, never the Postgres message
 * or detail, which quote values.
 */
export const renderFailure = (cause: Cause.Cause<unknown>): string =>
  [
    Cause.pretty(cause),
    ...[...Cause.failures(cause), ...Cause.defects(cause)].flatMap(postgresLine),
  ].join("\n");
