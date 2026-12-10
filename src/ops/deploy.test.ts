import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * ops/lontar-deploy against stub binaries: git, pnpm, node, systemctl, curl,
 * sleep, flock, runuser, tar, touch, rm and find are replaced on PATH, and every
 * root path is moved under a temp directory through LONTAR_DEPLOY_ROOT. The
 * runuser, flock, git, pnpm, node, systemctl and curl stubs stand in for the tool
 * and check their own arguments, and the sleep stub only records its own. tar,
 * touch, rm and find pass through to the real one. git, pnpm, node, tar, touch
 * and rm fail unless they came through runuser as `lontar`; systemctl and curl
 * fail if they did. The stubs cannot see sudo, systemd or the real symlink
 * semantics of a running service; the first real deploy is the end-to-end
 * proof (spec §5).
 */
const script = fileURLToPath(new URL("../../ops/lontar-deploy", import.meta.url));

const sha = (c: string): string => c.repeat(40);
const OLD = sha("a");
const RUNNING = sha("b");
const NEW = sha("c");
const BRANCH = sha("d");
// Merged into main from a side branch: an ancestor of main that main never was.
const SIDE = sha("5");
const SECRET_URL = "postgresql://lontar:s3cret-sentinel@/lontar";
// The file that says a release's build and migration finished.
const MARKER = ".lontar-release-complete";

const FETCH = "git fetch origin +refs/heads/main:refs/heads/main";
const LIST = "git rev-list --first-parent refs/heads/main";
// Every deploy of a well-formed sha starts with these: lock, fetch, on main?
const PREAMBLE = ["flock -n 9", FETCH, LIST];
// The root-installed file comparison of NEW.
const COMPARED = [
  `git ls-tree --name-only ${NEW} ops/systemd/`,
  `git show ${NEW}:ops/systemd/lontar-backup.service`,
  `git show ${NEW}:ops/systemd/lontar-backup.timer`,
  `git show ${NEW}:ops/systemd/lontar.service`,
  `git show ${NEW}:ops/Caddyfile`,
  `git show ${NEW}:ops/lontar-deploy`,
];
// The build, migration and restart of NEW.
const BUILT = [
  `git archive --format=tar ${NEW}`,
  "pnpm install --frozen-lockfile",
  "pnpm build",
  `node /srv/lontar-releases/${NEW}/dist/cli/main.js migrate`,
  `systemctl restart lontar -> /srv/lontar-releases/${NEW}`,
];

// The commit-side copy of every root-installed file. Each fixture commit holds
// these bytes unless a test overrides them.
const OPS_FILES: Readonly<Record<string, string>> = {
  "ops/systemd/lontar.service":
    "[Service]\nExecStart=/usr/bin/node /srv/lontar/dist/http/main.js\n",
  "ops/systemd/lontar-backup.service": "[Service]\nExecStart=/srv/lontar/ops/lontar-backup\n",
  "ops/systemd/lontar-backup.timer": "[Timer]\nOnCalendar=*-*-* 19:00:00\n",
  "ops/Caddyfile": "LONTAR_DOMAIN {\n\treverse_proxy 127.0.0.1:8787\n}\n",
  "ops/lontar-deploy": "#!/usr/bin/env bash\n# the installed deploy script\n",
};

// Where each one is installed on the droplet, under LONTAR_DEPLOY_ROOT.
const INSTALLED: Readonly<Record<string, string>> = {
  "ops/systemd/lontar.service": "/etc/systemd/system/lontar.service",
  "ops/systemd/lontar-backup.service": "/etc/systemd/system/lontar-backup.service",
  "ops/systemd/lontar-backup.timer": "/etc/systemd/system/lontar-backup.timer",
  "ops/Caddyfile": "/etc/caddy/Caddyfile",
  "ops/lontar-deploy": "/usr/local/sbin/lontar-deploy",
};

// The runbook installs the Caddyfile through `sed 's/LONTAR_DOMAIN/me.lontar.dev/'`.
const rendered = (path: string, body: string): string =>
  path === "ops/Caddyfile" ? body.replace("LONTAR_DOMAIN", "me.lontar.dev") : body;

// Who is calling: lontar comes through the runuser stub, root does not.
const LONTAR_CALLER = '[ "$RUNUSER_ACTIVE" = 1 ] || exit 65';
const ROOT_CALLER = '[ -z "$RUNUSER_ACTIVE" ] || exit 65';

// The real tool, for lontar only: root calling it fails the script.
const asLontarOnly = (tool: string): string =>
  `${LONTAR_CALLER}\nPATH="$REAL_PATH"\nexec ${tool} "$@"`;

