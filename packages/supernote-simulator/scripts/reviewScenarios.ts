/**
 * Runs the whole-plan review scenarios against one workerd stack and writes their evidence.
 */

import { tmpdir } from "node:os";

import { Clock, Effect, Path } from "effect";
import * as Arr from "effect/Array";

import { runningStack, stateDirectory } from "../../../apps/cloud/test/fixtures/stack.ts";
import { SupernoteDevice } from "../src/device.ts";
import { NetworkController } from "../src/network.ts";
import { pairTablet, runMainPath } from "./pdfReview.ts";
import { runReviewCases } from "./reviewCases.ts";
import { runInterruptedReview } from "./reviewRecovery.ts";
import { ReviewEvidence, toScenarioError } from "./reviewEvidence.ts";
import { connect } from "./story.ts";

export const PLAN_TITLE_MATCH = "LAUNCH PLAN";

export interface ReviewScenarioOptions {
  readonly evidenceDir?: string;
}

export const runReviewScenarios = (opts: ReviewScenarioOptions = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;
    const evidenceDir = opts.evidenceDir ?? path.join(tmpdir(), `manual-pdf-review-${now}`);
    const evidence = new ReviewEvidence(evidenceDir);
    const directory = yield* stateDirectory;
    const stackUrl = yield* runningStack(directory);
    const network = new NetworkController();
    const space = yield* connect({ stackUrl, network, label: "Review workspace" });

    const ws = {
      stackUrl,
      pinnedOrigin: space.pinnedOrigin,
      projectKey: space.projectKey,
      agent: space.agent,
      network,
      evidence,
    };

    const device = yield* SupernoteDevice.make({ name: "Nomad", deviceType: 4, network });

    yield* device.start();

    const tablet = yield* pairTablet(device, space.pinnedOrigin, space.setup.pairingCode.code);
    const main = yield* runMainPath({ ws, device, tablet, planTitleMatch: PLAN_TITLE_MATCH });

    const recovery = yield* runInterruptedReview({ ws, device, tablet });

    const cases = yield* runReviewCases({
      ws,
      device,
      tablet,
      main,
      retriedPdfPath: recovery.pdfPath,
      revokeTablet: space.revokeCredential(tablet.deviceId).pipe(Effect.mapError(toScenarioError)),
    });

    yield* evidence.finish({
      pageCount: main.pageCount,
      reviewId: main.reviewId,
      recovery: { ...recovery },
      cases: Arr.map(cases, (result) => ({ ...result })),
    });

    return { evidenceDir, pageCount: main.pageCount, recovery, cases };
  }).pipe(Effect.mapError(toScenarioError));
