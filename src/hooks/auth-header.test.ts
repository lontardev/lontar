import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("../../hooks/auth-header", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "lontar-auth-header-"));
const TOKEN = `lontar_pat_${"a1_-".repeat(10)}xyz`;

const credentialsWith = (name: string, content: string): string => {
  const path = join(root, name);
  writeFileSync(path, content);
  return path;
};

const SERVER = "https://memory.example";
/** Beside every credentials file above: the helper looks in the same directory. */
const serverFile = join(root, "server");
beforeEach(() => {
  writeFileSync(serverFile, `${SERVER}\n`);
});

/**
 * `target` is the address Claude Code says it will send the header to.
 * LONTAR_URL is always the clean `SERVER`, so a helper that fell back to it
 * would be caught.
 */
const run = (credentials: string, path = process.env["PATH"], target = `${SERVER}/mcp`) =>
  spawnSync("bash", [helper], {
    encoding: "utf8",
    env: {
      PATH: path,
      LONTAR_URL: SERVER,
      LONTAR_CREDENTIALS: credentials,
      CLAUDE_CODE_MCP_SERVER_URL: target,
    },
  });

const Headers = Schema.Struct({ Authorization: Schema.String });

describe("auth-header", () => {
  it("prints the Authorization header as JSON, from the credentials file", () => {
    const result = run(credentialsWith("ok", `${TOKEN}\n`));
    expect(result.status).toBe(0);
    expect(Schema.decodeUnknownSync(Headers)(JSON.parse(result.stdout))).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
  });

  it("fails loudly, printing no header, when the file is missing or holds no token", () => {
    for (const credentials of [
      join(root, "absent"),
      credentialsWith("empty", "\n"),
      credentialsWith("wrong", "Bearer something-else\n"),
    ]) {
      const result = run(credentials);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("lontar:");
    }
  });

  it.each([
    ["another host", "https://memory.example.evil/mcp"],
    ["the same host over http", "http://memory.example/mcp"],
    ["another port", "https://memory.example:8443/mcp"],
    ["the saved address as a user name", "https://memory.example@evil.example/mcp"],
    ["another path", "https://memory.example/other/mcp"],
    ["an address Claude Code redacted", "REDACTED/mcp"],
    ["no address at all", ""],
  ])("CONTRACT: refuses to print the token for %s", (_label, target) => {
    const result = run(credentialsWith("ok", `${TOKEN}\n`), undefined, target);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("lontar: token not sent");
    expect(result.stderr).not.toContain(TOKEN);
  });

  const WITH_PASSWORD = "https://someone:hunter2@memory.example";
  it.each([
    ["the same address to send to", `${WITH_PASSWORD}/mcp`],
    ["a clean address to send to", `${SERVER}/mcp`],
  ])(
    "CONTRACT: refuses, and shows no password, when the saved address holds one, with %s",
    (_label, target) => {
      writeFileSync(serverFile, `${WITH_PASSWORD}\n`);
      const result = run(credentialsWith("ok", `${TOKEN}\n`), undefined, target);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("lontar: token not sent");
      expect(result.stderr).not.toContain("hunter2");
      expect(result.stderr).not.toContain(TOKEN);
    },
  );

  it("CONTRACT: refuses, and shows no password, when only the address to send to holds one", () => {
    const result = run(credentialsWith("ok", `${TOKEN}\n`), undefined, `${WITH_PASSWORD}/mcp`);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain('holds an "@"');
    expect(result.stderr).not.toContain("hunter2");
  });

  it.each([
    ["a trailing slash in LONTAR_URL", `${SERVER}\n`, `${SERVER}//mcp`],
    ["a trailing slash in the saved address", `${SERVER}/\n`, `${SERVER}/mcp`],
    ["spaces around the saved address", `  ${SERVER}  \r\n\n`, `${SERVER}/mcp`],
  ])("accepts the saved server with %s", (_label, saved, target) => {
    writeFileSync(serverFile, saved);
    const result = run(credentialsWith("ok", `${TOKEN}\n`), undefined, target);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Bearer ${TOKEN}`);
  });

  it.each([
    ["is missing", undefined],
    ["is empty", "\n"],
  ])("CONTRACT: refuses to print the token when the server file %s", (_label, saved) => {
    const dir = mkdtempSync(join(tmpdir(), "lontar-auth-header-server-"));
    writeFileSync(join(dir, "credentials"), `${TOKEN}\n`);
    if (saved !== undefined) {
      writeFileSync(join(dir, "server"), saved);
    }
    // An empty target too: two empty addresses must not count as a match.
    for (const target of [`${SERVER}/mcp`, "/mcp", ""]) {
      const result = run(join(dir, "credentials"), undefined, target);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        `lontar: no server address is saved in ${join(dir, "server")}`,
      );
    }
  });

  it("needs nothing but bash, head and tr: no node, no jq", () => {
    const bin = mkdtempSync(join(tmpdir(), "lontar-auth-header-path-"));
    for (const name of ["bash", "head", "tr"]) {
      const target = execFileSync("bash", ["-c", `command -v ${name}`])
        .toString()
        .trim();
      symlinkSync(target, join(bin, name));
    }
    const result = run(credentialsWith("ok2", `${TOKEN}\n`), bin);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Bearer ${TOKEN}`);
  });
});