const STUBS: Readonly<Record<string, string>> = {
  runuser: [
    '[ "$1 $2 $3" = "-u lontar --" ] || exit 64',
    // fd 9 holds the deploy lock; no child running as lontar may inherit it.
    "{ : >&9; } 2>/dev/null && exit 68",
    'shift 3; RUNUSER_ACTIVE=1 exec "$@"',
  ].join("\n"),
  flock: '[ "$*" = "-n 9" ] || exit 64; echo "flock $*" >>"$CALLS_LOG"; exit "${FLOCK_EXIT:-0}"',
  git: [
    '[ "$1" = -C ] && [ "$2" = "$LONTAR_DEPLOY_ROOT/srv/lontar-releases/repo.git" ] || exit 64',
    LONTAR_CALLER,
    "shift 2",
    'echo "git $*" >>"$CALLS_LOG"',
    'case "$1" in',
    '  fetch) [ "$*" = "fetch origin +refs/heads/main:refs/heads/main" ] || exit 64; [ "$FAIL_STAGE" = "git fetch" ] && exit 1; exit 0 ;;',
    // Like git, fails if its reader leaves early. A staged failure comes only
    // AFTER the whole list, so the script must read the exit status.
    '  rev-list) [ "$*" = "rev-list --first-parent refs/heads/main" ] || exit 64; cat "$FIXTURES/first-parents" || exit',
    '    [ "$FAIL_STAGE" = "git rev-list" ] && exit 1; exit 0 ;;',
    '  merge-base) [ "$2" = --is-ancestor ] || exit 64',
    '    [ -d "$FIXTURES/$3" ] || exit 128',
    '    [ "$4" = refs/heads/main ] || [ -d "$FIXTURES/$4" ] || exit 128',
    '    [ "$3" = "$4" ] || grep -qxF "$3 $4" "$ANCESTRY" ;;',
    '  ls-tree) [ "$2 $4" = "--name-only ops/systemd/" ] && [ -d "$FIXTURES/$3" ] || exit 64',
    // Byte order, like git's own ls-tree. Fails only AFTER a whole listing, so
    // the script must read the exit status, not the output.
    '    LC_ALL=C ls -1 "$FIXTURES/$3/ops/systemd" | sed "s#^#ops/systemd/#"',
    '    [ "$FAIL_STAGE" = "git ls-tree" ] && exit 1; exit 0 ;;',
    '  show) f="$FIXTURES/${2%%:*}/${2#*:}"; [ -f "$f" ] || exit 128; cat "$f" ;;',
    // Writes a whole, valid tar BEFORE failing, so only pipefail can catch it.
    '  archive) [ "$2" = --format=tar ] && [ -d "$FIXTURES/$3" ] || exit 64',
    '    tar -c -C "$FIXTURES/$3" .; [ "$FAIL_STAGE" = "git archive" ] && exit 1; exit 0 ;;',
    "  *) exit 64 ;;",
    "esac",
  ].join("\n"),
  pnpm: [
    LONTAR_CALLER,
    'echo "pnpm $*" >>"$CALLS_LOG"',
    '[ "$(dirname "$PWD")" = "$LONTAR_DEPLOY_ROOT/srv/lontar-releases" ] && [ -f package.json ] && [ "$(umask)" = 0022 ] || exit 66',
    '[ "$FAIL_STAGE" = "pnpm $1" ] && exit 1',
    'case "$*" in',
    '  "install --frozen-lockfile") mkdir -p node_modules ;;',
    "  build) mkdir -p dist/cli dist/http && : >dist/cli/main.js && : >dist/http/main.js ;;",
    "  *) exit 64 ;;",
    "esac",
  ].join("\n"),
  node: [
    LONTAR_CALLER,
    'echo "node ${1#"$LONTAR_DEPLOY_ROOT"} ${*:2}" >>"$CALLS_LOG"',
    'printf "%s" "${LC_ALL-unset}" >"$LONTAR_DEPLOY_ROOT/child-locale"',
    '[ "$#" = 2 ] && [ "$2" = migrate ] && [ -f "$1" ] && [[ "$1" == "$LONTAR_DEPLOY_ROOT"/srv/lontar-releases/*/dist/cli/main.js ]] || exit 64',
    // Proves /etc/lontar/env was loaded: run() never passes this variable.
    '[ "$LONTAR_DATABASE_URL" = "$SECRET_URL" ] || exit 67',
    '[ "$FAIL_STAGE" = node ] && exit 1',
    "exit 0",
  ].join("\n"),
  systemctl: [
    ROOT_CALLER,
    '[ "$*" = "restart lontar" ] || exit 64',
    't="$(readlink "$LONTAR_DEPLOY_ROOT/srv/lontar")"',
    'echo "systemctl $* -> ${t#"$LONTAR_DEPLOY_ROOT"}" >>"$CALLS_LOG"',
    '[ "$FAIL_STAGE" = systemctl ] && exit 1',
    "exit 0",
  ].join("\n"),
  curl: [
    ROOT_CALLER,
    // -w's argument holds a literal backslash-n, which curl turns into a newline.
    `[ "$#" = 6 ] && [ "$1 $2 $3 $4" = "-sS --max-time 2 -w" ] && [ "$5" = '\\n%{http_code}' ] && [ "$6" = http://127.0.0.1:8787/healthz ] || exit 64`,
    'echo curl >>"$CALLS_LOG"',
    // HEALTH holds one response per line; the last one repeats forever.
    'line="$(head -n 1 "$HEALTH")"',
    '[ "$(wc -l <"$HEALTH")" -gt 1 ] && sed -i 1d "$HEALTH"',
    // As curl -w prints it: the body, a newline, the status code. No body when refused.
    `if [ "\${line%% *}" = 000 ]; then printf '\\n000'; echo "curl: (7) Failed to connect" >&2; exit 7; fi`,
    `printf '%s\\n%s' "\${line#* }" "\${line%% *}"`,
  ].join("\n"),
  sleep: 'echo "sleep $*" >>"$CALLS_LOG"',
  // Release data is lontar's, and root deletes nothing.
  rm: [
    LONTAR_CALLER,
    '[ "$3" = "$FAIL_RM" ] && { echo "rm: cannot remove: Permission denied" >&2; exit 1; }',
    'PATH="$REAL_PATH"',
    'exec rm "$@"',
  ].join("\n"),
  // Prints a whole listing BEFORE failing, so the script must read the status.
  find: [
    'PATH="$REAL_PATH"',
    'find "$@" || exit',
    '[ "$FAIL_STAGE" = find ] && exit 1',
    "exit 0",
  ].join("\n"),
  tar: asLontarOnly("tar"),
  touch: asLontarOnly("touch"),
};

