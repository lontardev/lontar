import { describe, expect, it } from "vitest";
import { renderRevoke, renderTokenList } from "./token.js";

const created = new Date("2026-10-14T01:00:00.000Z");

describe("renderTokenList", () => {
  it("says so when there are no tokens", () => {
    expect(renderTokenList([])).toBe("No tokens.");
  });

  it("shows each token's name, prefix, dates and status", () => {
    const text = renderTokenList([
      {
        name: "claude-code",
        prefix: "lontar_pat_AbCd",
        scope: "full",
        createdAt: created,
        lastUsedAt: null,
        revokedAt: null,
      },
      {
        name: "old-laptop",
        prefix: "lontar_pat_WxYz",
        scope: "write",
        createdAt: created,
        lastUsedAt: new Date("2026-10-14T02:00:00.000Z"),
        revokedAt: new Date("2026-10-14T03:00:00.000Z"),
      },
    ]);
    expect(text.split("\n")).toEqual([
      "claude-code  lontar_pat_AbCd…  full  created 2026-10-14T01:00:00.000Z  last used never  live",
      "old-laptop  lontar_pat_WxYz…  write  created 2026-10-14T01:00:00.000Z  last used 2026-10-14T02:00:00.000Z  revoked 2026-10-14T03:00:00.000Z",
    ]);
  });
});

describe("renderRevoke", () => {
  it("never lets a typo pass for a revocation", () => {
    expect(renderRevoke("claude-ai", true)).toBe('Revoked token "claude-ai".');
    expect(renderRevoke("claude-a1", false)).toBe(
      'No live token named "claude-a1"; nothing was revoked.',
    );
  });
});
