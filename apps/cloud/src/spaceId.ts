// A space is one tenant: its own Durable Object, its own part of the bucket. Every URL is the same for
// all of them, because the tablet accepts only an origin, so the space travels inside what its
// holder already keeps secret: a token (`mnl_dev_….7K2M9Q`) or a pairing code (`7K2M9Q-ABCD-EFGH`).
// The space part only routes. Whether the rest is valid is decided by that space alone, so a
// credential sent to another space is an unknown one.

import { Option, Schema } from "effect";
import * as Str from "effect/String";
import { newCrockford, normalizePairingCode } from "manual/src/core/ids.ts";

const LENGTH = 6;

/** 6 Crockford base32 characters, as the operator and the pairing code show them. */
export const SpaceId = Schema.String.check(Schema.isPattern(/^[0-9A-HJKMNP-TV-Z]{6}$/u)).pipe(
  Schema.brand("SpaceId"),
);

export type SpaceId = typeof SpaceId.Type;

const spaceId = Schema.decodeOption(SpaceId);

const PAIRING_CODE_LENGTH = 8;

/** A credential split into where it goes and what that space checks. */
interface Routed {
  readonly space: SpaceId;
  readonly secret: string;
}

export const newSpaceId = () => SpaceId.make(newCrockford(LENGTH));

/** A secret, and after its last dot the space. */
const TOKEN = /^(.+)\.([^.]+)$/u;

/** A space's token as its holder gets it. */
export const routedToken = (token: string, space: SpaceId) => `${token}.${space}`;

/** None for a token without a space: no space could accept it. */
export const parseToken = (token: string): Option.Option<Routed> => {
  const [, secret = "", space = ""] = TOKEN.exec(token) ?? [];

  return Option.map(spaceId(space), (id) => ({ space: id, secret }));
};

/** A space's pairing code as the tablet's owner types it. */
export const routedPairingCode = (code: string, space: SpaceId) => `${space}-${code}`;

/** Reads a typed code with the service's own leniency: case, separators and O/0, I/L/1. */
export const parsePairingCode = (typed: string): Option.Option<Routed> => {
  const code = normalizePairingCode(typed);

  return spaceId(Str.takeLeft(code, LENGTH)).pipe(
    Option.filter(() => code.length === LENGTH + PAIRING_CODE_LENGTH),
    Option.map((space) => ({ space, secret: Str.slice(LENGTH)(code) })),
  );
};
