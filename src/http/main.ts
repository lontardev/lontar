import { NodeContext, NodeRuntime } from "@effect/platform-node";
import type { SqlClient } from "@effect/sql";
import { Cause, ConfigError, Effect, Layer, Option } from "effect";
import { AllowedOrigins, BackupStampPath, HttpHost, HttpPort } from "../config/env.js";
import { SpaceConfigUnreadable, SpaceNotConfigured } from "../errors/app-error.js";
import { DatabaseLive } from "../layers/database.js";
import { failureFields, stderrOperatorLog } from "../mcp/operator-log.js";
import { loadServerSpaceConfig } from "../services/space-resolver.js";
import { StderrLogger } from "../utils/stderr-logger.js";
import { HEALTH_PROBE_TIMEOUT, makeHandler, parseAllowedOrigins } from "./handler.js";
import { serveHandler } from "./serve.js";

/**
 * Composition root of the HTTP server (spec §1). Reads its configuration once,
 * at startup; LONTAR_SPACE is deliberately never read here (hosted decision 18).
 */
const program = Effect.gen(function* () {
  const spaces = yield* loadServerSpaceConfig;
  const runtime = yield* Effect.runtime<SqlClient.SqlClient>();
  const allowedOrigins = parseAllowedOrigins(yield* AllowedOrigins);
  const backupStampPath = yield* BackupStampPath;
  const host = yield* HttpHost;
  const port = yield* HttpPort;

  const handler = makeHandler({
    runtime,
    spaces,
    allowedOrigins,
    backupStampPath,
    healthProbeTimeout: HEALTH_PROBE_TIMEOUT,
    now: () => new Date(),
    log: stderrOperatorLog,
  });

  yield* Layer.build(serveHandler(handler, { host, port }, stderrOperatorLog));
  stderrOperatorLog({ event: "listening" });
  return yield* Effect.never;
}).pipe(
  Effect.scoped,
  Effect.provide(Layer.mergeAll(DatabaseLive, NodeContext.layer, StderrLogger)),
);

/**
 * A startup failure prints its tag, plus the text of a ConfigError or
 * SpaceNotConfigured or SpaceConfigUnreadable: those describe this server's
 * environment and config file, written by its operator, before any request
 * exists. Anything else — a Postgres connection error included — gets the
 * allowlisted fields only.
 */
const startupDetail = (cause: Cause.Cause<unknown>): string | undefined => {
  const failure = Cause.failureOption(cause);
  if (Option.isNone(failure)) {
    return undefined;
  }
  const error = failure.value;
  if (error instanceof SpaceConfigUnreadable) {
    // Its message names the operator's own LONTAR_CONFIG_PATH and a fixed reason,
    // and never the platform error's text.
    return error.message;
  }
  if (error instanceof SpaceNotConfigured) {
    // `cwd` holds the config failure's own text ("a path uses ~; …"); `message`
    // wraps it in a sentence written for resolution failures, which misreads.
    return error.cwd;
  }
  // A ConfigError's own rendering names the variable and redacts a redacted
  // value: `(Missing data at LONTAR_DATABASE_URL: "<redacted>")`. Every variant
  // defines toString on each instance; the type just does not declare it.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  return ConfigError.isConfigError(error) ? error.toString() : undefined;
};

// Same two runMain flags as src/main.ts, for the same reasons (see the comment
// there): no stdout pretty logger, and failure reporting done here, to stderr.
NodeRuntime.runMain(
  program.pipe(
    Effect.tapErrorCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            stderrOperatorLog({
              event: "startup_failed",
              ...failureFields(cause),
              detail: startupDetail(cause),
            });
          }),
    ),
  ),
  { disablePrettyLogger: true, disableErrorReporting: true },
);
