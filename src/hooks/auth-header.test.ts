import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("../../hooks/auth-header", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "lontar-auth-header-"));
const TOKEN = `lontar_pat_${"a1_-".repeat(10)}xyz`;

const credentialsWith = (name: string, content: string): string => {
  const path = join(root, name);
  writeFileSync(path, content);
  return path;
};

const run = (credentials: string, path = process.env["PATH"]) =>
  spawnSync("bash", [helper], {
    encoding: "utf8",
    env: { PATH: path, LONTAR_CREDENTIALS: credentials },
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
