import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { xdgStateHome } from "../config/env.js";

/**
 * Where the client-capability record lands.
 *
 * XDG state, not the memory database. This is startup metadata ABOUT THE CLIENT,
 * not something the user asked lontar to remember, and `usage_event` — the only
 * other durable store — is deliberately counts-only, pinned by a contract test
 * that asserts its exact column set. Widening either one to hold diagnostic JSON
 * would trade a real design guarantee for a one-time answer.
 */
export const capabilitiesPath = (env: NodeJS.ProcessEnv): string =>
  join(xdgStateHome(env), "lontar", "client-capabilities.json");

export interface ClientRecord {
  readonly observedAt: string;
  readonly client: unknown;
  readonly capabilities: unknown;
}

export const buildRecord = (client: unknown, capabilities: unknown, now: Date): ClientRecord => ({
  observedAt: now.toISOString(),
  client,
  // `?? {}` rather than omitting the key: "the client declared nothing" and "we
  // never looked" are different answers to spec section 15 item 2, and an absent
  // field cannot tell them apart.
  capabilities: capabilities ?? {},
});

/**
 * Persist the record, or explain on stderr why it could not be written.
 *
 * Never throws. The MCP handshake has already succeeded by the time this runs,
 * so failing to write a diagnostic must not take the server down — but it must
 * not pass silently either, or a missing file reads as "the client declared
 * nothing" when it actually means "the write failed".
 */
export const persistRecord = (path: string, record: ClientRecord): boolean => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    return true;
  } catch (error) {
    process.stderr.write(
      `[lontar] could not persist client capabilities to ${path}: ${String(error)}\n`,
    );
    return false;
  }
};
