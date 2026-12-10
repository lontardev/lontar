import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Schema } from "effect";
import { TokenName } from "../schema/ids.js";
import type { TokenScope } from "../schema/token-scope.js";
import { buildRecord, capabilitiesPath, persistRecord } from "./client-capabilities.js";

/** Writes from the local stdio server carry this source; the HTTP server uses the token's name. */
export const STDIO_SOURCE: TokenName = Schema.decodeUnknownSync(TokenName)("claude-code");

/**
 * No token exists over stdio: it is the author's own process with the author's
 * own database credentials (spec §6), so it grants `full`. Pinned by the stdio
 * CONTRACT test, since this file and main.ts are excluded from coverage.
 */
export const STDIO_TOKEN_SCOPE: TokenScope = "full";

/**
 * The local stdio transport, plus the one-off client-capabilities probe, which
 * belongs to stdio alone: a public HTTP server has no business writing a file
 * about whoever connects (spec §6).
 *
 * Excluded from coverage with src/main.ts: it is only reachable by spawning
 * the real binary (mcp/server.integration.test.ts).
 */
// eslint-disable-next-line @typescript-eslint/no-deprecated -- see makeServer in ./server.ts
export const connectStdio = (server: Server): Promise<void> => {
  server.oninitialized = () => {
    // Answers spec section 15 item 2 — does the client advertise MCP `roots`? —
    // on the first real connection.
    //
    // Written to a FILE as well as stderr, because stderr alone does not survive
    // the moment this fires. Claude Code captures a stdio server's stderr up to
    // "Successfully connected" and `oninitialized` runs immediately after that
    // boundary, so the line lands in a stream nobody is reading: verified absent
    // from every mcp-logs-<server> entry (2026-09-08, under the server's
    // pre-rename name) while the two startup [INFO] lines written moments earlier
    // are all present. Keeping only stderr made this question permanently
    // unanswerable through the client that prompted it.
    const capabilities = server.getClientCapabilities();
    process.stderr.write(`[lontar] client capabilities: ${JSON.stringify(capabilities ?? {})}\n`);
    persistRecord(
      capabilitiesPath(process.env),
      buildRecord(server.getClientVersion() ?? {}, capabilities, new Date()),
    );
  };
  return server.connect(new StdioServerTransport());
};
