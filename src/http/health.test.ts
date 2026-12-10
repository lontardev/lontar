import { describe, expect, it } from "vitest";
import { BACKUP_MAX_AGE_MS, BACKUP_MAX_FUTURE_MS, backupStatus } from "./health.js";

const now = new Date("2026-10-14T12:00:00.000Z");
const ago = (ms: number): string => new Date(now.getTime() - ms).toISOString();

describe("backupStatus", () => {
  it("is fresh up to and including 36 hours, stale one millisecond later", () => {
    expect(backupStatus(ago(BACKUP_MAX_AGE_MS), now)).toBe("fresh");
    expect(backupStatus(ago(BACKUP_MAX_AGE_MS + 1), now)).toBe("stale");
  });

  it("reads the stamp's trailing newline as part of a valid file", () => {
    expect(backupStatus(`${ago(1000)}\n`, now)).toBe("fresh");
  });

  it("tells a missing stamp from an unreadable one", () => {
    expect(backupStatus(null, now)).toBe("missing");
    expect(backupStatus("not a date", now)).toBe("unreadable");
  });

  it("CONTRACT: a stamp from the future is unreadable, never fresh forever", () => {
    // `now - at` goes negative for a future stamp, which once read as fresh: a
    // bad write such as 2099-01-01 kept /healthz green with no backup running.
    expect(backupStatus(ago(-BACKUP_MAX_FUTURE_MS), now)).toBe("fresh");
    expect(backupStatus(ago(-BACKUP_MAX_FUTURE_MS - 1), now)).toBe("unreadable");
    expect(backupStatus("2099-01-01T00:00:00Z", now)).toBe("unreadable");
  });
});
