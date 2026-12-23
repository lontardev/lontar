import { Args, Command, Options } from "@effect/cli";
import { NodeContext, NodeRuntime } from "@effect/platform-node";
import { Cause, Console, Effect, Option, Schema } from "effect";
import { ExportDir } from "../config/env.js";
import { DatabaseLive } from "../layers/database.js";
import { SpaceId } from "../schema/ids.js";
import { writeSpace } from "../schema/space-scope.js";
import { TokenScope } from "../schema/token-scope.js";
import { SpaceResolver } from "../services/space-resolver.js";
import { listTokens, revokeToken } from "../services/token-store.js";
import { StderrLogger } from "../utils/stderr-logger.js";
import { exportSpace } from "./export.js";
import { runProductionMigrations } from "./migrate.js";
import { recallRendered } from "./recall.js";
import { renderFailure } from "./render-failure.js";
import { createSpace, forgetSpace } from "./spaces.js";
import { createTokenAndPrint, renderRevoke, renderTokenList } from "./token.js";

const migrate = Command.make("migrate", {}, () =>
  runProductionMigrations.pipe(
    Effect.flatMap((applied) => Console.log(`Applied ${applied.length} migration(s).`)),
  ),
);

const createSpaceCommand = Command.make(
  "create-space",
  { id: Args.text({ name: "id" }), label: Args.text({ name: "label" }) },
  ({ id, label }) =>
    createSpace(id, label).pipe(Effect.zipRight(Console.log(`Created space "${id}".`))),
);

const forgetSpaceCommand = Command.make(
  "forget-space",
  { id: Args.text({ name: "id" }) },
  ({ id }) => forgetSpace(id).pipe(Effect.zipRight(Console.log(`Dropped space "${id}".`))),
);

const recallSubject = Options.text("subject").pipe(
  Options.withDescription("Only facts carrying this subject."),
  Options.optional,
);
const recallFormat = Options.choice("format", ["text", "json"]).pipe(
  Options.withDescription("Output format. text is the channel the SessionStart hook injects."),
  Options.withDefault("text" as const),
);
const recallLimit = Options.integer("limit").pipe(
  Options.withDescription("Override the 200-fact cap for this invocation only."),
  Options.optional,
);

// Prints NOTHING for an empty space rather than renderFacts' "No facts recorded
// for this space." sentinel. This stdout is injected verbatim into every session,
// so a sentinel would cost context in exactly the case that has nothing to say.
const recallCommand = Command.make(
  "recall",
  { subject: recallSubject, format: recallFormat, limit: recallLimit },
  ({ format, limit, subject }) =>
    recallRendered({
      subject: Option.getOrUndefined(subject),
      format,
      limit: Option.getOrUndefined(limit),
    }).pipe(Effect.flatMap((out) => (out === "" ? Effect.void : Console.log(out)))),
);

const exportOut = Options.text("out").pipe(
  Options.withDescription("Destination directory. Defaults to $XDG_STATE_HOME/lontar/export."),
  Options.optional,
);
const exportSpaceOption = Options.text("space").pipe(
  Options.withDescription("Space to export. Defaults to the space the cwd resolves to."),
  Options.optional,
);

const exportCommand = Command.make(
  "export",
  { out: exportOut, space: exportSpaceOption },
  ({ out, space }) =>
    Effect.gen(function* () {
      // An explicit --space skips resolution entirely, so `lontar export --space X`
      // works from any directory — including one that maps to no space at all.
      const target = yield* Option.match(space, {
        onNone: () =>
          Effect.map(SpaceResolver, (r) => writeSpace(r.scope)).pipe(
            Effect.provide(SpaceResolver.Default),
          ),
        onSome: (id) => Schema.decodeUnknown(SpaceId)(id),
      });
      const dir = yield* Option.match(out, {
        onNone: () => ExportDir,
        onSome: (value) => Effect.succeed(value),
      });
      const summary = yield* exportSpace(target, dir);
      yield* Console.log(
        `Exported ${summary.facts} fact(s) and ${summary.notes} note(s) to ${summary.dir}`,
      );
    }),
);

const tokenName = Args.text({ name: "name" });

const tokenScope = Options.choice("scope", TokenScope.literals).pipe(
  Options.withDescription(
    "Required, and fixed for the token's life. write: read, add and retire facts and notes. full: everything write allows, plus forget, which deletes permanently.",
  ),
);

const tokenCreate = Command.make(
  "create",
  { name: tokenName, scope: tokenScope },
  ({ name, scope }) => createTokenAndPrint(name, scope),
);

const tokenList = Command.make("list", {}, () =>
  listTokens.pipe(Effect.flatMap((rows) => Console.log(renderTokenList(rows)))),
);

const tokenRevoke = Command.make("revoke", { name: tokenName }, ({ name }) =>
  revokeToken(name).pipe(Effect.flatMap((revoked) => Console.log(renderRevoke(name, revoked)))),
);

const tokenCommand = Command.make("token").pipe(
  Command.withSubcommands([tokenCreate, tokenList, tokenRevoke]),
);

const lontar = Command.make("lontar").pipe(
  Command.withSubcommands([
    migrate,
    createSpaceCommand,
    forgetSpaceCommand,
    recallCommand,
    exportCommand,
    tokenCommand,
  ]),
);

const cli = Command.run(lontar, { name: "lontar", version: "0.1.0" });

// Deviation from the brief (behavior-preserving fix, not D-numbered in the
// plan — same bug Task 13 found and fixed in src/main.ts): by default
// `NodeRuntime.runMain` patches the root fiber's logger set itself — swapping
// `Logger.defaultLogger` for the stdout-writing `Logger.prettyLoggerDefault`
// — BEFORE `Effect.provide(StderrLogger)` below ever runs. StderrLogger's
// `Logger.replace(Logger.defaultLogger, ...)` therefore finds nothing to
// remove, and the pretty logger survives on stdout alongside it. The CLI is
// the one place stdout is free for machine-readable command output, so both
// loggers active at once would interleave a pretty-printed cause dump (e.g.
// on an uncaught command failure) onto stdout. `disablePrettyLogger: true`
// skips that patch, leaving StderrLogger as the only logger our own layer
// graph installs — stdout stays exclusively for command output.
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
// For the CLI the stake is different from the server's: stdout here is the
// machine-readable command channel, so a cause dump landing on it corrupts
// whatever a caller is piping `lontar` into.
NodeRuntime.runMain(
  cli(process.argv).pipe(
    Effect.provide(DatabaseLive),
    Effect.provide(NodeContext.layer),
    Effect.provide(StderrLogger),
    Effect.tapErrorCause((cause) =>
      Cause.isInterruptedOnly(cause)
        ? Effect.void
        : Effect.sync(() => {
            process.stderr.write(`${renderFailure(cause)}\n`);
          }),
    ),
  ),
  { disablePrettyLogger: true, disableErrorReporting: true },
);
