import { DateTime, Either, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ForgetInputSchema, RememberFactInputSchema, ReviseFactInputSchema } from "./tools.js";

const decode = <A, I>(schema: Schema.Schema<A, I>, input: unknown) =>
  Schema.decodeUnknownEither(schema)(input);

describe("Timestamp wire schema", () => {
  it("decodes a well-formed instant to a DateTime.Utc", () => {
    const result = decode(RememberFactInputSchema, {
      statement: "backdated",
      valid_from: "2020-06-01T00:00:00Z",
    });
    expect(Either.isRight(result)).toBe(true);
    if (Either.isRight(result)) {
      expect(result.right.valid_from).toStrictEqual(DateTime.unsafeMake("2020-06-01T00:00:00Z"));
    }
  });

  it("CONTRACT: rejects a string of the right SHAPE that is not a real instant", () => {
    // The pattern alone admits this. Rejecting it HERE is what keeps the
    // downstream parse from throwing an uncatchable defect (deviation D8).
    const result = decode(RememberFactInputSchema, {
      statement: "impossible",
      valid_from: "2026-13-45T99:99:99Z",
    });
    expect(Either.isLeft(result)).toBe(true);
  });

  it("rejects a string that is not shaped like an instant at all", () => {
    const result = decode(RememberFactInputSchema, {
      statement: "vague",
      valid_from: "yesterday",
    });
    expect(Either.isLeft(result)).toBe(true);
  });

  it("encodes back to the ISO string the wire advertises", () => {
    const encoded = Schema.encodeSync(RememberFactInputSchema)({
      statement: "backdated",
      valid_from: DateTime.unsafeMake("2020-06-01T00:00:00Z"),
    });
    expect(encoded.valid_from).toBe("2020-06-01T00:00:00.000Z");
  });
});

describe("id wire schemas", () => {
  const wellFormed = "8f14e45f-ceea-467a-9f0c-1f2c3d4e5a6b";
  // 36 characters drawn only from hex and hyphen — accepted by the predecessor
  // pattern `^[0-9a-fA-F-]{36}$`, which is why it threw downstream instead of
  // failing at the edge.
  const hexAndHyphenButNotAUuid = "----------------------------------aa";

  it("accepts a well-formed uuid for revise_fact", () => {
    expect(Either.isRight(decode(ReviseFactInputSchema, { id: wellFormed, reason: "ended" }))).toBe(
      true,
    );
  });

  it("CONTRACT: rejects 36 characters of hex-and-hyphen that is not a uuid", () => {
    expect(
      Either.isLeft(
        decode(ReviseFactInputSchema, { id: hexAndHyphenButNotAUuid, reason: "ended" }),
      ),
    ).toBe(true);
    expect(
      Either.isLeft(decode(ForgetInputSchema, { kind: "fact", id: hexAndHyphenButNotAUuid })),
    ).toBe(true);
  });
});
