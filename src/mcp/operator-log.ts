import { Cause, Option } from "effect";
import { sqlErrorDetail } from "../utils/sql-error-detail.js";
import { TOOL_DEFINITIONS } from "./tools.js";

/**
 * The operator's log: the only shape either MCP server writes about a tool call
 * or an HTTP request.
 *
 * Memory content is never logged — no bodies, arguments, results, workspace
 * paths, tokens, `Cause.pretty`, or library and Postgres messages (spec §6,
 * hosted §3.6). The fields below ARE the allowlist: `formatOperatorLine` copies
 * them by name, so an object carrying anything else loses it on the way out.
 */
export type OperatorEvent = "request" | "tool_failed" | "listening" | "startup_failed";

export interface OperatorLogFields {
  readonly event: OperatorEvent;
  readonly requestId?: string | undefined;
  /** The token's NAME (`claude-ai`), never the token. */
  readonly tokenName?: string | undefined;
  readonly tool?: string | undefined;
  readonly errorTag?: string | undefined;
  readonly sqlstate?: string | undefined;
  readonly constraint?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly status?: number | undefined;
  /** Logged so the allowlist can be set from what clients actually send (spec §2). */
  readonly origin?: string | undefined;
  /**
   * `startup_failed` only — `formatOperatorLine` drops it from every other event:
   * the text of a ConfigError or a config-file error, written once, before any
   * request exists (plan deviation D7). In server mode it can quote a config
   * path, which names a client directory.
   */
  readonly detail?: string | undefined;
}

export type OperatorLog = (fields: OperatorLogFields) => void;

const KNOWN_TOOLS: ReadonlySet<string> = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));

/**
 * Every free-text field is clipped to this length; Origin is the one a client
 * chooses. A tool name is never clipped: an unknown one is replaced outright.
 */
const MAX_FIELD = 200;

const clip = (value: string): string =>
  value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…` : value;

export const formatOperatorLine = (fields: OperatorLogFields): string => {
  const line: Record<string, string | number> = { event: fields.event };
  const text = (key: string, value: string | undefined): void => {
    if (value !== undefined) {
      line[key] = clip(value);
    }
  };
  text("requestId", fields.requestId);
  text("tokenName", fields.tokenName);
  if (fields.tool !== undefined) {
    // A tool name arrives from the client; an unknown one could carry anything.
    line["tool"] = KNOWN_TOOLS.has(fields.tool) ? fields.tool : "unknown";
  }
  text("errorTag", fields.errorTag);
  text("sqlstate", fields.sqlstate);
  text("constraint", fields.constraint);
  if (fields.durationMs !== undefined) {
    line["durationMs"] = fields.durationMs;
  }
  if (fields.status !== undefined) {
    line["status"] = fields.status;
  }
  text("origin", fields.origin);
  if (fields.event === "startup_failed") {
    text("detail", fields.detail);
  }
  return JSON.stringify(line);
};

export const stderrOperatorLog: OperatorLog = (fields) => {
  process.stderr.write(`${formatOperatorLine(fields)}\n`);
};

/**
 * What a failure may tell the operator: its tag, plus SQLSTATE and constraint
 * for a SqlError. Never a message — a ParseError's quotes the rejected input,
 * and a Postgres one can quote a row.
 */
export type FailureFields = Pick<OperatorLogFields, "errorTag" | "sqlstate" | "constraint">;

export const failureFields = (cause: Cause.Cause<unknown>): FailureFields => {
  const failure = Cause.failureOption(cause);
  if (Option.isNone(failure)) {
    return { errorTag: Cause.isInterruptedOnly(cause) ? "Interrupted" : "Defect" };
  }
  const error = failure.value;
  const tag =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : "UntaggedFailure";
  return tag === "SqlError" ? { errorTag: tag, ...sqlErrorDetail(error) } : { errorTag: tag };
};
