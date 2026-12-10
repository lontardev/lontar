import { Either, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { scopeAllows, TokenScope } from "./token-scope.js";

const accepts = (value: unknown): boolean =>
  Either.isRight(Schema.decodeUnknownEither(TokenScope)(value));

describe("TokenScope", () => {
  it("accepts exactly write and full", () => {
    expect(["write", "full"].map(accepts)).toEqual([true, true]);
    expect(["read", "admin", "Write", "", null].map(accepts)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("CONTRACT: write is below full, and each level allows itself", () => {
    expect([
      scopeAllows("write", "write"),
      scopeAllows("full", "write"),
      scopeAllows("full", "full"),
      scopeAllows("write", "full"),
    ]).toEqual([true, true, true, false]);
  });
});
