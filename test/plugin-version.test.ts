import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Option } from "effect";
import * as Arr from "effect/Array";

import { PLUGIN_RELEASE } from "../src/protocol/device.ts";
import {
  HOME_RELEASE,
  OPEN_LATEST_RELEASE,
  parsePluginVersion,
  pluginTier,
  PluginVersionOrder,
  reportsAtLeast,
} from "../src/protocol/pluginVersion.ts";

const parsed = (raw: string) => Option.getOrThrow(parsePluginVersion(raw));

const compare = (self: string, that: string) => PluginVersionOrder(parsed(self), parsed(that));

describe("plugin versions", () => {
  it("order as semver: numbers by value, then prereleases, a release above its prereleases", () => {
    assert.equal(compare("0.1.0-alpha.10", "0.1.0-alpha.9"), 1);
    assert.equal(compare("0.1.0-alpha.9", "0.1.0-alpha.10"), -1);
    assert.equal(compare("0.1.0", "0.1.0-alpha.4"), 1);
    assert.equal(compare("0.1.0-alpha.4", "0.1.0"), -1);
    assert.equal(compare("0.1.0-alpha.4", "0.1.0-alpha.4"), 0);
    assert.equal(compare("0.1.0+build.7", "0.1.0"), 0);
    assert.equal(compare("0.10.0", "0.9.0"), 1);
    assert.equal(compare("1.0.0", "0.99.99"), 1);
    assert.equal(compare("0.1.1-alpha.1", "0.1.0"), 1);
    assert.equal(compare("12345678901234567890.0.0", "12345678901234567889.0.0"), 1);

    // The ordering from semver.org, item 11.
    const ladder = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];

    Arr.forEach(Arr.zip(ladder, Arr.drop(ladder, 1)), ([lower, higher]) => {
      assert.equal(compare(lower, higher), -1, `${lower} < ${higher}`);
      assert.equal(compare(higher, lower), 1, `${higher} > ${lower}`);
    });
  });

  it("parse only semver", () => {
    for (const raw of [
      "nightly",
      "1.2",
      "01.0.0",
      "1.0.0-alpha.03",
      "1.0.0-",
      "v1.0.0",
      "1.0.0-a..b",
    ]) {
      assert.ok(Option.isNone(parsePluginVersion(raw)), raw);
    }

    const mixed = parsePluginVersion("1.0.0-0a.1-x");

    assert.ok(Option.isSome(mixed));
  });

  it("put each reported version in its tier", () => {
    assert.equal(PLUGIN_RELEASE, "0.1.0-alpha.5");
    assert.equal(OPEN_LATEST_RELEASE, "0.1.0-alpha.4");
    assert.equal(HOME_RELEASE, "0.1.0-alpha.3");

    const tiers: ReadonlyArray<readonly [Option.Option<string>, string]> = [
      [Option.some("0.1.0-alpha.5"), "current"],
      [Option.some("0.1.0-alpha.5.1"), "current"],
      [Option.some("0.1.0-alpha.10"), "current"],
      [Option.some("0.1.0"), "current"],
      [Option.some("0.2.0"), "current"],
      // alpha.4 (Open latest) and alpha.3 (Home) review PDFs: updating is optional, never forced.
      [Option.some("0.1.0-alpha.4"), "supported"],
      [Option.some("0.1.0-alpha.4.1"), "supported"],
      [Option.some("0.1.0-alpha.3"), "supported"],
      [Option.some("0.1.0-alpha.3.1"), "supported"],
      [Option.some("0.1.0-alpha.2"), "legacy"],
      [Option.some("0.0.9"), "legacy"],
      [Option.none(), "legacy"],
      [Option.some("nightly"), "unrecognised"],
      [Option.some("0.1.0-alpha.03"), "unrecognised"],
    ];

    Arr.forEach(tiers, ([reported, tier]) =>
      assert.equal(
        pluginTier(reported),
        tier,
        Option.getOrElse(reported, () => "none"),
      ),
    );
  });

  it("tell whether a tablet reports at least a release, never for none or non-semver", () => {
    const cases: ReadonlyArray<readonly [Option.Option<string>, boolean]> = [
      [Option.some("0.1.0-alpha.4"), true],
      [Option.some("0.1.0-alpha.5"), true],
      [Option.some("0.1.0-alpha.10"), true],
      [Option.some("0.2.0"), true],
      [Option.some("0.1.0-alpha.3"), false],
      [Option.some("0.1.0-alpha.3.9"), false],
      [Option.some("nightly"), false],
      [Option.some("0.1.0-alpha.04"), false],
      [Option.none(), false],
    ];

    Arr.forEach(cases, ([reported, atLeast]) =>
      assert.equal(
        reportsAtLeast(reported, OPEN_LATEST_RELEASE),
        atLeast,
        Option.getOrElse(reported, () => "none"),
      ),
    );
  });
});
