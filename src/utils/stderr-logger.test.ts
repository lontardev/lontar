import { Cause, Effect, FiberId, FiberRefs, HashMap, List, LogLevel } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpaceNotConfigured } from "../errors/app-error.js";
import { stderrLogger, StderrLogger } from "./stderr-logger.js";

describe("StderrLogger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes log lines to stderr, and never to stdout", () => {
    // stdout IS the JSON-RPC channel for a stdio MCP server — a single line of
    // log output reaching it would desynchronize the client. This is the one
    // property this module exists to guarantee.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    Effect.runSync(Effect.provide(Effect.logInfo("test message"), StderrLogger));

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain("test message");
    expect(stdout).not.toHaveBeenCalled();
  });

  it("CONTRACT: renders the Cause runMain's failure reporting passes, not an empty line", async () => {
    // NodeRuntime.runMain reports an unhandled failure via
    // `Effect.tapErrorCause(effect, cause => Effect.logError(cause))`. Effect's
    // `logWithLevel` SPLICES a Cause argument out of `message` and moves it into
    // the `cause` field, so a logger that destructures only `message` renders
    // `[].join(" ")` === "" and the operator sees a bare timestamp. Every
    // startup failure -- unreadable config.toml, malformed TOML, no matching
    // space -- reaches the user through exactly this path.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await Effect.runPromise(
      Effect.provide(
        Effect.logError(Cause.fail(new SpaceNotConfigured({ cwd: "/nowhere" }))),
        StderrLogger,
      ),
    );

    expect(String(stderr.mock.calls[0]?.[0])).toContain("no space configured for /nowhere");
  });

  it("CONTRACT: renders log annotations, which carry the resolved space", () => {
    // space-resolver's "space resolved" line puts the write and read spaces in
    // ANNOTATIONS, not in the message. Dropping them makes lontar's only signal
    // about which space it will read and write invisible -- and every silent
    // mis-resolution undiagnosable.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    Effect.runSync(
      Effect.provide(
        Effect.logInfo("space resolved").pipe(
          Effect.annotateLogs("write", "work-globex"),
          Effect.annotateLogs("read", "work-globex,personal"),
        ),
        StderrLogger,
      ),
    );

    const line = String(stderr.mock.calls[0]?.[0]);
    expect(line).toContain("write=work-globex");
    expect(line).toContain("read=work-globex,personal");
  });

  it("joins a multi-part log message with spaces", () => {
    // `Effect.logInfo`'s variadic signature (`...message: ReadonlyArray<any>`)
    // delivers `message` as an array even for a single argument (confirmed via
    // coverage branch data: the `Array.isArray(message)` branch on
    // stderr-logger.ts, not `String(message)`, is what both this test and the
    // one above actually exercise) — this test pins the join behavior for the
    // multi-argument case specifically, where it is externally observable.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    Effect.runSync(Effect.provide(Effect.logInfo("first", "second"), StderrLogger));

    expect(String(stderr.mock.calls[0]?.[0])).toContain("first second");
  });

  it("stringifies a plain (non-array) message, the shape Effect's own unhandled-fiber-failure reporting delivers", () => {
    // Every call made through Effect.logInfo/log* wraps `message` into an
    // array (see the test above) — but that is not the only path into a
    // custom Logger. Effect's built-in unhandled-fiber-failure reporting
    // (FiberRuntime.reportExitValue, internal) calls the logger with a plain
    // string message; it logs at Debug, which this project's default Info
    // minimum log level filters out today, but the branch it would exercise
    // still exists in this file and must render sensibly if that filter is
    // ever loosened. Bypass Effect.logInfo entirely and call the raw
    // Logger's `.log(...)` directly with a synthetic Options object carrying
    // a plain string, matching that shape.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    stderrLogger.log({
      fiberId: FiberId.none,
      logLevel: LogLevel.Debug,
      message: "Fiber terminated with an unhandled error",
      cause: Cause.empty,
      context: FiberRefs.empty(),
      spans: List.empty(),
      annotations: HashMap.empty(),
      date: new Date(),
    });

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain("Fiber terminated with an unhandled error");
  });
});
