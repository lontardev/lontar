import { DateTime, Either } from "effect";
import { InvalidTemporalRange } from "../errors/app-error.js";

/** The bi-temporal coordinates of a fact row, independent of how it is stored. */
export interface FactTimes {
  readonly validFrom: DateTime.Utc;
  readonly validTo: DateTime.Utc | null;
  readonly recordedAt: DateTime.Utc;
  readonly invalidatedAt: DateTime.Utc | null;
}

/**
 * A description of which facts a query wants, kept separate from SQL so the
 * decision logic is testable without a database.
 *
 * - `current`        — current belief about the current world
 * - `world`          — world state at `at`, per current belief
 * - `belief`         — belief held at `at`, INCLUDING since-corrected facts (the audit query)
 * - `worldAndBelief` — the full bi-temporal query spec section 6 promises when
 *   BOTH as_of and as_believed are supplied: what we believed at `asBelieved`
 *   about the world at `asOf`. It is the conjunction of the two above, not
 *   either one of them; collapsing it to one axis silently answers a different
 *   question than the caller asked.
 */
export type TemporalFilter =
  | { readonly _tag: "current" }
  | { readonly _tag: "world"; readonly at: DateTime.Utc }
  | { readonly _tag: "belief"; readonly at: DateTime.Utc }
  | {
      readonly _tag: "worldAndBelief";
      readonly asOf: DateTime.Utc;
      readonly asBelieved: DateTime.Utc;
    };

export const currentBelief = (): TemporalFilter => ({ _tag: "current" });

export const worldAt = (at: DateTime.Utc): TemporalFilter => ({ _tag: "world", at });

export const beliefAt = (at: DateTime.Utc): TemporalFilter => ({ _tag: "belief", at });

export const worldAndBeliefAt = (asOf: DateTime.Utc, asBelieved: DateTime.Utc): TemporalFilter => ({
  _tag: "worldAndBelief",
  asOf,
  asBelieved,
});

const lte = (a: DateTime.Utc, b: DateTime.Utc): boolean => DateTime.lessThanOrEqualTo(a, b);
const gt = (a: DateTime.Utc, b: DateTime.Utc): boolean => DateTime.greaterThan(a, b);

/**
 * The reference implementation of the FOUR temporal filters: the three
 * predicates in spec section 4, plus the `worldAndBelief` conjunction spec
 * section 6 specifies (section 4 does not describe that one -- do not go looking
 * for it there).
 *
 * The SQL in fact-store must agree with this function, and that agreement is now
 * enforced rather than asserted: the contract test "the SQL predicates agree with
 * domain/temporal.ts on every boundary" drives BOTH implementations over the same
 * rows, with query points landing exactly on valid_from, valid_to, recorded_at
 * and invalidated_at. Before it existed this function had no production caller at
 * all -- recallFacts hand-writes `temporalFor` -- so every boundary test here was
 * guarding code that never ran.
 */
export const matchesFilter = (filter: TemporalFilter, times: FactTimes): boolean => {
  switch (filter._tag) {
    case "current":
      return times.invalidatedAt === null && times.validTo === null;
    case "world":
      return (
        times.invalidatedAt === null &&
        lte(times.validFrom, filter.at) &&
        (times.validTo === null || gt(times.validTo, filter.at))
      );
    case "belief":
      return (
        lte(times.recordedAt, filter.at) &&
        (times.invalidatedAt === null || gt(times.invalidatedAt, filter.at))
      );
    case "worldAndBelief":
      // Deliberately NOT `matchesFilter(world) && matchesFilter(belief)`.
      // `world` carries `invalidatedAt === null`, which encodes "per CURRENT
      // belief" — the very default the belief axis exists to override. Keeping
      // it would hide a since-corrected fact exactly when the caller asked what
      // was believed BEFORE the correction, making as_believed inert whenever
      // as_of is also supplied. The world axis therefore contributes only its
      // world-time overlap; the belief axis owns the transaction-time visibility.
      return (
        lte(times.recordedAt, filter.asBelieved) &&
        (times.invalidatedAt === null || gt(times.invalidatedAt, filter.asBelieved)) &&
        lte(times.validFrom, filter.asOf) &&
        (times.validTo === null || gt(times.validTo, filter.asOf))
      );
  }
};

/** Mirrors the CHECK constraint `fact_valid_range`: valid_to IS NULL OR valid_to >= valid_from. */
export const validateRange = (
  validFrom: DateTime.Utc,
  validTo: DateTime.Utc | null,
): Either.Either<void, InvalidTemporalRange> =>
  validTo === null || lte(validFrom, validTo)
    ? Either.void
    : Either.left(
        new InvalidTemporalRange({
          validFrom: DateTime.formatIso(validFrom),
          validTo: DateTime.formatIso(validTo),
        }),
      );
