import type { SpaceId } from "./ids.js";

/**
 * The set of spaces this process may write to (exactly one) and read from.
 *
 * A class with a `#private` field, NOT an interface keyed by a declared
 * `unique symbol`. Both forms reject a bare object literal, but only the private
 * field is genuinely nominal — TypeScript reproduces a `unique symbol`-keyed
 * property through object spread, so under the previous interface form
 *
 *     const widen = (s: SpaceScope, all: readonly SpaceId[]): SpaceScope =>
 *       ({ ...s, read: all });
 *
 * compiled clean: no cast, no restricted import, nothing that reads as a bypass,
 * and it minted a scope that reads every space in the database. Verified against
 * the compiler, not assumed.
 *
 * The read list is held in `#read` and surfaced through a getter rather than as
 * a public field. That is what makes the private member load-bearing instead of
 * a marker: it supplies the nominality AND it means a spread copies neither the
 * field (private) nor the getter (prototype, non-enumerable), so `{ ...scope }`
 * is missing `read` entirely and fails for two independent reasons.
 *
 * The class itself is deliberately NOT exported — only the type alias and the
 * factory below are. That keeps `new` unreachable from outside this module and
 * keeps the one mintable name, `unsafeMakeSpaceScope`, importable (and therefore
 * lint-restrictable) rather than hidden behind a static member that
 * `no-restricted-imports` could not see.
 */
class SpaceScopeImpl {
  readonly #read: readonly SpaceId[];

  constructor(
    readonly write: SpaceId,
    read: readonly SpaceId[],
  ) {
    this.#read = read;
  }

  get read(): readonly SpaceId[] {
    return this.#read;
  }
}

export type SpaceScope = SpaceScopeImpl;

/**
 * The ONLY constructor. Restricted by eslint `no-restricted-imports` to
 * `src/services/space-resolver.ts`; every non-test module that imports it is a
 * lint error. Tests are deliberately exempt — they must construct scopes to
 * exercise the stores at all.
 */
export const unsafeMakeSpaceScope = (write: SpaceId, readsFrom: readonly SpaceId[]): SpaceScope =>
  // The write space is always readable. Dedupe so a config listing its own space
  // under reads_from does not produce a duplicated IN (...) list.
  new SpaceScopeImpl(write, Array.from(new Set<SpaceId>([write, ...readsFrom])));

export const writeSpace = (scope: SpaceScope): SpaceId => scope.write;

export const readList = (scope: SpaceScope): readonly SpaceId[] => scope.read;

export const canRead = (scope: SpaceScope, id: SpaceId): boolean => scope.read.includes(id);