interface Box {
  readonly root: string;
  readonly calls: string;
  readonly fixtures: string;
  readonly ancestry: string;
  readonly health: string;
}

const releaseDir = (box: Box, s: string): string => join(box.root, "srv/lontar-releases", s);
const linkPath = (box: Box): string => join(box.root, "srv/lontar");
// The symlink's target with the sandbox prefix removed: "/srv/lontar-releases/<sha>".
const target = (box: Box): string => readlinkSync(linkPath(box)).slice(box.root.length);
const marker = (box: Box, s: string): string => join(releaseDir(box, s), MARKER);
const installedPath = (box: Box, path: string): string => join(box.root, INSTALLED[path] ?? "");

const writeFile = (path: string, body: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
};

// A fixture commit: package.json plus OPS_FILES, with per-path overrides
// (null removes the path from the commit).
const commit = (box: Box, s: string, overrides: Record<string, string | null> = {}): void => {
  writeFile(join(box.fixtures, s, "package.json"), "{}\n");
  for (const [path, body] of Object.entries({ ...OPS_FILES, ...overrides })) {
    if (body === null) {
      rmSync(join(box.fixtures, s, path), { force: true });
    } else {
      writeFile(join(box.fixtures, s, path), body);
    }
  }
};

// A release directory as an earlier deploy (or the cutover) left it.
const addRelease = (box: Box, s: string, opts: { complete: boolean; mtime: number }): void => {
  const dir = releaseDir(box, s);
  writeFile(join(dir, "package.json"), "{}\n");
  writeFile(join(dir, "dist/http/main.js"), "");
  if (opts.complete) {
    writeFile(marker(box, s), "");
  }
  utimesSync(dir, opts.mtime, opts.mtime);
};

// Three complete releases, all older than the running one (mtime 4000).
const addOldReleases = (box: Box): void => {
  addRelease(box, sha("1"), { complete: true, mtime: 1000 });
  addRelease(box, sha("2"), { complete: true, mtime: 2000 });
  addRelease(box, sha("3"), { complete: true, mtime: 3000 });
};

// Overwrite (or, with null, remove) the installed copy of a root-installed file.
const setInstalled = (box: Box, path: string, body: string | null): void => {
  const dest = installedPath(box, path);
  if (body === null) {
    rmSync(dest);
  } else {
    writeFile(dest, body);
  }
};

