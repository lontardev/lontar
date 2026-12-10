import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SqlClient } from "@effect/sql";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { writeFileSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../cli/migrate.js";
import { runDb, TestDbLayer } from "../test-helpers/db.js";

const configDir = join(tmpdir(), "lontar-e2e");
const configPath = join(configDir, "config.toml");

let client: Client;

beforeAll(async () => {
  await Effect.runPromise(runMigrations);
  await runDb(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO space (id, label) VALUES ('personal','Personal')`;
    }),
  );

  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    configPath,
    `default_space = "personal"\n\n[[space]]\nid = "personal"\npaths = []\n`,
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
      fileURLToPath(new URL("../main.ts", import.meta.url)),
    ],
    stderr: "pipe",
    env: {
      ...process.env,
      LONTAR_CONFIG_PATH: configPath,
      LONTAR_SPACE: "personal",
      LONTAR_DATABASE_URL: process.env["LONTAR_TEST_DATABASE_URL"] ?? "",
    },
  });

  client = new Client({ name: "lontar-e2e", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
}, 120_000);

afterAll(async () => {
  // Deviation from the brief (behavior-preserving fix, not D-numbered in the
  // plan): `client` is typed `Client` (not `Client | undefined`) and is
  // always assigned synchronously in beforeAll before the `await
  // client.connect(...)` that could fail, so the optional chain here is
  // unreachable per the declared type — eslint's no-unnecessary-condition
  // flags it.
  await client.close();
});

describe("lontar stdio server", () => {
  it("identifies itself as lontar in the initialize handshake", () => {
    expect(client.getServerVersion()?.name).toBe("lontar");
  });

  it("CONTRACT: the stdio server grants full scope: all six tools, forget included, despite logging to stderr", async () => {
    // If any log line reached stdout, the JSON-RPC stream would have
    // desynchronized and this call would never resolve.
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "forget",
      "recall_facts",
      "remember_fact",
      "remember_note",
      "revise_fact",
      "search_notes",
    ]);
  });

  it("round-trips a fact through remember and recall", async () => {
    await client.callTool({
      name: "remember_fact",
      arguments: { statement: "lontar stores memory in Postgres" },
    });

    const recalled = await client.callTool({ name: "recall_facts", arguments: {} });
    const text = (recalled.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("lontar stores memory in Postgres");
    // Provenance must be visible so a wrong fact is traceable.
    // Pinned to the stdio constant: makeServer takes the source from its caller.
    expect(text).toContain("source=claude-code)");
  });

  it("returns a TOOL error, not a protocol error, for invalid arguments", async () => {
    const result = await client.callTool({
      name: "remember_fact",
      arguments: { statement: "" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text.toLowerCase()).toContain("invalid");
  });

  it("returns a TOOL error for a calendrically impossible timestamp", async () => {
    // The wire pattern only proves SHAPE. If the instant is parsed downstream by
    // a throwing helper instead, this arrives as an uncatchable defect and the
    // SDK answers -32603 Internal error — callTool then REJECTS rather than
    // resolving with isError, so this assertion is the D8 anchor.
    const result = await client.callTool({
      name: "remember_fact",
      arguments: { statement: "impossible date", valid_from: "2026-13-45T99:99:99Z" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text.toLowerCase()).toContain("invalid");
  });

  it("returns a TOOL error for a 36-character string that is not a UUID", async () => {
    const result = await client.callTool({
      name: "revise_fact",
      arguments: { id: "----------------------------------aa", reason: "ended" },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text.toLowerCase()).toContain("invalid");
  });

  it("returns a tool error for an unknown tool name", async () => {
    const result = await client.callTool({ name: "no_such_tool", arguments: {} });
    expect(result.isError).toBe(true);
  });

  it("records a usage_event for each read but none for writes", async () => {
    // Deviation from the brief (behavior-preserving fix, not D-numbered in the
    // plan): `runDb` truncates every table (including usage_event) as a
    // clean-slate precondition before running its program, per its own doc
    // comment. Using it here — AFTER the writes above whose side effects this
    // assertion inspects — would wipe usage_event before the SELECT ever ran,
    // so the assertion could never observe a row. Provide TestDbLayer
    // directly instead, without the truncate.
    const counts = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ tool: string; n: string }>`
            SELECT tool, count(*) AS n FROM usage_event GROUP BY tool
          `;
          return rows.map((r) => `${r.tool}=${r.n}`);
        }),
        TestDbLayer,
      ),
    );
    // recall_facts ran at least once above; remember_fact must NOT be logged.
    expect(counts.join(",")).toContain("recall_facts=");
    expect(counts.join(",")).not.toContain("remember_fact=");
  });
  it("CONTRACT: a layer-build failure reports to stderr and leaves stdout byte-empty", async () => {
    // stdout IS the JSON-RPC channel. runMain's failure reporting runs OUTSIDE
    // the effect we hand it, so the StderrLogger this program provides is already
    // popped by the time that reporting logs — a DatabaseLive build failure would
    // report through Logger.defaultLogger, which is console.log, which is stdout.
    // `disablePrettyLogger` does NOT close this path: it suppresses the pretty
    // logger patch, a different half of the same corruption bug. This test drives
    // the real binary with LONTAR_DATABASE_URL absent, the failure a user hits on
    // day one. The assertion below names the full variable: LONTAR_DATABASE_URL
    // CONTAINS "DATABASE_URL" as a substring, so a bare-substring assert would pass
    // on either spelling — the substring direction is load-bearing here.
    // Typed as ProcessEnv: spreading process.env into an object literal drops its
    // index signature, so `delete env["LONTAR_DATABASE_URL"]` would not typecheck.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      LONTAR_CONFIG_PATH: configPath,
      LONTAR_SPACE: "personal",
    };
    delete env["LONTAR_DATABASE_URL"];

    const result = await new Promise<{ code: number | null; out: string; err: string }>(
      (resolve) => {
        const child = spawn(
          process.execPath,
          [
            fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
            fileURLToPath(new URL("../main.ts", import.meta.url)),
          ],
          { env, stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.stderr.on("data", (d: Buffer) => (err += d.toString()));
        child.on("close", (code) => {
          resolve({ code, out, err });
        });
      },
    );

    expect(result.out).toBe("");
    expect(result.err).toContain("LONTAR_DATABASE_URL");
    expect(result.code).not.toBe(0);
  }, 60_000);
});
