// A Durable Object has one alarm, shared by every job that needs one.

import { Effect, Option } from "effect";

import { AppError } from "../core/errors.ts";
import type { AlarmLike } from "./r2Blobs.ts";

const alarmFailed = (cause: unknown) =>
  new AppError({ status: 503, code: "alarm_unavailable", message: "Alarm failed", cause });

/** Makes sure an alarm rings at `at` or before, without delaying an earlier one. */
export const armAlarm = Effect.fnUntraced(function* (alarm: AlarmLike, at: number) {
  const pending = yield* Effect.tryPromise({ try: () => alarm.getAlarm(), catch: alarmFailed });

  if (Option.exists(Option.fromNullOr(pending), (existing) => existing <= at)) return;

  yield* Effect.tryPromise({ try: () => alarm.setAlarm(at), catch: alarmFailed });
});
