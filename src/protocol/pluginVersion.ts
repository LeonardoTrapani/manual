// What a tablet's reported plugin version means for setup, compared as semver orders versions
// (semver.org, item 11) without a dependency: major.minor.patch by number, then prerelease
// identifiers, numeric ones by number and below text ones, and a release above its prereleases.

import { Option } from "effect";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";

import { PLUGIN_RELEASE } from "./device.ts";

/** The first plugin with Home and PDF review, and the first to report its version. */
export const HOME_RELEASE = "0.1.0-alpha.3";

/** The first plugin with the Plugins > Open latest shortcut, next to Home: the last before the list. */
export const OPEN_LATEST_RELEASE = "0.1.0-alpha.4";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

const DIGITS = /^\d+$/u;

/** Semver forbids leading zeros in a numeric prerelease identifier. */
const LEADING_ZERO = /^0\d/u;

type Identifier =
  | { readonly kind: "number"; readonly value: bigint }
  | { readonly kind: "text"; readonly value: string };

interface PluginVersion {
  readonly core: readonly [bigint, bigint, bigint];
  /** Empty for a release. */
  readonly prerelease: ReadonlyArray<Identifier>;
}

const identifier = (part: string): Identifier =>
  DIGITS.test(part) ? { kind: "number", value: BigInt(part) } : { kind: "text", value: part };

const IdentifierOrder: Order.Order<Identifier> = Order.make((self, that) => {
  if (self.kind === "number" && that.kind === "number") {
    return Order.BigInt(self.value, that.value);
  }

  if (self.kind === "text" && that.kind === "text") return Order.String(self.value, that.value);

  return self.kind === "number" ? -1 : 1;
});

/** A release (no identifiers) ranks above its prereleases; else identifiers, then their count. */
const PrereleaseOrder: Order.Order<ReadonlyArray<Identifier>> = Order.combine(
  Order.mapInput(Order.Boolean, (identifiers: ReadonlyArray<Identifier>) =>
    Arr.isReadonlyArrayEmpty(identifiers),
  ),
  Arr.makeOrder(IdentifierOrder),
);

export const PluginVersionOrder: Order.Order<PluginVersion> = Order.combine(
  Order.mapInput(
    Order.Tuple([Order.BigInt, Order.BigInt, Order.BigInt]),
    (version: PluginVersion) => version.core,
  ),
  Order.mapInput(PrereleaseOrder, (version: PluginVersion) => version.prerelease),
);

/** A semver version; none for anything else, build metadata ignored. */
export const parsePluginVersion = (raw: string): Option.Option<PluginVersion> =>
  Option.flatMap(Option.fromNullOr(SEMVER.exec(raw)), (match) => {
    const [, major = "", minor = "", patch = "", prerelease] = match;
    const parts = prerelease === undefined ? [] : Str.split(".")(prerelease);

    return Arr.some(parts, (part) => DIGITS.test(part) && LEADING_ZERO.test(part))
      ? Option.none()
      : Option.some({
          core: [BigInt(major), BigInt(minor), BigInt(patch)] as const,
          prerelease: Arr.map(parts, identifier),
        });
  });

const isAtLeast = (version: PluginVersion, floor: string) =>
  Option.exists(parsePluginVersion(floor), (lowest) =>
    Order.isGreaterThanOrEqualTo(PluginVersionOrder)(version, lowest),
  );

/** True when a tablet reports a semver version at or after `floor`; false for none or non-semver. */
export const reportsAtLeast = (reported: Option.Option<string>, floor: string): boolean =>
  Option.exists(Option.flatMap(reported, parsePluginVersion), (version) =>
    isAtLeast(version, floor),
  );

/**
 * What setup tells a tablet's user:
 * - current: PLUGIN_RELEASE or later; never ask for a download or a downgrade.
 * - supported: from HOME_RELEASE to before PLUGIN_RELEASE (alpha.3 with Home, OPEN_LATEST_RELEASE
 *   with Open latest too); it reviews PDFs, updating is optional and never required.
 * - legacy: before HOME_RELEASE, or no version (those plugins send none); it must install.
 * - unrecognised: not semver; never called current or older, asked to install in neutral words.
 */
export type PluginTier = "current" | "supported" | "legacy" | "unrecognised";

export const pluginTier = (reported: Option.Option<string>): PluginTier =>
  Option.match(reported, {
    onNone: (): PluginTier => "legacy",
    onSome: (raw) =>
      Option.match(parsePluginVersion(raw), {
        onNone: (): PluginTier => "unrecognised",
        onSome: (version): PluginTier => {
          if (isAtLeast(version, PLUGIN_RELEASE)) return "current";

          return isAtLeast(version, HOME_RELEASE) ? "supported" : "legacy";
        },
      }),
  });
