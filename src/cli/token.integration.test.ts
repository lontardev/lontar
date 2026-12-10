import { SqlClient } from "@effect/sql";
import { Console, Effect, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./migrate.js";
import { createTokenAndPrint } from "./token.js";
import { runDb } from "../test-helpers/db.js";

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
}, 60_000);

// The secret's shape — the same pattern `parseBearer` gates on, restated here
// rather than imported because token-store keeps it private. A captured line
// matching this whole-string shape IS the secret: generateToken is the only
// producer, and its value exists only in memory and in the log line. One
// source, two derivations: anchored for the stdout whole-line decode,
// unanchored for the stderr anywhere-in-the-string denial.
const SECRET_SHAPE = "lontar_pat_[A-Za-z0-9_-]{43}";
const SecretOnStdout = Schema.String.pipe(Schema.pattern(new RegExp(`^${SECRET_SHAPE}$`)));

// effect (3.22.2 at the time of writing) has no TestConsole among its Test*
// modules, so Console is captured by hand. Two mechanics matter for why this
// capture is trustworthy:
// 1. The accessors (Console.log, Console.error) read the Console service from
//    the default-services fiber-ref, not the ordinary Effect context — so a
//    plain Layer.succeed would never be consulted; the substitution goes
//    through Console.withConsole.
// 2. Every method that prints routes to the stream Node's console prints it
//    on: log, info, debug, dir, dirxml and table to stdout; error, warn and
//    trace to stderr. So the secret moving to, or ALSO appearing on, any of
//    them lands in the capture the contract checks.
const capturingConsole = (logs: Array<string>, errors: Array<string>): Console.Console => {
  const render = (args: ReadonlyArray<unknown>): string => args.map((arg) => String(arg)).join(" ");
  const to =
    (sink: Array<string>) =>
    (...args: ReadonlyArray<unknown>) =>
      Effect.sync(() => {
        sink.push(render(args));
      });
  return {
    [Console.TypeId]: Console.TypeId,
    assert: () => Effect.void,
    clear: Effect.void,
    count: () => Effect.void,
    countReset: () => Effect.void,
    debug: to(logs),
    dir: to(logs),
    dirxml: to(logs),
    error: to(errors),
    group: () => Effect.void,
    groupEnd: Effect.void,
    info: to(logs),
    log: to(logs),
    table: to(logs),
    time: () => Effect.void,
    timeEnd: () => Effect.void,
    timeLog: () => Effect.void,
    trace: to(errors),
    warn: to(errors),
    unsafe: {
      assert: () => undefined,
      clear: () => undefined,
      count: () => undefined,
      countReset: () => undefined,
      debug: () => undefined,
      dir: () => undefined,
      dirxml: () => undefined,
      error: () => undefined,
      group: () => undefined,
      groupCollapsed: () => undefined,
      groupEnd: () => undefined,
      info: () => undefined,
      log: () => undefined,
      table: () => undefined,
      time: () => undefined,
      timeEnd: () => undefined,
      timeLog: () => undefined,
      trace: () => undefined,
      warn: () => undefined,
    },
  };
};

describe("createTokenAndPrint", () => {
  it("CONTRACT: the secret goes only to stdout, the warning only to stderr", async () => {
    const logs: Array<string> = [];
    const errors: Array<string> = [];

    const live = await runDb(
      Effect.gen(function* () {
        yield* createTokenAndPrint("cli-contract", "write");
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: string }>`
          SELECT count(*) AS n FROM access_token
          WHERE name = 'cli-contract' AND revoked_at IS NULL
        `;
        return Number(rows[0]?.n ?? -1);
      }).pipe(Console.withConsole(capturingConsole(logs, errors))),
    );
    expect(live).toBe(1);

    // stdout is the redirectable credential channel: `> credentials` must hold
    // the secret ALONE — exactly one line, and the whole line is the secret, so
    // no label or trailing text can ride along and corrupt the file.
    expect(logs).toHaveLength(1);
    const secret = Schema.decodeUnknownSync(SecretOnStdout)(logs[0]);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Created token "cli-contract"');
    expect(errors[0]).toContain('Created token "cli-contract" (scope: write).');
    expect(errors[0]).toContain("shown once and cannot be recovered");
    expect(errors[0]).toContain("lontar token revoke cli-contract");

    // The cross-channel denials are what the split is for: stderr must never
    // carry the secret — not its exact value, nor even a token-shaped string —
    // and stdout must never carry the warning that would pollute the
    // redirected credential file.
    expect(errors.join("\n")).not.toContain(secret);
    expect(errors.join("\n")).not.toMatch(new RegExp(SECRET_SHAPE));
    expect(logs.join("\n")).not.toContain(errors.join("\n"));
  });
});
