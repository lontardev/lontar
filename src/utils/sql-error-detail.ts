/**
 * The two parts of a Postgres failure that are safe to act on and to log.
 *
 * `SqlError.message` is a fixed string; the driver's own error sits in `cause`
 * (a `pg` DatabaseError: `code` is the SQLSTATE, `constraint` the violated
 * constraint or unique index). Its `message` and `detail` are deliberately NOT
 * read here: Postgres quotes row values in them (`Key (name)=(claude-ai)`), and
 * the operator log must never carry memory content (spec §6).
 *
 * A connection failure's `cause` is a Node system error whose `code` is
 * `ECONNREFUSED` or the like, not a SQLSTATE, so `code` counts as one only in
 * the SQLSTATE shape: five digits or uppercase letters, not starting with `E`.
 * Five-letter errnos (`EPIPE`, `EPERM`) fit the shape otherwise, and no
 * Postgres SQLSTATE class starts with `E`.
 */
export interface SqlErrorDetail {
  readonly sqlstate: string | undefined;
  readonly constraint: string | undefined;
}

const SQLSTATE = /^[0-9A-DF-Z][0-9A-Z]{4}$/;

export const sqlErrorDetail = (error: unknown): SqlErrorDetail => {
  const cause: unknown =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  const field = (key: "code" | "constraint"): string | undefined => {
    if (typeof cause !== "object" || cause === null) {
      return undefined;
    }
    const value: unknown = (cause as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  };
  const code = field("code");
  return {
    sqlstate: code !== undefined && SQLSTATE.test(code) ? code : undefined,
    constraint: field("constraint"),
  };
};
