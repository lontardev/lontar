import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { backupStatus } from "../http/health.js";

/**
 * ops/lontar-backup against stub binaries: pg_dump, pg_restore, age and rclone
 * are replaced on PATH by scripts that record their calls and fake their work.
 * The property under test is ordering — nothing is uploaded unless the dump
 * checked out, and the stamp /healthz reads moves only after the upload.
 */
const script = fileURLToPath(new URL("../../ops/lontar-backup", import.meta.url));

type Stage = "pg_dump" | "pg_restore" | "age" | "rclone";

// Each stub checks the arguments it was called with and exits 64 on a
// mismatch. A check whose status the stub discards pins nothing: the call
// order would still hold for `rclone sync` or an `age` without the recipient.
const STUBS: Record<Stage, string> = {
  pg_dump:
    '[ "$1" = --format=custom ] && [ "$3" = "--dbname=$LONTAR_DATABASE_URL" ] || exit 64; printf "PGDMP-plaintext" >"${2#--file=}"',
  pg_restore: '[ "$1" = --file=/dev/null ] && [ -s "$2" ]',
  age: '[ "$1 $2 $3" = "--recipient $LONTAR_BACKUP_RECIPIENT --output" ] || exit 64; printf "AGE[" >"$4"; cat "$5" >>"$4"; printf "]" >>"$4"',
  // --config /dev/null is what keeps rclone out of the home directory under the
  // unit's ProtectHome=yes, so the flag must come first (a global flag after the
  // subcommand would still work in rclone, but the script must not drift to it).
  rclone:
    'echo "$*" >"$CALLS_LOG.rclone-args"; [ "$1 $2 $3" = "--config /dev/null copyto" ] && [[ "$5" == "$LONTAR_BACKUP_REMOTE"/lontar/* ]] || exit 64; dest="${5#*:}"; mkdir -p "$REMOTE_DIR/$(dirname "$dest")"; cp "$4" "$REMOTE_DIR/$dest"',
};

const OLD_STAMP = "2026-01-01T00:00:00Z\n";

interface Box {
  readonly bin: string;
  readonly tmp: string;
  readonly remote: string;
  readonly stamp: string;
  readonly calls: string;
}

const sandbox = (failing?: Stage): Box => {
  const root = mkdtempSync(join(tmpdir(), "lontar-backup-"));
  const box = {
    bin: join(root, "bin"),
    tmp: join(root, "tmp"),
    remote: join(root, "remote"),
    stamp: join(root, "last-backup"),
    calls: join(root, "calls.log"),
  };
  for (const dir of [box.bin, box.tmp, box.remote]) {
    mkdirSync(dir);
  }
  writeFileSync(box.stamp, OLD_STAMP);
  for (const [stage, body] of Object.entries(STUBS)) {
    const path = join(box.bin, stage);
    const action = stage === failing ? "exit 1" : body;
    writeFileSync(path, `#!/usr/bin/env bash\necho "${stage}" >>"$CALLS_LOG"\n${action}\n`);
    chmodSync(path, 0o755);
  }
  return box;
};

const run = (box: Box, env: Record<string, string> = {}) =>
  spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${box.bin}:${process.env["PATH"] ?? ""}`,
      TMPDIR: box.tmp,
      CALLS_LOG: box.calls,
      REMOTE_DIR: box.remote,
      LONTAR_DATABASE_URL: "postgresql://lontar@/lontar?host=/var/run/postgresql",
      LONTAR_BACKUP_RECIPIENT: "age1example",
      LONTAR_BACKUP_REMOTE: "r2:lontar-backups",
      LONTAR_BACKUP_STAMP_PATH: box.stamp,
      ...env,
    },
  });

const calls = (box: Box): string[] =>
  existsSync(box.calls) ? readFileSync(box.calls, "utf8").trim().split("\n") : [];

const uploads = (box: Box): string[] => {
  const dir = join(box.remote, "lontar-backups", "lontar");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("ops/lontar-backup", () => {
  it("uploads the encrypted dump under a dated name, then writes the stamp", () => {
    const box = sandbox();
    const before = Date.now();
    const result = run(box);

    expect(result.status).toBe(0);
    expect(calls(box)).toEqual(["pg_dump", "pg_restore", "age", "rclone"]);
    const [name] = uploads(box);
    expect(name).toMatch(/^\d{4}-\d{2}-\d{2}T\d{6}Z\.dump\.age$/);
    // What left the machine is the age output, never the plaintext dump.
    expect(readFileSync(join(box.remote, "lontar-backups", "lontar", name ?? ""), "utf8")).toBe(
      "AGE[PGDMP-plaintext]",
    );
    const stamp = readFileSync(box.stamp, "utf8").trim();
    expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(Date.parse(stamp)).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
    // Ask the shipped reader, not a re-derivation: it also enforces the
    // future-stamp rule the two lines above cannot see. The regex above still
    // pins the exact format the bash date emits.
    expect(backupStatus(stamp, new Date())).toBe("fresh");
    // The plaintext dump is gone.
    expect(readdirSync(box.tmp)).toEqual([]);
  });

  it.each([
    ["pg_dump", ["pg_dump"]],
    ["pg_restore", ["pg_dump", "pg_restore"]],
    ["age", ["pg_dump", "pg_restore", "age"]],
    ["rclone", ["pg_dump", "pg_restore", "age", "rclone"]],
  ] as const)("uploads nothing and keeps the old stamp when %s fails", (stage, expectedCalls) => {
    const box = sandbox(stage);
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(calls(box)).toEqual(expectedCalls);
    expect(uploads(box)).toEqual([]);
    expect(readFileSync(box.stamp, "utf8")).toBe(OLD_STAMP);
    expect(readdirSync(box.tmp)).toEqual([]);
  });

  // CONTRACT: rclone v1.60.1 uploads the object, then reads it back with a HEAD by
  // version id that R2 answers with 501 (finding F5). Attempt 2 finds the object and
  // succeeds, so the nightly run exits 0 only because rclone retries. With
  // `--retries 1` every night would exit non-zero after a good upload. The stub
  // pins the first five arguments, so only a trailing flag could reach this far.
  it("gives rclone no --retries flag, because F5's 501 is a read-back that only a retry survives", () => {
    const box = sandbox();
    const result = run(box);

    expect(result.status).toBe(0);
    const args = readFileSync(`${box.calls}.rclone-args`, "utf8").trim().split(" ");
    expect(args.some((arg) => arg.startsWith("--retries"))).toBe(false);
  });

  it.each(["LONTAR_BACKUP_RECIPIENT", "LONTAR_BACKUP_STAMP_PATH"])(
    "runs nothing when %s is empty",
    (variable) => {
      const box = sandbox();
      const result = run(box, { [variable]: "" });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${variable} is not set`);
      expect(calls(box)).toEqual([]);
      expect(readFileSync(box.stamp, "utf8")).toBe(OLD_STAMP);
    },
  );
});
