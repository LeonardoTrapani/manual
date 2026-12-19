/**
 * Navigation through the Earlier versions screen of the real plugin UI, shared by the scenarios.
 *
 * Each plan is a card with "Open ›" and a "Sections" toggle. The
 * sections of the latest revision appear under the card, each with "Open section note".
 */

import { Effect } from "effect";
import * as Str from "effect/String";

import type { DeviceError, SupernoteDevice } from "../src/device.ts";
import type { UiError } from "../src/reactHost.ts";

/** Return from a result, a submenu or a previous document to the list. */
export const showList = Effect.fn("PlanNavigation.showList")(function* (device: SupernoteDevice) {
  for (let level = 0; level < 2 && Str.includes("‹ Back")(device.text()); level++) {
    yield* device.tap("‹ Back");
  }

  yield* device.waitForText("•••");
});

/** Refreshes, shows the Earlier versions screen and waits for the plan card with its version label. */
export const showPlanCard = (params: {
  readonly device: SupernoteDevice;
  readonly planTitleMatch: string;
  readonly versionLabel: string;
}): Effect.Effect<void, DeviceError | UiError> =>
  Effect.gen(function* () {
    const { device } = params;
    yield* device.emitLifeState(2);
    yield* showList(device);
    yield* device.tap("•••");
    yield* device.tap("Earlier versions");
    yield* device.waitForText(params.planTitleMatch);
    yield* device.waitForText(params.versionLabel);
  }).pipe(Effect.withSpan("PlanNavigation.showPlanCard"));

/** From the Earlier versions screen, expands the plan's sections and presses "Open section note" on one. */
export const pressOpenSectionNote = (params: {
  readonly device: SupernoteDevice;
  readonly planTitleMatch: string;
  readonly versionLabel: string;
  readonly sectionTitleMatch: string;
}): Effect.Effect<void, DeviceError | UiError> =>
  Effect.gen(function* () {
    const { device } = params;
    yield* showPlanCard(params);

    if (!Str.includes(params.sectionTitleMatch)(device.text())) {
      yield* device.tapWithin(params.planTitleMatch, "Sections");
    }

    yield* device.waitForText(params.sectionTitleMatch);
    yield* device.tapWithin(params.sectionTitleMatch, "Open section note");
  }).pipe(Effect.withSpan("PlanNavigation.pressOpenSectionNote"));
