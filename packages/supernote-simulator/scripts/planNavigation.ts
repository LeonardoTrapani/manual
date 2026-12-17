/**
 * Navigation through the Plans tab of the real plugin UI, shared by the scenarios.
 *
 * Each plan is a card with "Open plan PDF" (or "Open vN PDF") and a "Sections" toggle. The
 * sections of the latest revision appear under the card, each with "Open section note".
 */

import { Effect } from "effect";
import * as Str from "effect/String";

import type { DeviceError, SupernoteDevice } from "../src/device.ts";
import type { UiError } from "../src/reactHost.ts";

/** Refreshes, shows the Plans tab and waits for the plan card with its version label. */
export const showPlanCard = (params: {
  readonly device: SupernoteDevice;
  readonly planTitleMatch: string;
  readonly versionLabel: string;
}): Effect.Effect<void, DeviceError | UiError> =>
  Effect.gen(function* () {
    const { device } = params;
    yield* device.tap("Refresh");
    yield* device.tap(/^Plans/u);
    yield* device.waitForText(params.planTitleMatch);
    yield* device.waitForText(params.versionLabel);
  }).pipe(Effect.withSpan("PlanNavigation.showPlanCard"));

/** From the Plans tab, expands the plan's sections and presses "Open section note" on one. */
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
