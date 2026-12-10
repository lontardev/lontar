import { Cause, HashMap, Logger } from "effect";

/**
 * stdout IS the JSON-RPC channel for a stdio MCP server: the transport requires
 * newline-delimited JSON-RPC messages on it and nothing else. Effect's default
 * logger writes to stdout, so a single log line desynchronizes the client.
 *
 * Everything else from the rulebook is unchanged — this only moves the sink.
 *
 * All four rendered fields are load-bearing, and three of them were once
 * dropped:
 *
 * - `message` is not always an array. `Effect.logInfo`/`Effect.log*`'s variadic
 *   signature (`...message: ReadonlyArray<any>`) wraps every call's message into
 *   an array, but that is not the only way a value reaches a custom Logger:
 *   Effect's own unhandled-fiber-failure reporting (`FiberRuntime.reportExitValue`,
 *   internal) calls `this.log(...)` with a plain string message. That path logs
 *   at `Debug`, which this project's default `Info` minimum log level filters out
 *   before it reaches any logger — so the plain-string branch below is dormant
 *   today, not unreachable. A future `Logger.withMinimumLogLevel(LogLevel.Debug)`
 *   (a plausible verbose-debug knob) would activate it.
 *
 * - `cause` carries EVERY unhandled failure. `NodeRuntime.runMain` reports one
 *   via `Effect.tapErrorCause(effect, cause => Effect.logError(cause))`, and
 *   Effect's `logWithLevel` splices a `Cause` argument out of `message` and moves
 *   it into this field. Destructuring only `message` therefore rendered
 *   `[].join(" ")` === "" — an unreadable `config.toml` printed a bare timestamp
 *   and the word `[ERROR]`, nothing more.
 *
 * - `annotations` carry the resolved space. `space-resolver` emits the write and
 *   read spaces via `Effect.annotateLogs`, never in the message text, so dropping
 *   them left lontar with no signal at all about which space it had chosen.
 *
 * `stderrLogger` is exported separately from the `StderrLogger` layer so a test
 * can call `.log(...)` on it directly with a synthetic non-array message and
 * exercise the dormant branch for real.
 */
export const stderrLogger = Logger.make(({ date, logLevel, message, cause, annotations }) => {
  const text = Array.isArray(message) ? message.join(" ") : String(message);
  const annotated = HashMap.isEmpty(annotations)
    ? ""
    : ` ${Array.from(annotations, ([key, value]) => `${key}=${String(value)}`).join(" ")}`;
  const detail = Cause.isEmpty(cause) ? "" : `\n${Cause.pretty(cause)}`;
  process.stderr.write(`${date.toISOString()} [${logLevel.label}] ${text}${annotated}${detail}\n`);
});

export const StderrLogger = Logger.replace(Logger.defaultLogger, stderrLogger);
