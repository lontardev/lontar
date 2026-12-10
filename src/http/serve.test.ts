import { HttpServerRequest } from "@effect/platform";
import { Cause, Effect, Exit, Option } from "effect";
import { describe, expect, it } from "vitest";
import { countWorkspaceHeaders, transportFactsOf } from "./serve.js";

describe("countWorkspaceHeaders", () => {
  it("counts every Lontar-Workspace entry in the raw header list", () => {
    expect(
      countWorkspaceHeaders([
        "Host",
        "x",
        "Lontar-Workspace",
        "/a",
        "Authorization",
        "Bearer t",
        "lontar-workspace",
        "/b",
      ]),
    ).toBe(2);
  });

  it("matches the name case-insensitively", () => {
    expect(countWorkspaceHeaders(["LONTAR-WORKSPACE", "/a", "Lontar-workspace", "/b"])).toBe(2);
  });

  it("returns 0 when the header is absent, or the list is empty", () => {
    expect(countWorkspaceHeaders(["Host", "x"])).toBe(0);
    expect(countWorkspaceHeaders([])).toBe(0);
  });

  it("reads names only, never a value that happens to spell the header", () => {
    expect(countWorkspaceHeaders(["X-Other", "lontar-workspace"])).toBe(0);
  });

  it("counts a dangling final name, so an odd-length list can only refuse more", () => {
    expect(countWorkspaceHeaders(["Lontar-Workspace", "/a", "lontar-workspace"])).toBe(2);
  });
});

describe("transportFactsOf", () => {
  it("CONTRACT: a source that is not a Node IncomingMessage halts as a defect, never counting 0", async () => {
    // fromWeb gives a request whose `source` is the Web Request itself: the
    // shape the Node server never supplies, so reaching it is a broken invariant.
    const request = HttpServerRequest.fromWeb(new Request("http://127.0.0.1/mcp"));
    const exit = await Effect.runPromiseExit(transportFactsOf(request));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.isNone(Cause.failureOption(exit.cause))).toBe(true);
      expect(Cause.isDie(exit.cause)).toBe(true);
    }
  });
});
