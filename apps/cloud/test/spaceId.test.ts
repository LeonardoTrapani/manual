import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Option } from "effect";
import * as Arr from "effect/Array";

import {
  newSpaceId,
  parsePairingCode,
  parseToken,
  routedPairingCode,
  routedToken,
  SpaceId,
} from "../src/spaceId.ts";

const SPACE = SpaceId.make("7K2M90");

const routed = (secret: string) => Option.some({ space: SPACE, secret });

describe("The space in a credential", () => {
  it("comes back from a token, whatever the token contains", () => {
    const tokens = ["mnl_dev_abc-_9", "with.dots.inside"];

    assert.deepEqual(
      Arr.map(tokens, (token) => parseToken(routedToken(token, SPACE))),
      Arr.map(tokens, routed),
    );
  });

  it("is missing from a token without one, or with something else in its place", () => {
    const tokens = ["", "mnl_dev_abc", ".7K2M90", "mnl_dev_abc.", "mnl_dev_abc.7k2m90", "a.7K2M9U"];

    assert.deepEqual(
      Arr.filter(tokens, (token) => Option.isSome(parseToken(token))),
      [],
    );
  });

  it("comes back from a pairing code however it is typed", () => {
    const typed = ["7K2M90-ABCD-EF01", "7k2m9o abcd efo1", " 7K2M9OABCDEFOI "];

    assert.deepEqual(
      Arr.map(typed, parsePairingCode),
      Arr.makeBy(3, () => routed("ABCDEF01")),
    );
    assert.deepEqual(parsePairingCode(routedPairingCode("ABCD-EF01", SPACE)), routed("ABCDEF01"));
  });

  it("is missing from a code of another length, such as a local Manual's", () => {
    const codes = ["", "ABCD-EFGH", "7K2M90-ABCD-EFG", "7K2M90-ABCD-EFGH-1"];

    assert.deepEqual(
      Arr.filter(codes, (code) => Option.isSome(parsePairingCode(code))),
      [],
    );
  });

  it("is always a valid id", () => {
    const ids = Arr.makeBy(1000, newSpaceId);

    assert.ok(Arr.every(ids, (id) => Option.isSome(parseToken(`t.${id}`))));
  });
});
