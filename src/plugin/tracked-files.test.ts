import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Guards over the whole tracked tree, because everything tracked is public. An
 * absolute home path names its author, and design documents and agent
 * instructions are kept outside the repository, linked into a checkout.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const FICTIONAL_USERS = new Set(["u", "alex"]);

const PRIVATE_PATHS = ["docs", "CLAUDE.md", "CLAUDE.local.md", ".claude", ".superpowers"];

const homePathOffenders = (text: string): string[] =>
  [...text.matchAll(/\/(?:home|Users)\/([A-Za-z0-9._-]+)/g)]
    .filter((match) => !FICTIONAL_USERS.has(match[1] ?? ""))
    .map((match) => match[0]);

const gitOutput = (args: string[]): string =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });

const gitStatus = (args: string[]): number | null => spawnSync("git", args, { cwd: ROOT }).status;

const offendersAcrossTrackedFiles = (): string[] =>
  gitOutput(["ls-files", "-z"])
    .split("\0")
    .filter((path) => path !== "")
    .flatMap((path) =>
      homePathOffenders(readFileSync(join(ROOT, path), "utf8")).map(
        (offender) => `${path}: ${offender}`,
      ),
    );

describe("tracked files", () => {
  it("every tracked file names only fictional home directories", () => {
    expect(offendersAcrossTrackedFiles()).toEqual([]);
  });

  it("CONTRACT: the guard catches a home path that is not a fictional one", () => {
    // Built at runtime, inputs and expectations alike: this file is tracked, so
    // the guard above reads it too.
    const real = ["", "home", "someone"].join("/");
    const mac = ["", "Users", "someone"].join("/");

    expect(
      homePathOffenders(`see ${real}/x and /home/u/codes and ${mac}/y and /Users/alex/z`),
    ).toEqual([real, mac]);
  });

  it("CONTRACT: the private paths stay ignored, even as symlinks, and untracked", () => {
    for (const path of PRIVATE_PATHS) {
      // Where the path is absent (CI's fresh checkout) or a symlink, --no-index
      // sees a non-directory, so the trailing-slash form `docs/` fails here.
      expect(gitStatus(["check-ignore", "--no-index", "-q", path]), path).toBe(0);
    }

    expect(gitOutput(["ls-files", "--", ...PRIVATE_PATHS])).toBe("");
  });
});
