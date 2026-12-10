import { describe, expect, it } from "vitest";
import { clientToolUseId, TOOL_USE_ID_KEY } from "./tool-use-id.js";

/** The shape Claude Code 2.1.323 sent in the live probe: `toolu_` plus 24 characters. */
const ID = "toolu_01A9xQ7bKcLmN3pR5sT8vW2y";

describe("clientToolUseId", () => {
  it("reads the id Claude Code sends in _meta", () => {
    expect(clientToolUseId({ "claudecode/toolUseId": ID })).toBe(ID);
  });

  it("is undefined when there is no _meta or no id", () => {
    expect(clientToolUseId(undefined)).toBeUndefined();
    expect(clientToolUseId({})).toBeUndefined();
    expect(clientToolUseId({ "lontar/sessionStart": true })).toBeUndefined();
  });

  it("CONTRACT: anything but a short id of letters, digits, _ and - reads as absent", () => {
    for (const value of [
      42,
      null,
      "",
      "toolu_01 9",
      "toolu_01\n",
      "toolu_01;drop",
      "../toolu",
      "x".repeat(129),
    ]) {
      expect(clientToolUseId({ "claudecode/toolUseId": value })).toBeUndefined();
    }
    expect(clientToolUseId({ "claudecode/toolUseId": "x".repeat(128) })).toBe("x".repeat(128));
  });

  it("names the key Claude Code sends", () => {
    expect(TOOL_USE_ID_KEY).toBe("claudecode/toolUseId");
  });
});
