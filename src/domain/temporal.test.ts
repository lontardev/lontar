import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  beliefAt,
  currentBelief,
  matchesFilter,
  validateRange,
  worldAndBeliefAt,
  worldAt,
} from "./temporal.js";

const t = (iso: string): DateTime.Utc => DateTime.unsafeMake(iso);

const row = (o: {
  validFrom: string;
  validTo?: string | null;
  recordedAt: string;
  invalidatedAt?: string | null;
}) => ({
  validFrom: t(o.validFrom),
  validTo: o.validTo == null ? null : t(o.validTo),
  recordedAt: t(o.recordedAt),
  invalidatedAt: o.invalidatedAt == null ? null : t(o.invalidatedAt),
});

const live = row({ validFrom: "2026-01-01T00:00:00Z", recordedAt: "2026-01-01T00:00:00Z" });

const ended = row({
  validFrom: "2026-01-01T00:00:00Z",
  validTo: "2026-03-01T00:00:00Z",
  recordedAt: "2026-01-01T00:00:00Z",
});

const corrected = row({
  validFrom: "2026-01-01T00:00:00Z",
  recordedAt: "2026-01-01T00:00:00Z",
  invalidatedAt: "2026-06-01T00:00:00Z",
});

describe("currentBelief", () => {
  it("keeps a live fact", () => {
    expect(matchesFilter(currentBelief(), live)).toBe(true);
  });

  it("drops a fact that stopped being true", () => {
    expect(matchesFilter(currentBelief(), ended)).toBe(false);
  });

  it("drops a fact we were wrong about", () => {
    expect(matchesFilter(currentBelief(), corrected)).toBe(false);
  });
});

describe("worldAt", () => {
  it("includes a fact that was still true at t", () => {
    expect(matchesFilter(worldAt(t("2026-02-01T00:00:00Z")), ended)).toBe(true);
  });

  it("excludes it once valid_to has passed", () => {
    expect(matchesFilter(worldAt(t("2026-04-01T00:00:00Z")), ended)).toBe(false);
  });

  it("treats valid_to as exclusive at the boundary", () => {
    expect(matchesFilter(worldAt(t("2026-03-01T00:00:00Z")), ended)).toBe(false);
  });

  it("treats valid_from as inclusive at the boundary", () => {
    expect(matchesFilter(worldAt(t("2026-01-01T00:00:00Z")), ended)).toBe(true);
  });

  it("still excludes a corrected fact — world time does not resurrect a wrong record", () => {
    expect(matchesFilter(worldAt(t("2026-02-01T00:00:00Z")), corrected)).toBe(false);
  });
});

describe("beliefAt — the audit query", () => {
  it("INCLUDES a since-corrected fact when asked what we believed before the correction", () => {
    expect(matchesFilter(beliefAt(t("2026-03-01T00:00:00Z")), corrected)).toBe(true);
  });

  it("excludes it once the correction had been recorded", () => {
    expect(matchesFilter(beliefAt(t("2026-07-01T00:00:00Z")), corrected)).toBe(false);
  });

  it("excludes a fact recorded after t", () => {
    const late = row({ validFrom: "2026-08-01T00:00:00Z", recordedAt: "2026-08-01T00:00:00Z" });
    expect(matchesFilter(beliefAt(t("2026-07-01T00:00:00Z")), late)).toBe(false);
  });
});

describe("worldAndBeliefAt — the full bi-temporal query", () => {
  // Recorded 1 Jan as covering the world from 1 Jan; corrected on 1 June.
  const factCorrectedInJune = corrected;

  it("CONTRACT: applies BOTH axes, not whichever was supplied last", () => {
    // On 1 March we still believed this, and we believed it covered 1 Feb.
    // A belief-only filter would also say true, so the discriminating cases
    // are the two below, where the axes disagree.
    expect(
      matchesFilter(
        worldAndBeliefAt(t("2026-02-01T00:00:00Z"), t("2026-03-01T00:00:00Z")),
        factCorrectedInJune,
      ),
    ).toBe(true);
  });

  it("excludes a fact whose WORLD window misses as_of, though belief holds", () => {
    // belief at 1 March: yes. world at 2025-06-01: valid_from is 1 Jan 2026.
    // A belief-only filter — what the chained ternary collapsed to — says true.
    expect(
      matchesFilter(
        worldAndBeliefAt(t("2025-06-01T00:00:00Z"), t("2026-03-01T00:00:00Z")),
        factCorrectedInJune,
      ),
    ).toBe(false);
  });

  it("excludes a fact whose BELIEF window misses as_believed, though world holds", () => {
    // world at 1 Feb: yes. belief at 1 July: the correction had landed.
    expect(
      matchesFilter(
        worldAndBeliefAt(t("2026-02-01T00:00:00Z"), t("2026-07-01T00:00:00Z")),
        factCorrectedInJune,
      ),
    ).toBe(false);
  });

  it("does NOT inherit worldAt's current-belief clause — a corrected fact stays auditable", () => {
    // worldAt alone excludes `corrected` outright (invalidated_at is set). If
    // the conjunction were literally worldAt AND beliefAt, as_believed would be
    // inert whenever as_of was also supplied, and this would be false.
    expect(matchesFilter(worldAt(t("2026-02-01T00:00:00Z")), factCorrectedInJune)).toBe(false);
    expect(
      matchesFilter(
        worldAndBeliefAt(t("2026-02-01T00:00:00Z"), t("2026-05-01T00:00:00Z")),
        factCorrectedInJune,
      ),
    ).toBe(true);
  });

  it("treats valid_from as inclusive and valid_to as exclusive on the world axis", () => {
    const at = t("2026-03-01T00:00:00Z");
    expect(matchesFilter(worldAndBeliefAt(t("2026-01-01T00:00:00Z"), at), ended)).toBe(true);
    expect(matchesFilter(worldAndBeliefAt(t("2026-03-01T00:00:00Z"), at), ended)).toBe(false);
  });

  it("treats recorded_at as inclusive and invalidated_at as exclusive on the belief axis", () => {
    const asOf = t("2026-02-01T00:00:00Z");
    expect(
      matchesFilter(worldAndBeliefAt(asOf, t("2026-01-01T00:00:00Z")), factCorrectedInJune),
    ).toBe(true);
    expect(
      matchesFilter(worldAndBeliefAt(asOf, t("2025-12-31T23:59:59Z")), factCorrectedInJune),
    ).toBe(false);
    expect(
      matchesFilter(worldAndBeliefAt(asOf, t("2026-06-01T00:00:00Z")), factCorrectedInJune),
    ).toBe(false);
  });

  it("keeps a live fact when both axes are satisfied", () => {
    expect(
      matchesFilter(worldAndBeliefAt(t("2026-02-01T00:00:00Z"), t("2026-02-01T00:00:00Z")), live),
    ).toBe(true);
  });
});

describe("validateRange", () => {
  it("accepts an open-ended range", () => {
    expect(validateRange(t("2026-01-01T00:00:00Z"), null)._tag).toBe("Right");
  });

  it("accepts valid_to equal to valid_from", () => {
    const at = t("2026-01-01T00:00:00Z");
    expect(validateRange(at, at)._tag).toBe("Right");
  });

  it("rejects valid_to before valid_from", () => {
    const result = validateRange(t("2026-02-01T00:00:00Z"), t("2026-01-01T00:00:00Z"));
    expect(result._tag).toBe("Left");
  });
});
