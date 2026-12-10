import { randomUUID } from "node:crypto";
import { NodeContext, NodeRuntime } from "@effect/platform-node";
import type { SqlClient } from "@effect/sql";
import { Cause, Effect, Either, Layer } from "effect";
import { DatabaseLive } from "./layers/database.js";
import { stderrOperatorLog } from "./mcp/operator-log.js";
import { makeServer } from "./mcp/server.js";
import { connectStdio, STDIO_SOURCE, STDIO_TOKEN_SCOPE } from "./mcp/stdio.js";
import { SpaceResolver } from "./services/space-resolver.js";
import { StderrLogger } from "./utils/stderr-logger.js";

/** Composition root. The only place the Layer graph is assembled. */
const LontarLive = Layer.mergeAll(DatabaseLive, NodeContext.layer, StderrLogger);

const program = Effect.gen(function* () {
  const resolver = yield* SpaceResolver;
  const runtime = yield* Effect.runtime<SqlClient.SqlClient>();

  const server = makeServer(Either.right(resolver.scope), runtime, {
    source: STDIO_SOURCE,
    requestId: randomUUID,
    log: stderrOperatorLog,
    tokenScope: STDIO_TOKEN_SCOPE,
  });
  yield* Effect.promise(() => connectStdio(server));

  yield* Effect.logInfo("lontar mcp server ready");

  // Hold the fiber open; the transport owns the lifecycle from here.
  yield* Effect.never;
}).pipe(Effect.provide(SpaceResolver.Default), Effect.provide(LontarLive), Effect.scoped);

// Deviation from the brief (behavior-preserving fix, not D-numbered in the
// plan): by default `NodeRuntime.runMain` patches the root fiber's logger set
// itself — swapping `Logger.defaultLogger` for `Logger.prettyLoggerDefault`
// (see @effect/platform's `Runtime.makeRunMain`, `addPrettyLogger`) — BEFORE
// `program`'s own `Logger.replace(Logger.defaultLogger, ...)` (StderrLogger)
// ever runs. `Logger.defaultLogger` is therefore already gone from the set by
// the time StderrLogger's `HashSet.remove(Logger.defaultLogger)` runs, so
// that removal is a no-op and `Logger.prettyLoggerDefault` — which ALSO
// writes to stdout — survives alongside our stderr logger. This desyncs the
// JSON-RPC stream on every run, not just under Step 8's deliberate mutation
// (confirmed empirically: raw stdout carried pretty-printed log lines
// interleaved with JSON-RPC frames even with no corruption added).
// `disablePrettyLogger: true` skips that patch, leaving StderrLogger as the
// only logger our own layer graph installs.
// `disablePrettyLogger` above stops runMain PATCHING a stdout pretty logger into
// the root fiber. It does NOT stop runMain REPORTING a failure through whatever
// logger that fiber ends up with: the reporting is
// `Effect.tapErrorCause(effect, Effect.logError)` applied OUTSIDE the effect we
// hand it, so `StderrLogger` -- provided INSIDE the effect -- is already popped
// by the time it runs. A layer-build failure (absent LONTAR_DATABASE_URL, Postgres
// unreachable) therefore reported through `Logger.defaultLogger`, i.e.
// `console.log`, i.e. STDOUT. `disableErrorReporting` turns that reporting off
// and we do it ourselves, inside the effect, straight to the stderr fd -- which
// needs no logger in context and so cannot be undone by a failed layer.
// Interrupts are skipped to match runMain's own reporter: Ctrl-C is not a fault.
NodeRuntime.runMain(
  program.pipe(
    Effect.tapErrorCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            process.stderr.write(`${Cause.pretty(cause)}\n`);
          }),
    ),
  ),
  { disablePrettyLogger: true, disableErrorReporting: true },
);
