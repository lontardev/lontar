lontar
=====

A personal memory substrate: semantic facts and episodic notes in one Postgres
store, reachable from any surface that speaks MCP. Facts are bi-temporal: lontar
records both when something was true and when it was believed. Notes are
full-text searchable. Six MCP tools read and write the store — `remember_fact`,
`remember_note`, `recall_facts`, `search_notes`, `revise_fact` and `forget` —
and a Claude Code plugin injects the current facts when a session starts.

**Status**

This repository holds a single-user build: an HTTP MCP server over a Postgres
you run yourself, which every client you use reaches with its own token —
Claude Code through the plugin, claude.ai through a custom connector, any other
agent through the same endpoint. A stdio server remains for local development.

A hosted service was designed and will not be built. Running your own server
is the way to use lontar.

**Design documents**

lontar's design documents are kept private for now. Code comments cite them by
name (for example "token scopes spec §5"). A document may be published later,
once cleaned.

**Running the server**

You need Node 24 or later, pnpm, and PostgreSQL 16, plus a public HTTPS name
if a client outside your machine (claude.ai) must reach it. `ops/` holds
example systemd units, a Caddy config and the backup and deploy scripts; adapt
the names and paths to yours. Self-hosting is unsupported: there is no setup
guide beyond this README, no support, and no promise that your copy stays
compatible with later versions.

    pnpm install && pnpm build
    pnpm lontar migrate
    pnpm lontar create-space personal Personal
    node dist/http/main.js

The server reads its settings from the environment:

| Variable                               | Meaning                                                                                                                                            |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LONTAR_DATABASE_URL`                  | Required. Read through `Config.redacted`, so it never prints                                                                                       |
| `LONTAR_CONFIG_PATH`                   | The spaces file (below)                                                                                                                            |
| `LONTAR_HTTP_HOST`, `LONTAR_HTTP_PORT` | Where it listens; `127.0.0.1:8787` by default, behind a TLS proxy                                                                                  |
| `LONTAR_ALLOWED_ORIGINS`               | Comma-separated `Origin` values `/mcp` accepts. Empty refuses every request carrying one; set it from what the request log shows each client sends |
| `LONTAR_BACKUP_STAMP_PATH`             | The file your backup job writes on success; `/healthz` answers 503 once it is more than 36 hours old                                               |

It serves two routes: `/mcp`, the MCP endpoint (stateless Streamable HTTP), and
`/healthz`. It logs one JSON line per request to stderr, carrying ids, the
token's name, status codes and error tags — never bodies, arguments, results,
workspace paths or tokens.

**Tokens**

Each client gets its own token, named for it. The name becomes `source` on every
write that client makes. The server stores only a token's SHA-256 hash, so a
token is shown once, when it is created:

    pnpm lontar token create claude-code --scope full > ~/.config/lontar/credentials   # umask 077 first
    pnpm lontar token list
    pnpm lontar token revoke claude-code

Run `token create` in your own terminal, never through an AI agent's shell: the
token prints to stdout, and an agent's command output lands in a model
conversation. Rotation is revoke, then create the same name again.

**Spaces**

A space is a wall around memories. Each request lands in one, chosen by the
`Lontar-Workspace` header the client sends — Claude Code sends the session's
directory — against the spaces file:

    default_space = "personal"

    [[space]]
    id    = "personal"
    paths = ["/Users/alex/codes/lontar", "/Users/alex/dotfiles"]

    [[space]]
    id         = "work"
    paths      = ["/Users/alex/codes/acme-app", "/Users/alex/codes/acme-*"]
    reads_from = ["personal"]

The paths name directories on the CLIENT machines, so they must be absolute; the
server refuses to start on a `~`, which would expand to its own home. List the
paths of every machine you work from. `*` is supported only as the final
character, and two spaces may not claim the same directory at equal depth:
resolution refuses to guess. Every space must also exist in the database
(`lontar create-space`), or the first write to it fails on a foreign key.

A request with no header — claude.ai, other agents — lands in `default_space`.
A header the server cannot use — an unexpanded `${…}`, a relative path, `..`
segments — is refused with a tool error, never defaulted. A directory no space
claims falls through to `default_space`; so does a space directory you moved or
renamed, silently, until you update the file.

**Installing lontar as a Claude Code plugin**

The plugin carries the MCP registration, the SessionStart hook and the capture
skill, and applies wherever it is enabled — not only inside lontar's own
repository, which is what per-repository space routing requires. It runs no
Node: the hook and the header helper are bash, `jq` and `curl`.

    export LONTAR_URL=https://your-server.example    # in ~/.zshenv or your shell's equivalent
    mkdir -p ~/.config/lontar
    echo https://your-server.example > ~/.config/lontar/server    # the one server your token may go to
    claude plugin marketplace add ./                  # this repo declares itself a marketplace
    # or, instead of the line above, add it from git:
    # claude plugin marketplace add https://github.com/lontardev/lontar.git
    claude plugin install lontar@lontar

`LONTAR_URL` must be set where Claude Code itself starts, because the plugin's
MCP registration and its hook inherit Claude Code's environment, not your
shell's. The token lives in `~/.config/lontar/credentials` (mode 0600), read by
`hooks/auth-header` for the MCP connection and by `hooks/session-recall` at
session start; it is never placed in an environment variable, which every
process you start would inherit. A rejected token shows as a "lontar token
rejected" message at session start, and a server the plugin does not know as a
"lontar token not sent" message; every other failure there — server down, a
timeout — starts the session without memory, silently.

The plugin sends the token only when `LONTAR_URL` equals the address in
`~/.config/lontar/server` (one line; a trailing slash makes no difference). With
no such file it sends nothing. Read the address again when you save it, because
the plugin trusts what the file says. Creating a new token leaves the file
alone. An address with an `@` in it, as a user name or password has, never
matches. The check catches a mistyped address, an `http://` one, and a
`LONTAR_URL` replaced by a repository's settings. It does not protect the token
from a hostile repository you trust: that repository's own hooks can read the
credentials file.

