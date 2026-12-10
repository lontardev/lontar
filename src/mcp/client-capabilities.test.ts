import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildRecord, capabilitiesPath, persistRecord } from "./client-capabilities.js";

describe("capabilitiesPath", () => {
  it("prefers XDG_STATE_HOME", () => {
    expect(capabilitiesPath({ XDG_STATE_HOME: "/xdg", HOME: "/home/u" })).toBe(
      "/xdg/lontar/client-capabilities.json",
    );
  });

  it("falls back to ~/.local/state when XDG_STATE_HOME is unset", () => {
    expect(capabilitiesPath({ HOME: "/home/u" })).toBe(
      "/home/u/.local/state/lontar/client-capabilities.json",
    );
  });
});

describe("buildRecord", () => {
  it("CONTRACT: records an absent capabilities object as {}, not as a missing key", () => {
    // "the client declared nothing" and "we never looked" are different answers
    // to spec section 15 item 2; an omitted field cannot distinguish them.
    const record = buildRecord({ name: "c" }, undefined, new Date("2026-03-01T00:00:00Z"));
    expect(record.capabilities).toEqual({});
    expect(Object.keys(record)).toContain("capabilities");
  });

  it("preserves the declared capabilities verbatim", () => {
    const caps = { roots: { listChanged: true } };
    expect(buildRecord({ name: "c" }, caps, new Date()).capabilities).toEqual(caps);
  });
});

describe("persistRecord", () => {
  it("writes the record where a later session can read it", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lontar-caps-")), "nested", "caps.json");
    const record = buildRecord({ name: "claude-code" }, { roots: {} }, new Date());

    expect(persistRecord(path, record)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(record);
  });

  it("CONTRACT: reports a failed write on stderr rather than throwing or passing silently", () => {
    // The handshake has already succeeded, so this must not kill the server. But
    // a silent failure would leave a missing file that reads as "the client
    // declared nothing" when it means "the write failed".
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // A path whose parent is a FILE, so mkdirSync cannot create it.
    const file = join(mkdtempSync(join(tmpdir(), "lontar-caps-")), "blocker");
    persistRecord(file, buildRecord({}, {}, new Date()));

    const ok = persistRecord(join(file, "child", "caps.json"), buildRecord({}, {}, new Date()));

    expect(ok).toBe(false);
    expect(String(stderr.mock.calls.at(-1)?.[0])).toContain(
      "could not persist client capabilities",
    );
    vi.restoreAllMocks();
  });
});
