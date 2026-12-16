// A signed-in person replaces the recovery key. A browser session is not enough: it may be stolen.
// They confirm with a passkey, on a challenge that is good for this action, in this session, once.

import type { Db } from "manual/src/core/db.ts";
import { sha256, sha256Base64Url } from "manual/src/core/ids.ts";

import {
  consumeChallenge,
  issueChallenge,
  recordPasskeyUse,
  replaceRecoveryKey,
  requireSession,
} from "./identity.ts";

/**
 * What the passkey signs. The stored nonce never leaves the space, so no other ceremony can obtain
 * a signature that fits, and a challenge made for one session is wrong in every other.
 */
const boundChallenge = (sessionSecret: string, nonce: string) =>
  sha256Base64Url(`manual:new-recovery-key\n${sha256(sessionSecret)}\n${nonce}`);

export const startNewRecoveryKey = (
  db: Db,
  now: number,
  sessionSecret: string,
): { readonly challengeId: string; readonly challenge: string } =>
  db.tx(() => {
    requireSession(db, now, sessionSecret);

    const issued = issueChallenge(db, now);

    return {
      challengeId: issued.challengeId,
      challenge: boundChallenge(sessionSecret, issued.challenge),
    };
  });

/** Uses up the challenge, and returns what the passkey must have signed. */
export const consumeNewRecoveryKeyChallenge = (
  db: Db,
  now: number,
  sessionSecret: string,
  challengeId: string,
): string =>
  db.tx(() => {
    requireSession(db, now, sessionSecret);

    return boundChallenge(sessionSecret, consumeChallenge(db, now, challengeId));
  });

/** The passkey was verified in between: the session and the passkey must both still exist. */
export const finishNewRecoveryKey = (
  db: Db,
  now: number,
  sessionSecret: string,
  passkey: { readonly rowId: string; readonly newCounter: number },
): { readonly recoveryKey: string } =>
  db.tx(() => {
    requireSession(db, now, sessionSecret);
    recordPasskeyUse(db, now, passkey.rowId, passkey.newCounter);

    return { recoveryKey: replaceRecoveryKey(db, now) };
  });