// Every sandbox root of the current test, removed after it.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** running: the sha /srv/lontar points at, or null for a box with no /srv/lontar yet. */
const sandbox = (running: string | null = RUNNING): Box => {
  const root = mkdtempSync(join(tmpdir(), "lontar-deploy-"));
  roots.push(root);
  const box: Box = {
    root,
    calls: join(root, "calls.log"),
    fixtures: join(root, "fixtures"),
    ancestry: join(root, "ancestry"),
    health: join(root, "health"),
  };
  for (const dir of ["bin", "run", "srv/lontar-releases/repo.git"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const [name, body] of Object.entries(STUBS)) {
    writeFile(join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(root, "bin", name), 0o755);
  }
  writeFile(join(root, "etc/lontar/env"), `LONTAR_DATABASE_URL='${SECRET_URL}'\n`);
  for (const s of [OLD, RUNNING, NEW, BRANCH, SIDE]) {
    commit(box, s);
  }
  // OLD, RUNNING and NEW are main's first-parent line, in that order. SIDE is an
  // ancestor of main off that line, and BRANCH is not on main at all.
  writeFile(join(box.fixtures, "first-parents"), `${[NEW, RUNNING, OLD].join("\n")}\n`);
  const pairs = [
    [OLD, "refs/heads/main"],
    [RUNNING, "refs/heads/main"],
    [NEW, "refs/heads/main"],
    [SIDE, "refs/heads/main"],
    [OLD, RUNNING],
    [OLD, NEW],
    [RUNNING, NEW],
  ];
  writeFileSync(box.ancestry, pairs.map((p) => p.join(" ")).join("\n") + "\n");
  for (const [path, body] of Object.entries(OPS_FILES)) {
    writeFile(installedPath(box, path), rendered(path, body));
  }
  writeFileSync(box.health, '200 {"database":"ok","backup":"fresh"}\n');
  if (running !== null) {
    addRelease(box, running, { complete: true, mtime: 4000 });
    symlinkSync(releaseDir(box, running), linkPath(box));
  }
  return box;
};

// Started under a tighter umask than the build needs, so the script has to set
// its own.
const run = (box: Box, args: readonly string[] = [NEW], env: Record<string, string> = {}) =>
  spawnSync("bash", ["-c", 'umask 077; exec bash "$@"', "_", script, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${join(box.root, "bin")}:${process.env["PATH"] ?? ""}`,
      REAL_PATH: process.env["PATH"] ?? "",
      LONTAR_DEPLOY_ROOT: box.root,
      CALLS_LOG: box.calls,
      FIXTURES: box.fixtures,
      ANCESTRY: box.ancestry,
      HEALTH: box.health,
      SECRET_URL,
      ...env,
    },
  });

const calls = (box: Box): string[] =>
  existsSync(box.calls) ? readFileSync(box.calls, "utf8").trim().split("\n") : [];

// The calls starting with any of the prefixes, in the order they were made.
const ran = (box: Box, ...prefixes: readonly string[]): string[] =>
  calls(box).filter((call) => prefixes.some((prefix) => call.startsWith(prefix)));

const lastLine = (text: string): string | undefined => text.trimEnd().split("\n").at(-1);

const output = (result: { readonly stdout: string; readonly stderr: string }): string =>
  `${result.stdout}${result.stderr}`;

describe("ops/lontar-deploy: refusals before any build (§4.5 steps 1–3)", () => {
  it.each([
    ["no argument", []],
    ["an empty argument (ssh with no command)", [""]],
    ["a short sha", [NEW.slice(1)]],
    ["a long sha", [`${NEW}0`]],
    ["an uppercase sha", [NEW.toUpperCase()]],
    ["a shell expansion", ["$(touch pwned)"]],
    ["two arguments", [NEW, NEW]],
  ])("refuses %s before running any command", (_label, args) => {
    const box = sandbox();
    const result = run(box, args);

    expect(result.status).not.toBe(0);
    // The whole output, exactly: the rejected argument is never echoed.
    expect(result.stderr).toBe(
      "lontar-deploy: refused: argument is not a commit sha (40 lowercase hex characters)\n",
    );
    expect(result.stdout).toBe("");
    expect(calls(box)).toEqual([]);
  });

  it("fails at once when another deploy holds the lock", () => {
    const box = sandbox();
    const result = run(box, [NEW], { FLOCK_EXIT: "1" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("another deploy is running");
    expect(calls(box)).toEqual(["flock -n 9"]);
  });

  it("refuses a pre-cutover box where /srv/lontar is a directory", () => {
    const box = sandbox(null);
    mkdirSync(linkPath(box));
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("/srv/lontar is not a symlink");
    expect(calls(box)).toEqual(["flock -n 9"]);
  });

  it("refuses a /srv/lontar that does not point at a release directory", () => {
    const box = sandbox(null);
    const elsewhere = join(box.root, "srv/lontar-releases/not-a-release");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, linkPath(box));
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("/srv/lontar does not point at a release directory");
    expect(calls(box)).toEqual(["flock -n 9"]);
  });

  it.each([
    ["a commit on a branch", BRANCH],
    ["a commit the fetch never brought", sha("e")],
    ["a commit merged into main from a side branch", SIDE],
  ])("refuses %s as off main's first-parent line", (_label, s) => {
    const box = sandbox();
    const result = run(box, [s]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toBe(`lontar-deploy: refused: ${s} is not on main's first-parent line\n`);
    expect(calls(box)).toEqual(PREAMBLE);
    expect(target(box)).toBe(`/srv/lontar-releases/${RUNNING}`);
  });

  it("stops when the fetch fails", () => {
    const box = sandbox();
    const result = run(box, [NEW], { FAIL_STAGE: "git fetch" });

    expect(result.status).not.toBe(0);
    expect(calls(box)).toEqual(["flock -n 9", FETCH]);
  });

  it("stops when main cannot be listed, even after a whole listing", () => {
    const box = sandbox();
    const result = run(box, [NEW], { FAIL_STAGE: "git rev-list" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toBe("lontar-deploy: cannot list main's first-parent line\n");
    expect(calls(box)).toEqual(PREAMBLE);
  });

  // `rev-list | grep -q` under pipefail would refuse here: grep leaves at the
  // first match, and rev-list dies of SIGPIPE with most of the list unwritten.
  it("accepts the newest commit of a history far longer than a pipe buffer", () => {
    const box = sandbox();
    const older = Array.from({ length: 20_000 }, () => OLD);
    writeFile(join(box.fixtures, "first-parents"), `${[NEW, ...older].join("\n")}\n`);

    expect(run(box).status).toBe(0);
  });

  it("accepts a commit on main, fetching as lontar first", () => {
    const box = sandbox();
    const result = run(box);

    expect(result.status).toBe(0);
    expect(calls(box).slice(0, 3)).toEqual(PREAMBLE);
    expect(existsSync(join(box.root, "run/lontar-deploy.lock"))).toBe(true);
  });
});

describe("ops/lontar-deploy: root-installed files (§4.5 step 4)", () => {
  it("lets a forward deploy through when every installed copy matches", () => {
    const box = sandbox();
    const result = run(box);

    expect(result.status).toBe(0);
    const rollbackCheck = `git merge-base --is-ancestor ${NEW} ${RUNNING}`;
    expect(ran(box, rollbackCheck, "git ls-tree", "git show")).toEqual([
      rollbackCheck,
      ...COMPARED,
    ]);
  });

  it("CONTRACT: deploys forward onto history unrelated to the running release", () => {
    // The move to the public repository (publication plan, Task 10): the droplet's
    // bare clone is re-pointed, so the running commit's object stays and is simply
    // not an ancestor. A fresh clone would lack it, and git would exit 128: see
    // "fails when the running release cannot be compared".
    const box = sandbox();
    const LAUNCH = sha("e");
    commit(box, LAUNCH);
    writeFileSync(join(box.fixtures, "first-parents"), `${LAUNCH}\n`);
    writeFileSync(box.ancestry, `${LAUNCH} refs/heads/main\n`);
    const result = run(box, [LAUNCH]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("rolling back");
    expect(ran(box, "git merge-base")).toEqual([
      `git merge-base --is-ancestor ${LAUNCH} ${RUNNING}`,
    ]);
    expect(ran(box, "git archive")).toEqual([`git archive --format=tar ${LAUNCH}`]);
    expect(target(box)).toBe(`/srv/lontar-releases/${LAUNCH}`);
  });

  it.each(Object.keys(INSTALLED))(
    "stops a forward deploy when %s differs from its installed copy",
    (path) => {
      const box = sandbox();
      setInstalled(box, path, "edited on the box\n");
      const result = run(box);

      expect(result.status).not.toBe(0);
      // The whole output, exactly: the prefix on every line and the arrow form.
      expect(result.stderr).toBe(
        "lontar-deploy: root-installed files differ from this commit; install them by hand (docs/ops/personal-server.md, Deploy), then re-run the deploy job:\n" +
          `lontar-deploy:   ${path} -> ${installedPath(box, path)}\n`,
      );
      expect(ran(box, "git archive")).toEqual([]);
    },
  );

  it("stops when an installed copy is missing", () => {
    const box = sandbox();
    setInstalled(box, "ops/systemd/lontar-backup.timer", null);
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("/etc/systemd/system/lontar-backup.timer");
  });

  it("stops when the commit adds a unit the box does not have", () => {
    const box = sandbox();
    commit(box, NEW, { "ops/systemd/lontar-extra.service": "[Service]\n" });
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("/etc/systemd/system/lontar-extra.service");
  });

  it("compares the Caddyfile after substituting the domain", () => {
    const box = sandbox();
    setInstalled(box, "ops/Caddyfile", OPS_FILES["ops/Caddyfile"] ?? "");
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("/etc/caddy/Caddyfile");
  });

  it("refuses a re-run of the running commit while a file still differs", () => {
    const box = sandbox();
    setInstalled(box, "ops/systemd/lontar.service", "edited on the box\n");
    const result = run(box, [RUNNING]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("/etc/systemd/system/lontar.service");
    expect(calls(box)).not.toContain(`git merge-base --is-ancestor ${RUNNING} ${RUNNING}`);
  });

  it("warns and continues on a rollback past a change, including to a commit with no deploy script", () => {
    const box = sandbox();
    commit(box, OLD, { "ops/lontar-deploy": null });
    setInstalled(box, "ops/systemd/lontar.service", "a newer unit\n");
    const result = run(box, [OLD]);

    expect(result.status).toBe(0);
    // The whole output, exactly: the prefix on every line and the arrow form.
    expect(result.stderr).toBe(
      "lontar-deploy: warning: rolling back past root-installed file changes; continuing:\n" +
        `lontar-deploy:   ops/systemd/lontar.service -> ${box.root}/etc/systemd/system/lontar.service\n` +
        `lontar-deploy:   ops/lontar-deploy -> ${box.root}/usr/local/sbin/lontar-deploy\n`,
    );
  });

  it("checks a first install without a rollback comparison", () => {
    const box = sandbox(null);
    const result = run(box);

    expect(result.status).toBe(0);
    expect(calls(box).slice(3, 9)).toEqual(COMPARED);
  });

  it("stops when ops/systemd/ cannot be listed, before comparing anything", () => {
    const box = sandbox();
    const result = run(box, [NEW], { FAIL_STAGE: "git ls-tree" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toBe(`lontar-deploy: cannot list ops/systemd/ in ${NEW}\n`);
    expect(ran(box, "git show")).toEqual([]);
  });

  it("fails when the running release cannot be compared", () => {
    const box = sandbox(sha("f"));
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("cannot compare");
    expect(ran(box, "git ls-tree")).toEqual([]);
  });
});

describe("ops/lontar-deploy: build, migrate, swap, restart (§4.5 steps 5–7)", () => {
  it("builds the new release as lontar, migrates it, then swaps and restarts", () => {
    const box = sandbox();
    const result = run(box);

    expect(result.status).toBe(0);
    expect(ran(box, "git archive", "pnpm ", "node ", "systemctl ")).toEqual(BUILT);
    expect(target(box)).toBe(`/srv/lontar-releases/${NEW}`);
    expect(existsSync(marker(box, NEW))).toBe(true);
    // The swap renamed a temporary link over /srv/lontar and left nothing behind.
    expect(existsSync(`${linkPath(box)}.new`)).toBe(false);
  });

  const BUILD_FAILED = `lontar-deploy: building ${NEW} failed; nothing was swapped`;
  const MIGRATE_FAILED = `lontar-deploy: migrating with ${NEW} failed; nothing was swapped`;

  it.each([
    ["git archive", BUILD_FAILED],
    ["pnpm install", BUILD_FAILED],
    ["pnpm build", BUILD_FAILED],
    ["node", MIGRATE_FAILED],
  ])("swaps nothing and restarts nothing when %s fails, and says so last", (stage, message) => {
    const box = sandbox();
    const result = run(box, [NEW], { FAIL_STAGE: stage });

    expect(result.status).not.toBe(0);
    expect(lastLine(result.stderr)).toBe(message);
    expect(target(box)).toBe(`/srv/lontar-releases/${RUNNING}`);
    expect(ran(box, "systemctl")).toEqual([]);
    expect(existsSync(marker(box, NEW))).toBe(false);
    // A failed archive never reaches pnpm, even though it wrote a whole tar.
    if (stage === "git archive") {
      expect(ran(box, "pnpm")).toEqual([]);
    }
  });

  it("names the new release and the one it replaced when the restart fails", () => {
    const box = sandbox();
    const result = run(box, [NEW], { FAIL_STAGE: "systemctl" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toBe(
      `lontar-deploy: restarting lontar failed; ${linkPath(box)} already points at ${releaseDir(box, NEW)}, replacing ${RUNNING}\n`,
    );
    expect(target(box)).toBe(`/srv/lontar-releases/${NEW}`);
    expect(calls(box)).not.toContain("curl");
  });

  it("does not take a marker tracked by the commit for a finished build", () => {
    const box = sandbox();
    commit(box, NEW, { [MARKER]: "" });
    const failed = run(box, [NEW], { FAIL_STAGE: "pnpm build" });

    expect(failed.status).not.toBe(0);
    expect(existsSync(marker(box, NEW))).toBe(false);
    // So the next deploy builds it again instead of swapping to it.
    expect(run(box).status).toBe(0);
    expect(calls(box).filter((c) => c === "pnpm build")).toHaveLength(2);
  });

  // The git stub writes a whole tar and then fails, so whatever tar extracted is
  // still there: nothing after the extraction has run.
  it("never extracts a marker tracked by the commit, even when the archive fails", () => {
    const box = sandbox();
    commit(box, NEW, { [MARKER]: "" });
    const failed = run(box, [NEW], { FAIL_STAGE: "git archive" });

    expect(failed.status).not.toBe(0);
    expect(existsSync(join(releaseDir(box, NEW), "package.json"))).toBe(true);
    expect(existsSync(marker(box, NEW))).toBe(false);
  });

  it("runs every child under LC_ALL=C when the caller sets no locale", () => {
    const box = sandbox();
    const result = run(box);

    expect(result.status).toBe(0);
    expect(readFileSync(join(box.root, "child-locale"), "utf8")).toBe("C");
  });

  it("rebuilds a half-built release from scratch", () => {
    const box = sandbox();
    addRelease(box, NEW, { complete: false, mtime: 5000 });
    writeFileSync(join(releaseDir(box, NEW), "left-by-a-failed-deploy"), "");
    const result = run(box);

    expect(result.status).toBe(0);
    expect(existsSync(join(releaseDir(box, NEW), "left-by-a-failed-deploy"))).toBe(false);
    expect(calls(box)).toContain("pnpm build");
  });

  it("reuses a complete kept release on a rollback, with no build and no migration", () => {
    const box = sandbox();
    addRelease(box, OLD, { complete: true, mtime: 1000 });
    const result = run(box, [OLD]);

    expect(result.status).toBe(0);
    expect(calls(box).filter((c) => /^(git archive|pnpm|node)/.test(c))).toEqual([]);
    expect(calls(box)).toContain(`systemctl restart lontar -> /srv/lontar-releases/${OLD}`);
    // Touched on going live, so retention counts it as recent (§4.4).
    expect(statSync(releaseDir(box, OLD)).mtimeMs).toBeGreaterThan(1000 * 1000);
  });

  it("never deletes the running release, even without its marker", () => {
    const box = sandbox();
    rmSync(marker(box, RUNNING));
    const result = run(box, [RUNNING]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("running release has no completion marker");
    expect(existsSync(join(releaseDir(box, RUNNING), "dist/http/main.js"))).toBe(true);
  });

  it("creates /srv/lontar on a first install", () => {
    const box = sandbox(null);
    const result = run(box);

    expect(result.status).toBe(0);
    expect(target(box)).toBe(`/srv/lontar-releases/${NEW}`);
    expect(result.stdout).toContain(`deployed ${NEW} (replaced none)`);
  });

  it("loads /etc/lontar/env for the migration without printing it", () => {
    for (const env of [{}, { FAIL_STAGE: "node" }]) {
      const box = sandbox();
      const result = run(box, [NEW], env);

      expect(calls(box)).toContain(`node /srv/lontar-releases/${NEW}/dist/cli/main.js migrate`);
      expect(output(result)).not.toContain("s3cret-sentinel");
    }
  });

  const envDoesNotLoad = (box: Box): string =>
    `lontar-deploy: ${box.root}/etc/lontar/env does not load in bash (missing, unreadable by lontar, or badly quoted); nothing was swapped\n`;

  it("names every cause when the env file is missing", () => {
    const box = sandbox();
    rmSync(join(box.root, "etc/lontar/env"));
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toBe(envDoesNotLoad(box));
    expect(target(box)).toBe(`/srv/lontar-releases/${RUNNING}`);
  });

  // The bad line sits between two good ones: the database URL still loads, and
  // the file's last line succeeds, so only stopping at the bad line catches it.
  const envWith = (box: Box, line: string): void => {
    writeFileSync(
      join(box.root, "etc/lontar/env"),
      `LONTAR_DATABASE_URL='${SECRET_URL}'\n${line}\nLONTAR_AFTER=1\n`,
    );
  };

  it.each([
    ["a syntax error", "LONTAR_EXTRA=x(s3cret-sentinel"],
    ["an unquoted space", "LONTAR_EXTRA=first s3cret-sentinel"],
    ["an unquoted semicolon", "LONTAR_EXTRA=first;s3cret-sentinel"],
  ])("stops before migrating, and prints no secret, when the env file has %s", (_label, line) => {
    const box = sandbox();
    envWith(box, line);
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(output(result)).not.toContain("s3cret-sentinel");
    // The whole output, exactly: no unprefixed line from bash.
    expect(result.stderr).toBe(envDoesNotLoad(box));
    expect(ran(box, "node")).toEqual([]);
    expect(ran(box, "systemctl")).toEqual([]);
    expect(target(box)).toBe(`/srv/lontar-releases/${RUNNING}`);
    expect(existsSync(marker(box, NEW))).toBe(false);
  });

  it("prints nothing an env line writes while loading without an error", () => {
    const box = sandbox();
    envWith(box, "LONTAR_EXTRA=first;echo s3cret-sentinel; echo s3cret-sentinel >&2");
    const result = run(box);

    expect(result.status).toBe(0);
    expect(output(result)).not.toContain("s3cret-sentinel");
  });
});

describe("ops/lontar-deploy: /healthz and retention (§4.5 steps 8–9)", () => {
  const setHealth = (box: Box, lines: readonly string[]): void => {
    writeFileSync(box.health, lines.join("\n") + "\n");
  };

  it("runs the whole chain in order and reports what it replaced", () => {
    const box = sandbox();
    const result = run(box);

    expect(result.status).toBe(0);
    expect(calls(box)).toEqual([
      ...PREAMBLE,
      `git merge-base --is-ancestor ${NEW} ${RUNNING}`,
      ...COMPARED,
      ...BUILT,
      "curl",
    ]);
    // The body on its own line, then what was deployed, last.
    expect(result.stdout.split("\n").slice(-3)).toEqual([
      '{"database":"ok","backup":"fresh"}',
      `deployed ${NEW} (replaced ${RUNNING})`,
      "",
    ]);
  });

  // The pointer a rollback needs: the success line never prints on this path.
  const healthFailed = (box: Box, code: string, previous: string): string =>
    `lontar-deploy: /healthz did not answer 200 (last: ${code}); ${linkPath(box)} already points at ${releaseDir(box, NEW)}, replacing ${previous}`;

  it("says a first install replaced nothing when /healthz fails", () => {
    const box = sandbox(null);
    setHealth(box, ["000"]);
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(lastLine(result.stderr)).toBe(healthFailed(box, "000", "none"));
  });

  it("keeps polling through refused connections while the service starts", () => {
    const box = sandbox();
    setHealth(box, ["000", "000", '200 {"database":"ok","backup":"fresh"}']);
    const result = run(box);

    expect(result.status).toBe(0);
    expect(calls(box).slice(-5)).toEqual(["curl", "sleep 2", "curl", "sleep 2", "curl"]);
  });

  it("fails after 15 tries when /healthz never answers 200, printing the last body", () => {
    const box = sandbox();
    setHealth(box, ['503 {"database":"ok","backup":"stale"}']);
    addRelease(box, sha("1"), { complete: true, mtime: 1000 });
    addRelease(box, sha("2"), { complete: true, mtime: 2000 });
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(lastLine(result.stderr)).toBe(healthFailed(box, "503", RUNNING));
    expect(output(result)).toContain('"backup":"stale"');
    expect(calls(box).filter((c) => c === "curl")).toHaveLength(15);
    expect(calls(box).filter((c) => c === "sleep 2")).toHaveLength(14);
    // The swap stands (no automatic rollback, §4.6) and nothing is pruned.
    expect(target(box)).toBe(`/srv/lontar-releases/${NEW}`);
    expect(existsSync(releaseDir(box, sha("1")))).toBe(true);
  });

  it("keeps the new release and the two newest complete ones, and deletes the rest", () => {
    const box = sandbox();
    addOldReleases(box);
    addRelease(box, sha("4"), { complete: false, mtime: 5000 });
    const result = run(box);

    expect(result.status).toBe(0);
    const kept = [NEW, RUNNING, sha("3")];
    const gone = [sha("1"), sha("2"), sha("4")];
    for (const s of kept) expect(existsSync(releaseDir(box, s))).toBe(true);
    for (const s of gone) expect(existsSync(releaseDir(box, s))).toBe(false);
    expect(existsSync(join(box.root, "srv/lontar-releases/repo.git"))).toBe(true);
  });

  it("keeps a rollback target even when it was the oldest release", () => {
    const box = sandbox();
    addRelease(box, OLD, { complete: true, mtime: 1000 });
    addRelease(box, sha("2"), { complete: true, mtime: 2000 });
    addRelease(box, sha("3"), { complete: true, mtime: 3000 });
    const result = run(box, [OLD]);

    expect(result.status).toBe(0);
    for (const s of [OLD, RUNNING, sha("3")]) expect(existsSync(releaseDir(box, s))).toBe(true);
    expect(existsSync(releaseDir(box, sha("2")))).toBe(false);
  });

  it("prints no earlier body when the last try is refused", () => {
    const box = sandbox();
    setHealth(box, ['503 {"database":"ok","backup":"stale"}', "000"]);
    const result = run(box);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${healthFailed(box, "000", RUNNING)}\n`);
    expect(result.stdout).not.toContain("stale");
  });

  it("warns and stays green when an old release cannot be deleted", () => {
    const box = sandbox();
    addOldReleases(box);
    // Incomplete and newest, so it is the first one the loop tries to delete.
    addRelease(box, sha("4"), { complete: false, mtime: 5000 });
    const stuck = releaseDir(box, sha("4"));
    const result = run(box, [NEW], { FAIL_RM: stuck });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`lontar-deploy: warning: could not delete ${stuck}\n`);
    expect(result.stdout).toContain(`deployed ${NEW} (replaced ${RUNNING})`);
    // The loop went on past the failure.
    expect(existsSync(releaseDir(box, sha("1")))).toBe(false);
    expect(existsSync(releaseDir(box, sha("2")))).toBe(false);
  });

  it("says the new release is live when old releases cannot be listed", () => {
    const box = sandbox();
    addRelease(box, sha("1"), { complete: false, mtime: 1000 });
    const result = run(box, [NEW], { FAIL_STAGE: "find" });

    expect(result.status).not.toBe(0);
    expect(lastLine(result.stderr)).toBe(
      `lontar-deploy: ${NEW} is live (replaced ${RUNNING}), but listing old releases under ${join(box.root, "srv/lontar-releases")} failed; nothing was pruned`,
    );
    expect(target(box)).toBe(`/srv/lontar-releases/${NEW}`);
    expect(existsSync(releaseDir(box, sha("1")))).toBe(true);
  });

  it("never deletes anything but a directory named by a full sha", () => {
    const box = sandbox();
    const releases = join(box.root, "srv/lontar-releases");
    const directories = ["notes", sha("1").slice(1), `${sha("1")}1`, `${sha("1")}.old`, sha("A")];
    for (const name of directories) mkdirSync(join(releases, name));
    writeFileSync(join(releases, sha("2")), "");
    symlinkSync(join(releases, "notes"), join(releases, sha("3")));
    const result = run(box);

    expect(result.status).toBe(0);
    expect(readdirSync(releases).sort()).toEqual(
      [...directories, sha("2"), sha("3"), RUNNING, NEW, "repo.git"].sort(),
    );
  });
});