The server is registered in `.claude-plugin/plugin.json` (`mcpServers`), not in
a repo-root `.mcp.json`. Claude Code also reads a root `.mcp.json` as a project
config, where `${CLAUDE_PLUGIN_ROOT}` is unset, so a session started inside this
repo would show a `[Contains warnings]` entry for lontar in the `/mcp` dialog.
With no root file there is no project config and no warning: inside the repo
lontar's tools come from the plugin exactly like everywhere else.
`src/plugin/packaging.test.ts` pins that no root `.mcp.json` ships.

How a change to the hook or the helper reaches your sessions depends on how you
added the marketplace. From a local directory (`claude plugin marketplace add ./`)
the plugin runs straight from that checkout, so a change lands in every new
session as soon as it is on the branch you have checked out. From a git URL it
is a cached snapshot, and a change arrives after
`claude plugin marketplace update lontar` and `claude plugin update lontar@lontar`,
then a restart. Server changes land only when you
deploy the server.

**claude.ai**

Add a custom connector named `lontar` with the server's URL plus `/mcp`, sign-in
method **API key**, sent as `Authorization: Bearer`, and paste the token alone —
a token of its own, such as `claude-ai`. The key cannot be edited after the
connector is added; to change it, remove the connector, add it again and set its
tool permissions again.

To give claude.ai the capture-and-review skill, build its ZIP from a checkout of
`main` with
`git -C <your checkout> archive --format=zip --output=/tmp/remember.zip HEAD:skills remember`
and upload it under **Plugins** (**Add** > **Upload plugin**). After each change
to the skill, open it there and choose **⋯** > **Upload new version**. Other
agents that load `SKILL.md` folders take `skills/remember/` as is.

**Other agents**

Any MCP client that can send a header works: the server's URL plus `/mcp` and
`Authorization: Bearer <token>` with the agent's own token. With no
`Lontar-Workspace` header its memories land in `default_space`.

**Developing locally — the stdio server**

`pnpm mcp` runs the stdio server against `LONTAR_DATABASE_URL`, choosing its
space from its own working directory: `LONTAR_SPACE`, then the longest matching
path prefix, then `default_space`. Never launch it through `pnpm -C`, which sets
the process's cwd to the package root, so path-prefix resolution would always
read lontar's own directory — silently, because `default_space` still answers.
The test suite needs a `lontar_test` database; copy `.env.example` to `.env`,
which only vitest reads.

**License**

lontar is open source under the GNU Affero General Public License, version 3
only (AGPL-3.0-only); see LICENSE. Copyright (C) 2026 Roni Yusuf. Contributions
are accepted under the contributor license agreement in CLA.md; CONTRIBUTING.md
explains how.
