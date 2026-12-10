import { ParseResult } from "effect";
import { sqlErrorDetail } from "../utils/sql-error-detail.js";

/**
 * Renders a tool failure into the text the model receives.
 *
 * Lives in its own module rather than inside `makeServer` in `mcp/server.ts`
 * because it is pure, it is the single point where every domain failure becomes
 * words the model acts on, and no transport is needed to test those branches —
 * unlike `mcp/stdio.ts`, the excluded adapter, which is only reachable by
 * spawning the real binary.
 */
export const describeError = (error: unknown): string => {
  // Checked BEFORE the `_tag` branch: `ParseError` is itself a `Data.TaggedError`
  // carrying `_tag: "ParseError"`, so the generic branch would otherwise claim it
  // and render "ParseError: {...}" instead of readable argument feedback.
  if (ParseResult.isParseError(error)) {
    return `Invalid arguments: ${error.message}`;
  }

  if (typeof error === "object" && error !== null && "_tag" in error) {
    const tag = String(error._tag);
    const message = "message" in error ? String((error as { message: unknown }).message) : tag;

    // @effect/sql sets `SqlError.message` to a FIXED literal — "Failed to execute
    // statement" or "Connection error" — and puts the real Postgres error in
    // `cause`. Rendering `message` alone collapsed an FK violation (the space row
    // was never created), a CHECK violation, a missing migration and a permission
    // error into one identical, unactionable string. What tells them apart is the
    // SQLSTATE and the constraint name, and ONLY those are rendered: the cause's
    // message and detail quote values (`invalid input syntax for type uuid: "…"`,
    // `Key (name)=(…)`), and over HTTP this text reaches a third-party client
    // (spec section 6).
    if (tag === "SqlError") {
      const { sqlstate, constraint } = sqlErrorDetail(error);
      const parts: string[] = [];
      if (sqlstate !== undefined) {
        parts.push(`SQLSTATE ${sqlstate}`);
      }
      if (constraint !== undefined) {
        parts.push(`constraint ${constraint}`);
      }
      return parts.length === 0 ? `${tag}: ${message}` : `${tag}: ${message} — ${parts.join(", ")}`;
    }

    return `${tag}: ${message}`;
  }

  // Deliberately NOT "Invalid arguments". Reaching here means an untagged failure
  // escaped the service layer, which is a server-side fault; blaming the caller
  // sends the model into retrying with different arguments forever against
  // something no argument can fix.
  return `Unexpected error: ${String(error)}`;
};
