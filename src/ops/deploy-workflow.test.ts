import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The invariants spec §4.2 places on the tag workflow. Read as text: no YAML
 * parser is a dependency, so every gate is pinned as the whole block it lives
 * in. A loosened `if`, a dropped `exit 1` or a moved `needs:` changes the block
 * and fails here, where a single-token check would still pass.
 */
const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

const header = `on:
  push:
    tags: ["deploy-*"]

permissions:
  contents: read

jobs:
`;

const formatGate = `          if [[ ! "$GITHUB_REF_NAME" =~ ^deploy-[0-9]{8}-[1-9][0-9]*$ ]]; then
            echo "::error::$GITHUB_REF_NAME is not deploy-YYYYMMDD-N"
            exit 1
          fi
`;

const firstParentGate = `          sha="$(git rev-parse "$GITHUB_REF^{commit}")"
          if ! git rev-list --first-parent origin/main | grep -xF "$sha" >/dev/null; then
            echo "::error::$sha is not on main's first-parent line; only commits main itself held deploy"
            exit 1
          fi
          echo "sha=$sha" >>"$GITHUB_OUTPUT"
`;

// A tag can be moved, so the one action beside the key is named by its commit.
// persist-credentials keeps the job's token out of the checkout's git config.
const checkoutStep =
  /^ {6}- uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+\n {8}with:\n {10}fetch-depth: 0\n {10}persist-credentials: false\n/m;

// The keepalives end a session whose droplet stopped answering, long before the
// job's timeout.
const sshCommand = `          ssh -i "$RUNNER_TEMP/deploy_key" -o IdentitiesOnly=yes \\
            -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$RUNNER_TEMP/known_hosts" \\
            -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=4 \\
            deploy@me.lontar.dev "$SHA"
`;

describe(".github/workflows/deploy.yml", () => {
  const deploy = read(".github/workflows/deploy.yml");

  it("runs on deploy-* tag pushes only, with read-only token permissions", () => {
    expect(deploy).toContain(header);
    expect(deploy.match(/^permissions:/gm)).toHaveLength(1);
    expect(deploy).not.toContain("workflow_dispatch");
  });

  it("refuses every tag name but deploy-YYYYMMDD-N", () => {
    const source = /=~ (\^deploy-\S+\$) \]\]/.exec(deploy)?.[1] ?? "";
    const format = new RegExp(source);
    for (const ok of ["deploy-20261202-1", "deploy-20261202-2", "deploy-20261202-10"]) {
      expect(format.test(ok)).toBe(true);
    }
    for (const bad of [
      "deploy-20261202-0",
      "deploy-20261202-01",
      "deploy-2026120-1",
      "deploy-20261202-1x",
      "v1.0.0",
    ]) {
      expect(format.test(bad)).toBe(false);
    }
  });

  it("fails the run, before any key is read, on a tag outside the format", () => {
    expect(deploy).toContain(formatGate);
  });

  it("deploys only a commit on main's first-parent line, and fails the run otherwise", () => {
    expect(deploy).toContain(firstParentGate);
    expect(deploy).toContain("fetch-depth: 0");
  });

  it("hands the key to no third-party action", () => {
    const uses = [...deploy.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses).toEqual([
      "./.github/workflows/ci.yml",
      expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/),
    ]);
  });

  it("pins the checkout to a commit and leaves no token in its git config", () => {
    expect(deploy).toMatch(checkoutStep);
  });

  it("runs the deploy only after validate passes", () => {
    expect(deploy.match(/needs:/g)).toHaveLength(1);
    expect(deploy).toContain("    needs: validate\n");
  });

  it("reads the key once, inside the production environment", () => {
    expect(deploy.match(/environment: production/g)).toHaveLength(1);
    expect(deploy.match(/secrets\./g)).toHaveLength(1);
    expect(deploy).not.toContain("secrets: inherit");
  });

  it("interpolates expressions only through env entries, never inside run", () => {
    const exprLines = deploy.split("\n").filter((line) => line.includes("${{"));
    expect(exprLines).toHaveLength(3);
    for (const line of exprLines) {
      expect(line).toMatch(/^ {10}[A-Z_]+: \$\{\{ [\w.]+ \}\}$/);
    }
  });

  it("runs the forced command over one ssh call that pins the host key, never prompts and gives up on a silent droplet", () => {
    expect(deploy).toContain(sshCommand);
  });

  it("never cancels a deploy in flight", () => {
    expect(deploy).toContain(
      "    concurrency:\n      group: deploy\n      cancel-in-progress: false\n",
    );
  });
});

describe(".github/workflows/ci.yml", () => {
  it("can be called by deploy.yml and keeps the job id the ruleset requires", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/^ {2}workflow_call:$/m);
    expect(ci).toMatch(/^ {2}check:$/m);
  });
});
