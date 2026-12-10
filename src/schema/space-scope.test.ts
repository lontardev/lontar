import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { SpaceId } from "./ids.js";
import { canRead, readList, unsafeMakeSpaceScope, writeSpace } from "./space-scope.js";

const spaceId = (s: string): SpaceId => Schema.decodeUnknownSync(SpaceId)(s);

describe("SpaceId", () => {
  it("accepts a lowercase kebab id", () => {
    expect(spaceId("work-globex")).toBe("work-globex");
  });

  it("rejects ids the database CHECK would reject", () => {
    for (const bad of ["Work", "work_globex", "-work", "work-", "9work", ""]) {
      expect(() => spaceId(bad)).toThrow();
    }
  });
});

describe("SpaceScope", () => {
  it("always includes the write space in the read list", () => {
    const scope = unsafeMakeSpaceScope(spaceId("work-globex"), [spaceId("personal")]);
    expect(writeSpace(scope)).toBe("work-globex");
    expect([...readList(scope)].sort()).toEqual(["personal", "work-globex"]);
  });

  it("de-duplicates a read space that repeats the write space", () => {
    const scope = unsafeMakeSpaceScope(spaceId("personal"), [spaceId("personal")]);
    expect(readList(scope)).toEqual(["personal"]);
  });

  it("answers canRead for widened and non-widened spaces", () => {
    const scope = unsafeMakeSpaceScope(spaceId("work-globex"), [spaceId("personal")]);
    expect(canRead(scope, spaceId("personal"))).toBe(true);
    expect(canRead(scope, spaceId("work-globex"))).toBe(true);
    expect(canRead(scope, spaceId("work-other"))).toBe(false);
  });
});
