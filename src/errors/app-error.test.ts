import { describe, expect, it } from "vitest";
import {
  DatabaseUnavailable,
  FactNotFound,
  InvalidTemporalRange,
  isRetryable,
  ScopeInsufficient,
  SpaceConfigUnreadable,
  SpaceNotConfigured,
  SpaceNotFound,
  SupersedeTargetInvalid,
  WorkspaceAmbiguous,
  WorkspaceHeaderInvalid,
} from "./app-error.js";

describe("app errors", () => {
  it("tags DatabaseUnavailable as retryable", () => {
    const err = new DatabaseUnavailable({ cause: new Error("ECONNREFUSED") });
    expect(err._tag).toBe("DatabaseUnavailable");
    expect(isRetryable(err)).toBe(true);
  });

  it("tags every fatal error as not retryable", () => {
    const fatals = [
      new SpaceNotConfigured({ cwd: "/tmp/unmapped" }),
      new SpaceNotFound({ id: "ghost" }),
      new SpaceConfigUnreadable({ path: "/tmp/config.toml", reason: "not-found" }),
      new WorkspaceAmbiguous({ first: "alpha", second: "beta" }),
      new FactNotFound({ id: "8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b" }),
      new SupersedeTargetInvalid({
        id: "8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b",
        reason: "cross-space",
      }),
      new InvalidTemporalRange({
        validFrom: "2026-02-01T00:00:00Z",
        validTo: "2026-01-01T00:00:00Z",
      }),
      new ScopeInsufficient({ tool: "forget", has: "write", needs: "full" }),
    ];
    for (const err of fatals) {
      expect(isRetryable(err)).toBe(false);
    }
  });

  it("carries the fields needed to diagnose a supersede rejection", () => {
    const err = new SupersedeTargetInvalid({ id: "abc", reason: "self-reference" });
    expect(err.reason).toBe("self-reference");
    expect(err.message).toContain("abc");
  });

  it("renders DatabaseUnavailable's message without leaking the raw cause", () => {
    const err = new DatabaseUnavailable({ cause: new Error("ECONNREFUSED") });
    expect(err.message).toBe("database unavailable");
  });

  it("renders SpaceNotConfigured's message with the offending cwd", () => {
    const err = new SpaceNotConfigured({ cwd: "/tmp/unmapped" });
    expect(err.message).toBe("no space configured for /tmp/unmapped and no default_space set");
  });

  // The path is the operator's own LONTAR_CONFIG_PATH. The message must not
  // borrow SpaceNotConfigured's "and no default_space set": the file was never read.
  it.each([
    ["not-found", "does not exist"],
    ["permission-denied", "may not read"],
    ["unreadable", "could not be read"],
  ] as const)("renders SpaceConfigUnreadable's %s message naming the path", (reason, phrase) => {
    const message = new SpaceConfigUnreadable({ path: "/etc/lontar/config.toml", reason }).message;
    expect(message).toContain("/etc/lontar/config.toml");
    expect(message).toContain(phrase);
    expect(message).not.toContain("default_space");
  });

  it("renders WorkspaceAmbiguous's message naming both spaces and the fix", () => {
    const err = new WorkspaceAmbiguous({ first: "alpha", second: "beta" });
    expect(err.message).toBe(
      'spaces "alpha" and "beta" claim this directory equally; make one path in the config more specific',
    );
  });

  // The model relays this text to the user, so each reason must say what to fix.
  it.each([
    ["unexpanded-variable", "unexpanded ${…} variable"],
    ["not-absolute", "not an absolute path"],
    ["not-normalized", "'.', '..' or '//' segments"],
    ["duplicated", "sent more than once"],
  ] as const)("renders WorkspaceHeaderInvalid's %s message", (reason, phrase) => {
    expect(new WorkspaceHeaderInvalid({ reason }).message).toContain(phrase);
  });

  it("renders SpaceNotFound's message naming the id and that nothing was done", () => {
    expect(new SpaceNotFound({ id: "ghost" }).message).toBe(
      'no space "ghost" exists; nothing was done',
    );
  });

  it("renders FactNotFound's message with the missing id", () => {
    const err = new FactNotFound({ id: "8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b" });
    expect(err.message).toBe("no fact with id 8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b");
  });

  it("renders InvalidTemporalRange's message naming both bounds", () => {
    const err = new InvalidTemporalRange({
      validFrom: "2026-02-01T00:00:00Z",
      validTo: "2026-01-01T00:00:00Z",
    });
    expect(err.message).toBe(
      "valid_to 2026-01-01T00:00:00Z precedes valid_from 2026-02-01T00:00:00Z",
    );
  });

  it("renders ScopeInsufficient naming only the tool and the two levels", () => {
    expect(new ScopeInsufficient({ tool: "forget", has: "write", needs: "full" }).message).toBe(
      "This token's scope (write) does not allow forget, which needs full; nothing was done. Ask the user to do this from a client whose token has full scope.",
    );
  });
});
