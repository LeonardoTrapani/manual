import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { after, before, describe, it } from "node:test";

import {
  computePageSlotKey,
  generateClientId,
  generatePageKey,
  makeUniqueFileToken,
  sha256Hex,
} from "../build/test-dist/core/crypto.js";
import { normalizeOrigin, resolvePinnedUrl } from "../build/test-dist/core/origin.js";
import {
  extractDocPageInk,
  inspectDocPageInk,
  mapPenStyle,
  safeAccessorSize,
} from "../build/test-dist/core/docInk.js";
import {
  describePromptStatus,
  evaluateBindingCertainty,
  getLatestSectionAnnotation,
  isManualCloudOrigin,
  ManualController,
  PERM_FILE_WRITE,
  PERM_INTERNET,
  selectSectionInkPath,
  selectSectionPrompts,
  selectSheetSection,
} from "../build/test-dist/core/controller.js";
import { ManualApiClient, ManualApiError } from "../build/test-dist/core/apiClient.js";
import { getErrorMessage, isErrorValue } from "../build/test-dist/core/errors.js";
import { formatOutboxState } from "../build/test-dist/core/outbox.js";
import {
  BUTTON_ID_MANUAL,
  BUTTON_ID_SEND_LASSO,
  BUTTON_ID_SEND_PAGE,
  HostActionQueue,
} from "../build/test-dist/bridge/eventBus.js";
import { decodePng, getPixel, makeSyntheticSketchPng, makeUnmarkedDocPagePng } from "./pngCodec.ts";
import {
  FakeSupernoteHost,
  makeNodeMultipartBuilder,
  makeSdkAccessor,
  MANIFEST_PLUGIN_ID,
  NodeNativeStorage,
} from "./nodeAdapters.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

describe("crypto & origin security guards", () => {
  it("computes standard SHA-256, path-free local slot keys, and fresh random opaque server pageKeys", () => {
    assert.equal(
      sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const slot1 = computePageSlotKey("/storage/emulated/0/Note/My Sketch.note", 0);
    const slot2 = computePageSlotKey("/storage/emulated/0/Note/My Sketch.note", 1);
    assert.match(slot1, /^slot_[a-f0-9]{32}$/);
    assert.notEqual(slot1, slot2);
    assert.ok(!slot1.includes("Sketch") && !slot1.includes("/"));

    const pkA = generatePageKey();
    const pkB = generatePageKey();
    assert.match(pkA, /^pk_[a-f0-9]{32}$/);
    assert.match(pkB, /^pk_[a-f0-9]{32}$/);
    assert.notEqual(pkA, pkB, "each association must receive a fresh opaque random pageKey");
    assert.notEqual(pkA, slot1, "server pageKey must be distinct from local slot lookup key");

    const cid = generateClientId();
    assert.match(cid, /^[A-Za-z0-9_-]{8,64}$/);
  });

  it("produces collision-free unique file tokens for 64-char IDs sharing a 48-char prefix", () => {
    const prefix = "a".repeat(50);
    const idA = `${prefix}_section_alpha`;
    const idB = `${prefix}_section_beta1`;
    assert.equal(idA.length, 64);
    assert.equal(idB.length, 64);
    const tokA = makeUniqueFileToken(idA, "section");
    const tokB = makeUniqueFileToken(idB, "section");
    assert.notEqual(tokA, tokB);
    assert.match(tokA, /^[A-Za-z0-9_-]+_[a-f0-9]{12}$/);
    assert.match(tokB, /^[A-Za-z0-9_-]+_[a-f0-9]{12}$/);

    // Case-only and punctuation-only variants must also never collide on case-insensitive FS.
    const tokUpper = makeUniqueFileToken("Summary", "section");
    const tokLower = makeUniqueFileToken("summary", "section");
    assert.notEqual(tokUpper.toLowerCase(), tokLower.toLowerCase());
    assert.notEqual(makeUniqueFileToken("sec-1"), makeUniqueFileToken("sec_1"));
  });

  it("registers lasso editDataTypes with geometric shapes (5) and documents sideload steps", () => {
    const indexSrc = readFileSync(join(PLUGIN_ROOT, "index.js"), "utf8");
    assert.match(indexSrc, /editDataTypes:\s*\[\s*0,\s*1,\s*2,\s*3,\s*4,\s*5\s*\]/);

    const readmeSrc = readFileSync(join(PLUGIN_ROOT, "README.md"), "utf8");
    assert.ok(readmeSrc.includes("MyStyle"), "README must mention MyStyle folder");
    assert.ok(
      readmeSrc.includes("Settings > Apps > Plugins") &&
        readmeSrc.includes("Select Plugin Package"),
      "README must include Settings > Apps > Plugins and Select Plugin Package instructions",
    );
    assert.match(
      readmeSrc,
      /MyStyle\/Manual\/[\s\S]*TTL|TTL[\s\S]*MyStyle\/Manual\//i,
      "README must document MyStyle/Manual/ template accumulation without TTL/auto-deletion",
    );
  });

  it("enforces HTTPS origin pinning and blocks cross-origin/credential leaks", () => {
    assert.equal(
      normalizeOrigin("https://machine.example.ts.net:8443/"),
      "https://machine.example.ts.net:8443",
    );
    assert.equal(
      normalizeOrigin("https://machine.example.ts.net:443"),
      "https://machine.example.ts.net",
    );
    assert.throws(() => normalizeOrigin("http://machine.example.ts.net:8443"));
    assert.throws(() => normalizeOrigin("https://user:pass@machine.example.ts.net:8443"));
    assert.throws(() => normalizeOrigin("https://machine.example.ts.net:8443/subpath"));

    assert.equal(
      resolvePinnedUrl("https://machine.example.ts.net:8443", "/v1/device/projects"),
      "https://machine.example.ts.net:8443/v1/device/projects",
    );
    assert.throws(() =>
      resolvePinnedUrl("https://machine.example.ts.net:8443", "//evil.example/steal"),
    );
    assert.throws(() =>
      resolvePinnedUrl("https://machine.example.ts.net:8443", "https://evil.example/steal"),
    );
  });
});

describe("cold-start & warm-start event queue", () => {
  it("buffers cold-start button events until attach and deduplicates rapid repeats", () => {
    let clock = 1000;
    const queue = new HostActionQueue(() => clock);
    queue.pushButton(BUTTON_ID_SEND_PAGE);
    clock += 100;
    queue.pushButton(BUTTON_ID_SEND_PAGE); // deduped within 350ms
    clock += 500;
    queue.pushButton(BUTTON_ID_SEND_LASSO);
    queue.pushConfigButton();

    const received: string[] = [];
    const detach = queue.attach((action) => received.push(action.type));
    assert.deepEqual(received, ["send_page", "send_lasso", "open_settings"]);

    // Warm start: delivered immediately
    clock += 500;
    queue.pushButton(BUTTON_ID_MANUAL);
    assert.deepEqual(received, ["send_page", "send_lasso", "open_settings", "open_panel"]);
    detach();
  });
});

describe("DOC ink extraction & PNG pixel compositing", () => {
  let tmpDir: string;
  let storage: NodeNativeStorage;
  let host: FakeSupernoteHost;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "manual-doc-ink-"));
    storage = new NodeNativeStorage(join(tmpDir, "files"), join(tmpDir, "external"));
    host = new FakeSupernoteHost(storage.pluginDir);
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("handles sn-plugin-lib size() === -1 quirk on empty accessors", async () => {
    const empty = makeSdkAccessor<number>([]);
    assert.equal(await empty.size(), -1);
    assert.equal(await safeAccessorSize(empty), 0);
  });

  it("overlays ONLY valid strokes onto an unmarked DOC PNG fixture, omitting flagDraw=false and erased trails", async () => {
    const W = 702;
    const H = 936;
    const captureDir = join(storage.privateRoot, "capture");
    mkdirSync(captureDir, { recursive: true });
    const basePngPath = join(captureDir, "doc-unmarked.png");
    writeFileSync(basePngPath, makeUnmarkedDocPagePng(W, H));

    // Verify base DOC fixture is completely unmarked white in drawing region (y = 200, 350, 500, 650).
    const baseImg = decodePng(readFileSync(basePngPath));

    for (const y of [200, 350, 500, 650]) {
      assert.deepEqual(getPixel(baseImg, 350, y), [255, 255, 255, 255]);
    }

    host.docElements = [
      // Stroke 1: valid black horizontal line at y = 200 (x = 100..600), empty eraseLineTrailNums (size === -1!)
      {
        uuid: "el-1",
        type: 0,
        numInPage: 1,
        thickness: 6,
        stroke: {
          penColor: 0x00,
          penType: 10,
          points: makeSdkAccessor([
            { x: 100, y: 200 },
            { x: 350, y: 200 },
            { x: 600, y: 200 },
          ]),
          flagDraw: makeSdkAccessor([true, true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
      // Stroke 2: partially erased line at y = 350: visible 100..220, erased gap 280..420, visible 480..600
      {
        uuid: "el-2",
        type: 0,
        numInPage: 2,
        thickness: 6,
        stroke: {
          penColor: 0x00,
          penType: 1,
          points: makeSdkAccessor([
            { x: 100, y: 350 },
            { x: 220, y: 350 },
            { x: 280, y: 350 },
            { x: 420, y: 350 },
            { x: 480, y: 350 },
            { x: 600, y: 350 },
          ]),
          flagDraw: makeSdkAccessor([true, true, false, false, true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
      // Stroke 3: fully erased line at y = 500 (referenced by eraser trail #4!)
      {
        uuid: "el-3",
        type: 0,
        numInPage: 3,
        thickness: 6,
        stroke: {
          penColor: 0x00,
          penType: 10,
          points: makeSdkAccessor([
            { x: 100, y: 500 },
            { x: 600, y: 500 },
          ]),
          flagDraw: makeSdkAccessor([true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
      // Trail 4: eraser stroke at y = 650 that erased trail #3 -> must NOT draw trail 4 OR trail 3
      {
        uuid: "el-4",
        type: 0,
        numInPage: 4,
        thickness: 12,
        stroke: {
          penColor: 0x00,
          penType: 10,
          points: makeSdkAccessor([
            { x: 100, y: 650 },
            { x: 600, y: 650 },
          ]),
          flagDraw: makeSdkAccessor([true, true]),
          eraseLineTrailNums: makeSdkAccessor([3]),
        },
      },
    ];

    const extracted = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(extracted.ok, true);

    if (!extracted.ok) return;
    assert.equal(extracted.strokeCount, 2, "only stroke 1 and stroke 2 are visible");
    assert.equal(extracted.segmentCount, 3, "stroke 1 (1 seg) + stroke 2 (2 visible segs)");
    assert.equal(extracted.erasedTrailCount, 1);
    // All 4 elements recycled cleanly
    assert.deepEqual(host.recycledUuids.slice(-4), ["el-1", "el-2", "el-3", "el-4"]);

    const out = await storage.compositeDocInkPng(
      basePngPath,
      extracted.strokes,
      W,
      H,
      storage.privateRoot,
      "outbox/doc_composited.png",
    );

    const comp = decodePng(readFileSync(out.path));

    // Stroke 1 visible pixel (x=350, y=200) is black
    const s1Px = getPixel(comp, 350, 200);
    assert.ok(
      s1Px[0] < 20 && s1Px[1] < 20 && s1Px[2] < 20,
      `expected dark ink on stroke 1, got ${s1Px}`,
    );

    // Stroke 2 left segment (x=160, y=350) & right segment (x=540, y=350) are black
    assert.ok(getPixel(comp, 160, 350)[0] < 20, "stroke 2 left visible segment drawn");
    assert.ok(getPixel(comp, 540, 350)[0] < 20, "stroke 2 right visible segment drawn");
    // Stroke 2 erased gap (x=350, y=350) MUST remain untouched white!
    assert.deepEqual(
      getPixel(comp, 350, 350),
      [255, 255, 255, 255],
      "flagDraw=false gap must remain white",
    );

    // Stroke 3 (erased by eraseLineTrailNums=[3]) MUST remain untouched white!
    assert.deepEqual(
      getPixel(comp, 350, 500),
      [255, 255, 255, 255],
      "erased trail #3 must remain white",
    );

    // Eraser trail #4 itself MUST NOT be drawn!
    assert.deepEqual(
      getPixel(comp, 350, 650),
      [255, 255, 255, 255],
      "eraser trail #4 must not draw ink",
    );
  });

  it("maps thick Supernote pen and marker thicknesses to thin, legible widths and caps baked ink", async () => {
    // Widths are strictly non-decreasing across the full thickness range (no cliffs at 10, 20, or 100)
    // and stay bounded within legible ranges for both pens and markers.
    const sweep = [
      0.5, 1, 2, 3, 5, 8, 9, 10, 11, 14, 18, 19, 20, 21, 30, 50, 80, 99, 100, 101, 150, 200, 400,
      655, 800, 1000, 5000,
    ];

    [1, 10, 15].forEach((penType) => {
      sweep.reduce((prevPen, thickness) => {
        const pen = mapPenStyle(0x00, penType, thickness);

        assert.ok(
          pen.width >= 1.6 && pen.width <= 3.6,
          `expected thin pen width for penType=${penType} thickness=${thickness}, got ${pen.width}`,
        );
        assert.ok(
          pen.width >= prevPen,
          `non-monotonic pen width at penType=${penType} thickness=${thickness}: ${pen.width} < ${prevPen}`,
        );
        assert.equal(pen.alpha, 255);

        return pen.width;
      }, 0);
    });

    sweep.reduce((prevMarker, thickness) => {
      const marker = mapPenStyle(0x9d, 11, thickness);

      assert.ok(
        marker.width >= 6 && marker.width <= 16,
        `expected bounded marker width for thickness=${thickness}, got ${marker.width}`,
      );
      assert.ok(
        marker.width >= prevMarker,
        `non-monotonic marker width at thickness=${thickness}: ${marker.width} < ${prevMarker}`,
      );
      assert.equal(marker.alpha, 110);

      return marker.width;
    }, 0);

    // Verify inspectDocPageInk emits thin widths even for thickness=14 and thickness=500,
    // and compositeDocInkPng clamps baked stroke width so nearby horizontal strokes never fuse.
    const W = 1184;
    const H = 1578;
    const captureDir = join(storage.privateRoot, "capture");
    mkdirSync(captureDir, { recursive: true });
    const basePngPath = join(captureDir, "doc-dense.png");
    writeFileSync(basePngPath, makeUnmarkedDocPagePng(W, H));

    host.docElements = [
      {
        uuid: "dense-1",
        type: 0,
        numInPage: 1,
        thickness: 14,
        stroke: {
          penColor: 0x00,
          penType: 10,
          points: makeSdkAccessor([
            { x: 200, y: 400 },
            { x: 500, y: 400 },
          ]),
          flagDraw: makeSdkAccessor([true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
      {
        uuid: "dense-2",
        type: 0,
        numInPage: 2,
        thickness: 500,
        stroke: {
          penColor: 0x00,
          penType: 1,
          points: makeSdkAccessor([
            { x: 200, y: 414 },
            { x: 500, y: 414 },
          ]),
          flagDraw: makeSdkAccessor([true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    const inspected = await inspectDocPageInk(
      host,
      "/storage/emulated/0/Document/spec.pdf",
      0,
      { width: W, height: H },
      2,
      "pdf",
    );

    assert.equal(inspected.status, "visible");

    if (inspected.status !== "visible") return;

    const [firstStroke, secondStroke] = inspected.strokes;
    assert.ok(firstStroke !== undefined && secondStroke !== undefined);
    assert.ok(firstStroke.width <= 3.6);
    assert.ok(secondStroke.width <= 3.6);

    // Even if a caller passes a fat width directly to compositeDocInkPng, baking caps it so the
    // 14px gap between y=400 and y=414 stays clean white (y=407 untouched).
    const out = await storage.compositeDocInkPng(
      basePngPath,
      [
        {
          color: 0xff000000 | 0,
          alpha: 255,
          width: 18,
          segments: [
            [
              [200, 400],
              [500, 400],
            ],
          ],
        },
        {
          color: 0xff000000 | 0,
          alpha: 255,
          width: 18,
          segments: [
            [
              [200, 414],
              [500, 414],
            ],
          ],
        },
      ],
      W,
      H,
      storage.privateRoot,
      "outbox/doc_clamped.png",
    );

    const comp = decodePng(readFileSync(out.path));

    assert.ok(getPixel(comp, 350, 400)[0] < 20, "top line drawn");
    assert.ok(getPixel(comp, 350, 414)[0] < 20, "bottom line drawn");
    assert.deepEqual(
      getPixel(comp, 350, 407),
      [255, 255, 255, 255],
      "clamped stroke width keeps gap between nearby strokes white",
    );

    // Historical page fingerprints stay unchanged so upgraded tablets do not resend old pages.
    host.docElements = [
      {
        uuid: "line",
        type: 0,
        numInPage: 1,
        thickness: 5,
        stroke: {
          penColor: 0x00,
          penType: 10,
          points: makeSdkAccessor([
            { x: 100, y: 200 },
            { x: 400, y: 200 },
            { x: 700, y: 200 },
          ]),
          flagDraw: makeSdkAccessor([true, true, true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    const historical = await inspectDocPageInk(
      host,
      "/storage/emulated/0/Document/spec.pdf",
      0,
      { width: 1404, height: 1872 },
      1,
    );

    assert.equal(historical.status, "visible");

    if (historical.status !== "visible") return;

    assert.equal(
      historical.fingerprint,
      "b30fb435a299b066878f8faf517f1b730890523ee0110a0136605e4a19171a30",
    );
    assert.ok((historical.strokes[0]?.width ?? 99) <= 3.6);
  });

  it("blocks ambiguous DOC pages and suggests Lasso (generateLassoPreview)", async () => {
    const W = 702;
    const H = 936;

    // Case A: flagDraw length mismatch
    host.docElements = [
      {
        uuid: "amb-1",
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([
            { x: 10, y: 10 },
            { x: 20, y: 20 },
          ]),
          flagDraw: makeSdkAccessor([true]), // mismatch: 1 != 2
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    const resFlag = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(resFlag.ok, false);

    if (!resFlag.ok) {
      assert.equal(resFlag.reason, "flag_draw_mismatch");
      assert.equal(resFlag.suggestLasso, true);
    }

    // Case B: coordinates look EMR-scaled (out of Android pixel bounds)
    host.docElements = [
      {
        uuid: "amb-2",
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([{ x: 8500, y: 12000 }]),
          flagDraw: makeSdkAccessor([true]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    const resScale = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(resScale.ok, false);

    if (!resScale.ok) {
      assert.equal(resScale.reason, "coordinate_scale_mismatch");
      assert.equal(resScale.suggestLasso, true);
    }

    // Case C: unsupported element type (e.g. TYPE_PICTURE = 200)
    host.docElements = [{ uuid: "amb-3", type: 200, numInPage: 1 }];

    const resType = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(resType.ok, false);

    if (!resType.ok) {
      assert.equal(resType.reason, "unsupported_elements");
      assert.equal(resType.suggestLasso, true);
    }

    // Case D: getMarkPages indicates marks on page, but getElements returns empty
    host.docElements = [];
    host.markPages = [0];

    const resMissing = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(resMissing.ok, false);

    if (!resMissing.ok) {
      assert.equal(resMissing.reason, "marks_missing_from_elements");
      assert.equal(resMissing.suggestLasso, true);
    }

    host.markPages = [];

    // Case E: incomplete eraseLineTrailNums (getRange returns fewer items than size())
    host.docElements = [
      {
        uuid: "amb-erase-short",
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([
            { x: 10, y: 10 },
            { x: 20, y: 20 },
          ]),
          flagDraw: makeSdkAccessor([true, true]),
          eraseLineTrailNums: {
            async size() {
              return 2;
            },
            async getRange() {
              return [1]; // short read!
            },
          },
        },
      },
    ];

    const resShortErase = await extractDocPageInk(
      host,
      "/storage/emulated/0/Document/spec.pdf",
      0,
      { width: W, height: H },
    );

    assert.equal(resShortErase.ok, false);

    if (!resShortErase.ok) {
      assert.equal(resShortErase.reason, "incomplete_erase_trails");
      assert.equal(resShortErase.suggestLasso, true);
    }

    // Case F: incomplete flagDraw (getRange returns fewer booleans than size() / non-boolean entry)
    host.docElements = [
      {
        uuid: "amb-flag-short",
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([
            { x: 10, y: 10 },
            { x: 20, y: 20 },
          ]),
          flagDraw: {
            async size() {
              return 2;
            },
            async getRange() {
              return [true]; // incomplete!
            },
          },
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    const resShortFlag = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(resShortFlag.ok, false);

    if (!resShortFlag.ok) {
      assert.equal(resShortFlag.reason, "flag_draw_mismatch");
      assert.equal(resShortFlag.suggestLasso, true);
    }

    // Case G: accessor throws read error -> blocked with read_error + elements still recycled
    const recycledBefore = host.recycledUuids.length;
    host.docElements = [
      {
        uuid: "amb-throw",
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: {
            async size() {
              throw new Error("IPC binder failure");
            },
            async getRange() {
              return [];
            },
          },
          flagDraw: makeSdkAccessor([]),
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];

    const resReadErr = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    assert.equal(resReadErr.ok, false);

    if (!resReadErr.ok) {
      assert.equal(resReadErr.reason, "read_error");
      assert.equal(resReadErr.suggestLasso, true);
    }

    assert.equal(host.recycledUuids[recycledBefore], "amb-throw");

    // Case H: getMarkPages failure must NOT be ignored when 0 strokes found
    host.docElements = [];
    host.markPagesResponseOverride = {
      success: false,
      error: { code: 500, message: "mark read error" },
    };

    const resMarkFail = await extractDocPageInk(host, "/storage/emulated/0/Document/spec.pdf", 0, {
      width: W,
      height: H,
    });

    host.markPagesResponseOverride = null;
    assert.equal(resMarkFail.ok, false);

    if (!resMarkFail.ok) {
      assert.equal(resMarkFail.reason, "marks_check_failed");
      assert.equal(resMarkFail.suggestLasso, true);
    }
  });
});

describe("state resilience, section ink isolation & service status mapping", () => {
  it("defaults to Manual Cloud only until a server is saved, including after unpair and restart", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "manual-pairing-"));

    try {
      const storage = new NodeNativeStorage(join(tmp, "files"), join(tmp, "external"));
      const host = new FakeSupernoteHost(storage.pluginDir);
      const origin = "https://manual.example.org:8443";
      const requests: string[] = [];

      const api = new ManualApiClient({
        fetchImpl: async (url) => {
          requests.push(url);

          return Response.json({
            deviceId: "dev_test",
            token: "synthetic",
            projects: [],
            documents: [],
          });
        },
      });

      const start = async () => {
        const controller = new ManualController(host, storage, api);
        await controller.init();

        return controller;
      };

      const fresh = await start();
      assert.equal(fresh.getSnapshot().pairingOrigin, "https://manual.leotrapani.com");
      await assert.rejects(() => api.pair("http://manual.example.org", "TEST", "Nomad"), /HTTPS/);

      assert.deepEqual(requests, []);
      await fresh.pairDevice(origin, "TEST", "Nomad");
      assert.equal(requests[0], `${origin}/v1/pair`);

      const paired = await start();
      assert.equal(paired.getSnapshot().pairingOrigin, origin);
      await paired.unpairDevice();
      const restarted = await start();
      assert.equal(restarted.getSnapshot().auth, null);
      assert.equal(restarted.getSnapshot().pairingOrigin, origin);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps a saved Manual Cloud address of 0.1.0-alpha.1 as it is, across restart and unpair", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "manual-legacy-origin-"));

    try {
      const storage = new NodeNativeStorage(join(tmp, "files"), join(tmp, "external"));
      const host = new FakeSupernoteHost(storage.pluginDir);
      const legacy = "https://manual.ciao-d0a.workers.dev";
      const requests: string[] = [];

      const api = new ManualApiClient({
        fetchImpl: async (url) => {
          requests.push(url);

          return Response.json({
            deviceId: "dev_test",
            token: "synthetic",
            projects: [],
            documents: [],
          });
        },
      });

      const start = async () => {
        const controller = new ManualController(host, storage, api);
        await controller.init();

        return controller;
      };

      const fresh = await start();
      assert.equal(fresh.getSnapshot().pairingOrigin, "https://manual.leotrapani.com");
      await fresh.pairDevice(legacy, "TEST", "Nomad");
      assert.equal(requests[0], `${legacy}/v1/pair`);

      const paired = await start();
      assert.equal(paired.getSnapshot().auth?.origin, legacy);
      assert.equal(paired.getSnapshot().pairingOrigin, legacy);
      await paired.unpairDevice();

      const restarted = await start();
      assert.equal(restarted.getSnapshot().pairingOrigin, legacy);
      assert.ok(isManualCloudOrigin(legacy));
      assert.ok(isManualCloudOrigin(" https://manual.leotrapani.com "));
      assert.ok(!isManualCloudOrigin("https://manual.example.org"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to wipe corrupted or oversized state on init and blocks writing >4MB state", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "manual-state-guard-"));

    try {
      const st = new NodeNativeStorage(join(tmp, "files"), join(tmp, "external"));
      const h = new FakeSupernoteHost(st.pluginDir);
      const api = new ManualApiClient({ allowLoopbackHttp: true });

      // Write corrupted JSON to state file
      const stateFile = join(st.privateRoot, "state", "manual-state.json");
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, "{corrupted_json", "utf8");

      const ctrl = new ManualController(h, st, api);
      await assert.rejects(() => ctrl.init(), /corrupted/i);
      ctrl.clearBanner();
      assert.equal(ctrl.getSnapshot().stateLoadFailed, true);
      assert.equal(ctrl.getSnapshot().initialized, false);
      assert.equal(ctrl.getSnapshot().pairingOrigin, "https://manual.leotrapani.com");
      // Original file must remain intact (never overwritten with emptyState!)
      assert.equal(readFileSync(stateFile, "utf8"), "{corrupted_json");

      // Oversized (>4MB) state file must also reject init without wiping
      writeFileSync(stateFile, "x".repeat(4 * 1024 * 1024 + 64), "utf8");
      const ctrl2 = new ManualController(h, st, api);
      await assert.rejects(() => ctrl2.init(), /maximum allowed size|read local state/i);
      assert.ok(readFileSync(stateFile).byteLength > 4 * 1024 * 1024);
      assert.equal(ctrl2.getSnapshot().stateLoadFailed, true);

      // A retry can recover a saved custom origin without writing a fresh state.
      const saved = JSON.stringify({
        version: 1,
        lastAccount: { origin: "https://manual.example.org", deviceId: "dev_test" },
      });

      writeFileSync(stateFile, saved);
      await ctrl2.init();
      assert.equal(ctrl2.getSnapshot().stateLoadFailed, false);
      assert.equal(ctrl2.getSnapshot().pairingOrigin, "https://manual.example.org");
      assert.equal(readFileSync(stateFile, "utf8"), saved);

      // Direct writePrivateText > 4MB is rejected before writing
      await assert.rejects(
        () =>
          st.writePrivateText(
            st.privateRoot,
            "state/too-big.json",
            "a".repeat(4 * 1024 * 1024 + 1),
          ),
        /maximum allowed size/i,
      );
      assert.equal(existsSync(join(st.privateRoot, "state", "too-big.json")), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("confines private storage strictly to PluginManager.getPluginDirPath()/data matching manifest pluginID", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "manual-sdk-scope-"));

    try {
      const filesDir = join(tmp, "files");
      const st = new NodeNativeStorage(filesDir, join(tmp, "external"));
      const api = new ManualApiClient({ allowLoopbackHttp: true });

      // Happy path: SDK returns files/plugins/<pluginID> -> controller uses <pluginDir>/data
      const okHost = new FakeSupernoteHost(st.pluginDir);
      const okCtrl = new ManualController(okHost, st, api);
      await okCtrl.init();
      assert.equal(okCtrl.getSnapshot().privateRoot, st.privateRoot);
      assert.ok(
        okCtrl.getSnapshot().privateRoot.endsWith(`/plugins/${MANIFEST_PLUGIN_ID}/data`),
        `expected SDK plugin data dir, got ${okCtrl.getSnapshot().privateRoot}`,
      );

      // Symlink alias to files/plugins/<pluginID> (like /data/data/<host> -> /data/user/0/<host>) works canonically
      const aliasPlugins = join(tmp, "alias-files", "plugins");
      mkdirSync(aliasPlugins, { recursive: true });
      const aliasPluginDir = join(aliasPlugins, MANIFEST_PLUGIN_ID);
      symlinkSync(st.pluginDir, aliasPluginDir);
      const aliasHost = new FakeSupernoteHost(aliasPluginDir);
      const aliasCtrl = new ManualController(aliasHost, st, api);
      await aliasCtrl.init();

      // Missing getPluginDirPath() is rejected
      const emptyHost = new FakeSupernoteHost("");
      const emptyCtrl = new ManualController(emptyHost, st, api);
      await assert.rejects(() => emptyCtrl.init(), /getPluginDirPath/i);

      // Legacy forbidden filesDir/manual_plugin is rejected
      const legacyHost = new FakeSupernoteHost(join(filesDir, "manual_plugin"));
      const legacyCtrl = new ManualController(legacyHost, st, api);
      await assert.rejects(() => legacyCtrl.init(), /Untrusted private storage root/i);

      // Different pluginID directory is rejected
      const wrongIdHost = new FakeSupernoteHost(join(filesDir, "plugins", "otherplugin99999"));
      const wrongIdCtrl = new ManualController(wrongIdHost, st, api);
      await assert.rejects(() => wrongIdCtrl.init(), /Untrusted private storage root/i);

      // Direct access to plugin root (without /data subdir) or legacy manual_plugin is rejected
      await assert.rejects(
        () => st.writePrivateText(st.pluginDir, "PluginConfig.json", "{}"),
        /Untrusted private storage root/i,
      );
      await assert.rejects(
        () => st.writePrivateText(join(filesDir, "manual_plugin"), "state/manual-state.json", "{}"),
        /Untrusted private storage root/i,
      );

      // Foreign source files (cache, legacy manual_plugin, plugin root manifest) are rejected
      const foreignPng = makeSyntheticSketchPng(32, 32);
      const cacheFile = join(tmp, "cache", "leaked.png");
      mkdirSync(dirname(cacheFile), { recursive: true });
      writeFileSync(cacheFile, foreignPng);
      await assert.rejects(
        () => st.copyFileToPrivate(cacheFile, st.privateRoot, "outbox/x.png"),
        /Untrusted source file path/i,
      );
      const rootManifestFile = join(st.pluginDir, "PluginConfig.json");
      writeFileSync(rootManifestFile, "{}", "utf8");
      await assert.rejects(() => st.fileInfo(rootManifestFile), /Untrusted source file path/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("requests FILE:WRITE before saveCurrentNote even after an expired one-time session", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "manual-save-perm-"));

    try {
      const st = new NodeNativeStorage(join(tmp, "files"), join(tmp, "external"));
      const h = new FakeSupernoteHost(st.pluginDir);
      h.currentFilePath = join(st.externalStorageDir, "Note", "Draft.note");
      h.currentPage = 0;
      h.notePngFactory = () => makeSyntheticSketchPng(200, 260);
      h.lassoPngFactory = () => ({
        png: makeSyntheticSketchPng(100, 120),
        rect: { left: 10, top: 20, right: 110, bottom: 140 },
      });

      const fakeFetch = async () =>
        new Response(
          JSON.stringify({
            prompt: {
              id: "ann_perm_1",
              clientId: "cid_perm_1",
              kind: "page",
              status: "queued",
              reason: null,
              sessionId: "ses_perm_1",
              documentId: null,
              revision: null,
              sectionId: null,
              resolvedRevision: null,
              createdAt: "2026-12-15T10:00:00Z",
            },
            replayed: false,
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        );

      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        fetchImpl: fakeFetch,
        buildMultipartFile: makeNodeMultipartBuilder(),
      });

      // Seed paired auth state in private storage
      await st.writePrivateText(
        st.privateRoot,
        "state/manual-state.json",
        JSON.stringify({
          version: 1,
          auth: {
            origin: "http://127.0.0.1:9999",
            deviceId: "dev_perm",
            token: "mnl_dev_perm",
            deviceName: "Nomad",
            pairedAt: "2026-12-15T09:00:00Z",
          },
          bindings: {},
          recentNotes: [],
          outbox: [],
          activePrompts: {},
          cachedSectionPngs: {},
          cachedPromptImages: {},
        }),
      );

      const ctrl = new ManualController(h, st, api);
      await ctrl.init();

      // Simulate expired one-time FILE:WRITE permission (hasPermission === 0) and user denies (0)
      h.permissions[PERM_FILE_WRITE] = 0;
      h.requestPermissionHandler = (perm) => (perm === PERM_FILE_WRITE ? 0 : 2);
      h.callLog = [];
      h.requestedPermissions = [];

      const deniedPage = await ctrl.sendGesture("page", { projectKey: "locus" });
      assert.equal(deniedPage.outcome, "permission_denied");
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(
        !h.callLog.includes("saveCurrentNote"),
        "saveCurrentNote must not run when FILE:WRITE denied",
      );

      // Lasso on NOTE also requires FILE:WRITE before saveCurrentNote
      h.callLog = [];
      h.requestedPermissions = [];
      const deniedLasso = await ctrl.sendGesture("lasso", { projectKey: "locus" });
      assert.equal(deniedLasso.outcome, "permission_denied");
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(!h.callLog.includes("saveCurrentNote"));

      // User grants "Allow this time only" (1) -> saveCurrentNote succeeds
      h.permissions[PERM_FILE_WRITE] = 0;
      h.requestPermissionHandler = (perm) => (perm === PERM_FILE_WRITE ? 1 : 2);
      h.callLog = [];
      h.requestedPermissions = [];
      const okPage = await ctrl.sendGesture("page", { projectKey: "locus" });
      assert.equal(okPage.outcome, "sent");
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(h.callLog.includes("saveCurrentNote"));

      // One-time session expires again -> next NOTE send re-checks & re-requests FILE:WRITE!
      h.permissions[PERM_FILE_WRITE] = 0;
      h.callLog = [];
      h.requestedPermissions = [];
      const okSecond = await ctrl.sendGesture("page", { continueBinding: true });
      assert.equal(okSecond.outcome, "sent");
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(h.callLog.includes("saveCurrentNote"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("requests INTERNET on reopen when one-time session expired without looping automatic dialogs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "manual-poll-perm-"));

    try {
      const st = new NodeNativeStorage(join(tmp, "files"), join(tmp, "external"));
      const h = new FakeSupernoteHost(st.pluginDir);
      let docFetches = 0;

      const fakeFetch = async (input: string) => {
        if (input.includes("/v1/device/documents")) {
          docFetches += 1;

          return new Response(JSON.stringify({ documents: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        fetchImpl: fakeFetch,
      });

      await st.writePrivateText(
        st.privateRoot,
        "state/manual-state.json",
        JSON.stringify({
          version: 1,
          auth: {
            origin: "http://127.0.0.1:9999",
            deviceId: "dev_poll",
            token: "mnl_dev_poll",
            deviceName: "Nomad",
            pairedAt: "2026-12-15T09:00:00Z",
          },
          bindings: {},
          recentNotes: [],
          outbox: [],
          activePrompts: {},
          cachedSectionPngs: {},
          cachedPromptImages: {},
        }),
      );

      const ctrl = new ManualController(h, st, api);
      await ctrl.init();

      // 1. Expired one-time INTERNET permission on reopen, user cancels (-1)
      h.permissions[PERM_INTERNET] = 0;
      h.requestPermissionHandler = () => -1;
      h.requestedPermissions = [];

      await ctrl.pollOnce({ permissionPrompt: "once_per_session" });
      assert.deepEqual(h.requestedPermissions, [PERM_INTERNET], "reopen prompts once");
      assert.equal(docFetches, 0);

      // 2. Duplicate reopen event in same foreground session + periodic interval ticks MUST NOT re-prompt!
      await ctrl.pollOnce({ permissionPrompt: "once_per_session" });
      await ctrl.pollOnce(); // default 'never' (6s foreground interval)
      await ctrl.pollOnce();
      assert.deepEqual(h.requestedPermissions, [PERM_INTERNET], "no repeated automatic dialogs");
      assert.equal(docFetches, 0);

      // 3. Explicit user refresh tap ('always') prompts once on demand
      h.requestPermissionHandler = () => 0;
      await ctrl.pollOnce({ permissionPrompt: "always" });
      assert.equal(h.requestedPermissions.length, 2);

      // 4. Plugin closes (foreground session ends) and reopens -> prompts once again; user grants "Allow this time only" (1)
      ctrl.onForegroundSessionEnd();
      h.requestPermissionHandler = () => 1;
      ctrl.onForegroundSessionStart();
      await ctrl.pollOnce({ permissionPrompt: "once_per_session" });
      assert.equal(h.requestedPermissions.length, 3);
      assert.equal(docFetches, 1, "poll runs immediately once granted");

      // 5. Subsequent interval poll runs silently without prompting while permission is active
      await ctrl.pollOnce();
      assert.equal(h.requestedPermissions.length, 3);
      assert.equal(docFetches, 2);

      // 6. One-time permission expires later (even if stop event was missed) -> next reopen prompts again!
      h.permissions[PERM_INTERNET] = 0;
      await ctrl.pollOnce({ permissionPrompt: "once_per_session" });
      assert.equal(h.requestedPermissions.length, 4);
      assert.equal(docFetches, 3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prevents ink from another document leaking into SheetView even when sectionId matches", () => {
    const docBRev = {
      documentId: "doc_B",
      sessionId: "ses_B",
      title: "Doc B",
      revision: 1,
      latestRevision: 1,
      createdAt: "2026-12-15T10:00:00Z",
      sections: [
        {
          id: "summary",
          title: "Summary B",
          body: "Body B",
          png: "/v1/device/documents/doc_B/revisions/1/sections/summary.png",
          annotations: [],
        },
      ],
    };

    const promptFromDocA = {
      id: "ann_from_doc_A",
      clientId: "cid_doc_A_001",
      kind: "page" as const,
      status: "resolved" as const,
      reason: null,
      sessionId: "ses_A",
      documentId: "doc_A",
      revision: 1,
      sectionId: "summary", // Same sectionId, DIFFERENT document!
      resolvedRevision: 2,
      createdAt: "2026-12-15T09:00:00Z",
    };

    const promptFromSesA = {
      id: "ann_from_ses_A",
      clientId: "cid_ses_A_001",
      kind: "page" as const,
      status: "delivered" as const,
      reason: null,
      sessionId: "ses_A",
      documentId: null,
      revision: null,
      sectionId: null,
      resolvedRevision: null,
      createdAt: "2026-12-15T09:05:00Z",
    };

    const cached = {
      ann_from_doc_A: "/private/outbox/doc_A_ink.png",
      ann_from_ses_A: "/private/outbox/ses_A_ink.png",
    };

    const prompts = selectSectionPrompts(docBRev, docBRev.sections[0]!, [
      promptFromDocA,
      promptFromSesA,
    ]);

    assert.equal(prompts.length, 0);

    const inkPath = selectSectionInkPath(
      docBRev,
      docBRev.sections[0]!,
      [promptFromDocA, promptFromSesA],
      cached,
    );

    assert.equal(inkPath, null, "must never display ink from another document or session");

    // When a prompt belongs to doc_B + summary, it IS selected (and newest wins)
    const olderB = {
      ...promptFromDocA,
      id: "ann_B_old",
      sessionId: "ses_B",
      documentId: "doc_B",
      createdAt: "2026-12-15T10:01:00Z",
    };

    const newerB = {
      ...promptFromDocA,
      id: "ann_B_new",
      sessionId: "ses_B",
      documentId: "doc_B",
      createdAt: "2026-12-15T10:05:00Z",
    };

    const secWithAnns = { ...docBRev.sections[0]!, annotations: [olderB, newerB] };
    assert.equal(getLatestSectionAnnotation(secWithAnns, [])?.id, "ann_B_new");
    assert.equal(
      selectSectionInkPath(docBRev, secWithAnns, [olderB, newerB], {
        ...cached,
        ann_B_old: "/private/outbox/old_B.png",
        ann_B_new: "/private/outbox/new_B.png",
      }),
      "/private/outbox/new_B.png",
    );
  });

  it("describes every prompt status, including those older servers still report", () => {
    const base = {
      id: "ann_1",
      clientId: "cid_12345678",
      kind: "page" as const,
      sessionId: "ses_1",
      documentId: null,
      revision: null,
      sectionId: null,
      resolvedRevision: null,
      createdAt: "2026-12-15T10:00:00Z",
    };

    // Servers before 0.1.0-alpha.2 woke T3 threads and could still report these states.
    for (const status of ["queued", "delivering", "held"] as const) {
      const waiting = describePromptStatus({ ...base, status, reason: "needs_input" });
      assert.equal(waiting.label, "Queued");
      assert.doesNotMatch(waiting.detail, /T3|thread|t3-login|recover/);
    }

    const failed = describePromptStatus({
      ...base,
      status: "failed",
      reason: "thread_not_sendable",
    });

    assert.equal(failed.label, "Not delivered");
    assert.equal(failed.tone, "error");
    assert.match(failed.detail, /remains unread/);

    const delivered = describePromptStatus({ ...base, status: "delivered", reason: null });
    assert.equal(delivered.label, "Delivered");
    assert.match(delivered.detail, /available for the agent to read/i);
    assert.ok(!/woken/i.test(delivered.detail));

    const seen = describePromptStatus({ ...base, status: "seen", reason: null });
    assert.equal(seen.label, "Seen by agent");
    assert.match(seen.detail, /read your drawing/i);
    assert.ok(!/revision/i.test(seen.detail));
  });
});

describe("Java native PathGuard & OriginGuard (JVM verification)", () => {
  it("enforces SDK plugin dir confinement, manifest pluginID consistency, no foreign roots, and HTTPS origin pinning", () => {
    const manifestCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "PluginConfig.json"), "utf8"));
    assert.equal(typeof manifestCfg.pluginID, "string");
    assert.ok(manifestCfg.pluginID.length > 0, "PluginConfig.json must define pluginID");

    // Static hygiene check on Java sources: no hardcoded /data/data, host package, legacy manual_plugin, or foreign source roots
    const moduleJava = readFileSync(
      join(
        PLUGIN_ROOT,
        "android-native",
        "src",
        "io",
        "manual",
        "plugin",
        "ManualStorageModule.java",
      ),
      "utf8",
    );

    const guardJava = readFileSync(
      join(PLUGIN_ROOT, "android-native", "src", "io", "manual", "plugin", "PathGuard.java"),
      "utf8",
    );

    for (const src of [moduleJava, guardJava]) {
      assert.ok(!src.includes("/data/data"), "Java native code must not hardcode /data/data");
      assert.ok(!src.includes("pluginhost"), "Java native code must not hardcode host package");
      assert.ok(
        !src.includes("manual_plugin"),
        "Java native code must not reference forbidden filesDir/manual_plugin",
      );
      assert.ok(
        !src.includes("getCacheDir"),
        "Java native code must not allow cacheDir as source root",
      );
      assert.ok(
        !src.includes("getExternalCacheDir"),
        "Java native code must not allow externalCacheDir as source root",
      );
      assert.ok(
        !src.includes("getExternalFilesDir"),
        "Java native code must not allow externalFilesDir as source root",
      );
    }

    const classesDir = join(PLUGIN_ROOT, "build", "native", "classes");

    if (!existsSync(join(classesDir, "io", "manual", "plugin", "PathGuard.class"))) {
      // Skip only if native classes haven't been compiled yet; CI runs build:native first.
      return;
    }

    const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
    const javacBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "javac") : "javac";
    const harnessDir = mkdtempSync(join(tmpdir(), "manual-java-guard-test-"));

    try {
      const testJava = join(harnessDir, "GuardCheck.java");
      writeFileSync(
        testJava,
        `import io.manual.plugin.OriginGuard;
import io.manual.plugin.PathGuard;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Collections;
public class GuardCheck {
  public static void main(String[] args) throws Exception {
    File base = new File(args[0]);
    String manifestPluginId = args[1];

    // 1. Exact consistency between Java PathGuard.PLUGIN_ID and PluginConfig.json pluginID
    if (!manifestPluginId.equals(PathGuard.PLUGIN_ID)) {
      throw new AssertionError("PathGuard.PLUGIN_ID mismatch: " + PathGuard.PLUGIN_ID + " != " + manifestPluginId);
    }

    File filesDir = new File(base, "app_files");
    File pluginDir = new File(new File(filesDir, "plugins"), manifestPluginId);
    File legacyDir = new File(filesDir, "manual_plugin");
    File otherPluginData = new File(new File(new File(filesDir, "plugins"), "otherplugin99999"), "data");
    File cacheDir = new File(base, "cache");
    File trustedExt = new File(base, "external");
    File outsideDir = new File(base, "outside");
    pluginDir.mkdirs();
    legacyDir.mkdirs();
    otherPluginData.mkdirs();
    cacheDir.mkdirs();
    trustedExt.mkdirs();
    outsideDir.mkdirs();

    // Loss of the private directory must reach the bridge as a retryable I/O failure.
    try {
      PathGuard.resolveExpectedPluginDataRoot(null, PathGuard.PLUGIN_ID);
      throw new AssertionError("Unavailable private directory accepted");
    } catch (java.io.IOException expected) {}

    // 2. Context.getFilesDir() + plugins + pluginID + data
    File trustedPrivate = PathGuard.resolveExpectedPluginDataRoot(filesDir, PathGuard.PLUGIN_ID);
    File expectedData = new File(pluginDir, "data").getCanonicalFile();
    if (!trustedPrivate.equals(expectedData)) {
      throw new AssertionError("Expected SDK plugin data root mismatch: " + trustedPrivate + " != " + expectedData);
    }
    trustedPrivate.mkdirs();

    // Exact canonical match succeeds
    File ok = PathGuard.resolveTrustedPrivateFile(trustedPrivate, trustedPrivate.getAbsolutePath(), "state/manual-state.json");
    if (!ok.getPath().endsWith("manual-state.json")) throw new AssertionError("bad private path");

    // Symlink alias to files/plugins/<pluginID>/data (like Android /data/data -> /data/user/0) succeeds canonically
    File aliasBase = new File(base, "data_data_alias");
    aliasBase.mkdirs();
    File aliasLink = new File(aliasBase, "files");
    Files.createSymbolicLink(aliasLink.toPath(), filesDir.toPath());
    File aliasDataRoot = new File(new File(new File(aliasLink, "plugins"), manifestPluginId), "data");
    File okViaAlias = PathGuard.resolveTrustedPrivateFile(trustedPrivate, aliasDataRoot.getAbsolutePath(), "state/manual-state.json");
    if (!okViaAlias.equals(ok)) throw new AssertionError("canonical alias should resolve identically");

    // Reject null or empty requestedRootDir
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, null, "state/manual-state.json");
      throw new AssertionError("null requestedRootDir should fail");
    } catch (SecurityException expected) {}
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, "   ", "state/manual-state.json");
      throw new AssertionError("empty requestedRootDir should fail");
    } catch (SecurityException expected) {}

    // Reject forbidden legacy filesDir/manual_plugin
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, legacyDir.getAbsolutePath(), "state/manual-state.json");
      throw new AssertionError("legacy filesDir/manual_plugin should fail");
    } catch (SecurityException expected) {}

    // Reject plugin root without dedicated data subdir (protects PluginConfig.json / Manual.bundle / app.npk)
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, pluginDir.getAbsolutePath(), "PluginConfig.json");
      throw new AssertionError("plugin root without data subdir should fail");
    } catch (SecurityException expected) {}

    // Reject another plugin's data dir
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, otherPluginData.getAbsolutePath(), "state/manual-state.json");
      throw new AssertionError("other pluginID dir should fail");
    } catch (SecurityException expected) {}

    // Reject untrusted outside rootDir passed from JS
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, outsideDir.getAbsolutePath(), "state/manual-state.json");
      throw new AssertionError("untrusted private root should fail");
    } catch (SecurityException expected) {}

    // Reject traversal escaping data/ into pluginDir or outside
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, trustedPrivate.getAbsolutePath(), "../PluginConfig.json");
      throw new AssertionError("traversal should fail");
    } catch (SecurityException expected) {}

    // Reject symlink escape from inside data/
    File escapeLink = new File(trustedPrivate, "escape_dir");
    Files.createSymbolicLink(escapeLink.toPath(), outsideDir.toPath());
    try {
      PathGuard.resolveTrustedPrivateFile(trustedPrivate, trustedPrivate.getAbsolutePath(), "escape_dir/secret.txt");
      throw new AssertionError("symlink escape should fail");
    } catch (SecurityException expected) {}
    escapeLink.delete();

    // Reject arbitrary source paths outside trusted SDK plugin data root (outside, cache, legacy, plugin root)
    File secretFile = new File(outsideDir, "secret.png");
    Files.write(secretFile.toPath(), "secret".getBytes(StandardCharsets.UTF_8));
    File cacheFile = new File(cacheDir, "cached.png");
    Files.write(cacheFile.toPath(), "cache".getBytes(StandardCharsets.UTF_8));
    File legacyFile = new File(legacyDir, "old.png");
    Files.write(legacyFile.toPath(), "old".getBytes(StandardCharsets.UTF_8));
    File pluginRootFile = new File(pluginDir, "icon.png");
    Files.write(pluginRootFile.toPath(), "icon".getBytes(StandardCharsets.UTF_8));
    for (File forbiddenSrc : new File[] { secretFile, cacheFile, legacyFile, pluginRootFile }) {
      try {
        PathGuard.resolveTrustedSourceFile(Collections.singletonList(trustedPrivate), forbiddenSrc.getAbsolutePath());
        throw new AssertionError("untrusted source file should fail: " + forbiddenSrc);
      } catch (SecurityException expected) {}
    }

    File allowedSrc = new File(trustedPrivate, "capture/ok.png");
    allowedSrc.getParentFile().mkdirs();
    Files.write(allowedSrc.toPath(), "ok".getBytes(StandardCharsets.UTF_8));
    File resolvedSrc = PathGuard.resolveTrustedSourceFile(Collections.singletonList(trustedPrivate), allowedSrc.getAbsolutePath());
    if (!resolvedSrc.equals(allowedSrc.getCanonicalFile())) throw new AssertionError("trusted source should resolve");

    // Atomic replace without deleting target first
    File stateFile = new File(trustedPrivate, "state/manual-state.json");
    stateFile.getParentFile().mkdirs();
    PathGuard.writeAtomic(stateFile, "v1-initial".getBytes(StandardCharsets.UTF_8), true);
    PathGuard.writeAtomic(stateFile, "v2-replaced".getBytes(StandardCharsets.UTF_8), true);
    String content = new String(Files.readAllBytes(stateFile.toPath()), StandardCharsets.UTF_8);
    if (!"v2-replaced".equals(content)) throw new AssertionError("atomic replace content mismatch: " + content);
    for (File sibling : stateFile.getParentFile().listFiles()) {
      if (sibling.getName().contains(".tmp.")) throw new AssertionError("leftover tmp file: " + sibling.getName());
    }

    // Public workspace root & subdir confinement
    try {
      PathGuard.resolveTrustedPublicWorkspaceFile(trustedExt, outsideDir.getAbsolutePath(), "MyStyle/Manual", "a.png");
      throw new AssertionError("untrusted external root should fail");
    } catch (SecurityException expected) {}
    try {
      PathGuard.resolveTrustedPublicWorkspaceFile(trustedExt, trustedExt.getAbsolutePath(), "Document", "a.png");
      throw new AssertionError("disallowed subdir should fail");
    } catch (SecurityException expected) {}
    File tile = PathGuard.resolveTrustedPublicWorkspaceFile(trustedExt, trustedExt.getAbsolutePath(), "MyStyle/Manual", "doc_p0.png");
    if (!tile.getPath().contains("MyStyle")) throw new AssertionError("bad template tile path");

    OriginGuard.validatePinnedHttpsUrl("https://machine.example.ts.net:8443/v1/device/documents/d/revisions/1/sections/s.png", "https://machine.example.ts.net:8443");
    try {
      OriginGuard.validatePinnedHttpsUrl("https://evil.example:8443/x.png", "https://machine.example.ts.net:8443");
      throw new AssertionError("cross-origin should fail");
    } catch (SecurityException expected) {}
    try {
      OriginGuard.validatePinnedHttpsUrl("http://machine.example.ts.net:8443/x.png", "http://machine.example.ts.net:8443");
      throw new AssertionError("http should fail");
    } catch (SecurityException expected) {}
    System.out.println("JAVA_GUARDS_OK");
  }
}
`,
      );
      execFileSync(javacBin, ["--release", "11", "-cp", classesDir, "-d", harnessDir, testJava], {
        stdio: "pipe",
      });
      const cpSep = process.platform === "win32" ? ";" : ":";

      const out = execFileSync(
        javaBin,
        [
          "-cp",
          `${classesDir}${cpSep}${harnessDir}`,
          "GuardCheck",
          harnessDir,
          manifestCfg.pluginID,
        ],
        { encoding: "utf8" },
      );

      assert.match(out, /JAVA_GUARDS_OK/);
    } finally {
      rmSync(harnessDir, { recursive: true, force: true });
    }
  });

  it("blocks 307/308 redirects natively in ManualHttpClient before following for JSON, pairing, and multipart upload (JVM)", () => {
    const classesDir = join(PLUGIN_ROOT, "build", "native", "classes");

    if (!existsSync(join(classesDir, "io", "manual", "plugin", "ManualHttpClient.class"))) {
      return;
    }

    const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
    const javacBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "javac") : "javac";
    const harnessDir = mkdtempSync(join(tmpdir(), "manual-java-http-test-"));

    try {
      const samplePng = makeSyntheticSketchPng(32, 32);
      const pngFixturePath = join(harnessDir, "sample.png");
      writeFileSync(pngFixturePath, samplePng);

      const testJava = join(harnessDir, "HttpRedirectCheck.java");
      writeFileSync(
        testJava,
        `import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;
import io.manual.plugin.ManualHttpClient;
import io.manual.plugin.PathGuard;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

public class HttpRedirectCheck {
  private static byte[] readAll(InputStream in) throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] buf = new byte[4096];
    int n;
    while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
    return out.toByteArray();
  }

  public static void main(String[] args) throws Exception {
    File base = new File(args[0]);
    File pngFixture = new File(args[1]);
    File filesDir = new File(base, "app_files");
    File trustedPrivate = PathGuard.resolveExpectedPluginDataRoot(filesDir, PathGuard.PLUGIN_ID);
    trustedPrivate.mkdirs();

    File imgFile = new File(trustedPrivate, "outbox/img.png");
    imgFile.getParentFile().mkdirs();
    byte[] pngBytes = Files.readAllBytes(pngFixture.toPath());
    Files.write(imgFile.toPath(), pngBytes);

    File pageFile = new File(trustedPrivate, "outbox/page.png");
    Files.write(pageFile.toPath(), pngBytes);

    File inkFile = new File(trustedPrivate, "outbox/ink.json");
    Files.write(inkFile.toPath(), "{\\"version\\":1}".getBytes(StandardCharsets.UTF_8));

    File outsideFile = new File(base, "outside.png");
    Files.write(outsideFile.toPath(), pngBytes);

    File notPngFile = new File(trustedPrivate, "outbox/notpng.txt");
    Files.write(notPngFile.toPath(), "hello".getBytes(StandardCharsets.UTF_8));

    final AtomicInteger stolenHits = new AtomicInteger(0);
    final AtomicReference<String> receivedUploadBody = new AtomicReference<String>("");
    final AtomicReference<String> receivedUploadAuth = new AtomicReference<String>("");
    final AtomicBoolean sawFollowRedirectsFalse = new AtomicBoolean(false);

    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    final int port = server.getAddress().getPort();

    server.createContext("/stolen", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        stolenHits.incrementAndGet();
        readAll(ex.getRequestBody());
        byte[] resp = "stolen".getBytes(StandardCharsets.UTF_8);
        ex.sendResponseHeaders(200, resp.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(resp); }
      }
    });
    server.createContext("/v1/pair", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        readAll(ex.getRequestBody());
        ex.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/stolen");
        ex.sendResponseHeaders(307, -1);
        ex.close();
      }
    });
    server.createContext("/v1/device/projects", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        ex.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/stolen");
        ex.sendResponseHeaders(308, -1);
        ex.close();
      }
    });
    server.createContext("/v1/device/prompts-307", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        readAll(ex.getRequestBody());
        ex.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/stolen");
        ex.sendResponseHeaders(307, -1);
        ex.close();
      }
    });
    server.createContext("/v1/device/prompts-308", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        readAll(ex.getRequestBody());
        ex.getResponseHeaders().add("Location", "http://127.0.0.1:" + port + "/stolen");
        ex.sendResponseHeaders(308, -1);
        ex.close();
      }
    });
    server.createContext("/v1/device/prompts-ok", new HttpHandler() {
      @Override public void handle(HttpExchange ex) throws IOException {
        receivedUploadAuth.set(ex.getRequestHeaders().getFirst("Authorization"));
        byte[] body = readAll(ex.getRequestBody());
        receivedUploadBody.set(new String(body, StandardCharsets.ISO_8859_1));
        byte[] resp = "{\\"ok\\":true}".getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(202, resp.length);
        try (OutputStream os = ex.getResponseBody()) { os.write(resp); }
      }
    });
    server.start();

    // After OriginGuard validates the real HTTPS pinned URI, bridge TCP to our local HttpServer
    // while keeping real JDK HttpURLConnection redirect behavior intact.
    ManualHttpClient.ConnectionFactory loopbackFactory = new ManualHttpClient.ConnectionFactory() {
      @Override
      public HttpURLConnection open(URI uri) throws IOException {
        URL localUrl = new URL("http://127.0.0.1:" + port + uri.getRawPath());
        final HttpURLConnection real = (HttpURLConnection) localUrl.openConnection();
        return new HttpURLConnection(localUrl) {
          @Override public void setInstanceFollowRedirects(boolean follow) {
            if (!follow) sawFollowRedirectsFalse.set(true);
            real.setInstanceFollowRedirects(follow);
          }
          @Override public boolean getInstanceFollowRedirects() { return real.getInstanceFollowRedirects(); }
          @Override public void setUseCaches(boolean u) { real.setUseCaches(u); }
          @Override public void setConnectTimeout(int t) { real.setConnectTimeout(t); }
          @Override public void setReadTimeout(int t) { real.setReadTimeout(t); }
          @Override public void setRequestMethod(String m) throws java.net.ProtocolException { real.setRequestMethod(m); }
          @Override public void setRequestProperty(String k, String v) { real.setRequestProperty(k, v); }
          @Override public void setDoOutput(boolean d) { real.setDoOutput(d); }
          @Override public void setFixedLengthStreamingMode(int len) { real.setFixedLengthStreamingMode(len); }
          @Override public void setFixedLengthStreamingMode(long len) { real.setFixedLengthStreamingMode(len); }
          @Override public OutputStream getOutputStream() throws IOException { return real.getOutputStream(); }
          @Override public int getResponseCode() throws IOException { return real.getResponseCode(); }
          @Override public InputStream getInputStream() throws IOException { return real.getInputStream(); }
          @Override public InputStream getErrorStream() { return real.getErrorStream(); }
          @Override public void disconnect() { real.disconnect(); }
          @Override public boolean usingProxy() { return real.usingProxy(); }
          @Override public void connect() throws IOException { real.connect(); }
        };
      }
    };

    String pinnedOrigin = "https://machine.example.ts.net:8443";
    try {
      // 1. Pairing POST 307 redirect blocked BEFORE following (never hits /stolen)
      try {
        ManualHttpClient.requestJson(
          "POST",
          pinnedOrigin + "/v1/pair",
          pinnedOrigin,
          null,
          "{\\"code\\":\\"ABCD-1234\\",\\"deviceName\\":\\"Nomad\\"}",
          5000,
          loopbackFactory
        );
        throw new AssertionError("Pairing 307 must throw RedirectBlockedException");
      } catch (ManualHttpClient.RedirectBlockedException expected) {
        if (expected.status != 307) throw new AssertionError("Expected 307, got " + expected.status);
      }

      // 2. Authenticated JSON GET 308 redirect blocked BEFORE following (token never sent to /stolen)
      try {
        ManualHttpClient.requestJson(
          "GET",
          pinnedOrigin + "/v1/device/projects",
          pinnedOrigin,
          "mnl_dev_secret_token",
          null,
          5000,
          loopbackFactory
        );
        throw new AssertionError("GET 308 must throw RedirectBlockedException");
      } catch (ManualHttpClient.RedirectBlockedException expected) {
        if (expected.status != 308) throw new AssertionError("Expected 308, got " + expected.status);
      }

      // 3. Multipart prompt upload 307 & 308 redirects blocked BEFORE following (drawings never sent to /stolen)
      for (String ep : new String[] { "/v1/device/prompts-307", "/v1/device/prompts-308" }) {
        try {
          ManualHttpClient.uploadPromptMultipart(
            pinnedOrigin + ep,
            pinnedOrigin,
            "mnl_dev_secret_token",
            "{\\"clientId\\":\\"cid_12345678\\"}",
            trustedPrivate,
            imgFile.getAbsolutePath(),
            "lasso.png",
            pageFile.getAbsolutePath(),
            inkFile.getAbsolutePath(),
            5000,
            loopbackFactory
          );
          throw new AssertionError("Multipart redirect " + ep + " must throw RedirectBlockedException");
        } catch (ManualHttpClient.RedirectBlockedException expected) {
          if (expected.status != 307 && expected.status != 308) {
            throw new AssertionError("Unexpected redirect status: " + expected.status);
          }
        }
      }

      if (!sawFollowRedirectsFalse.get()) {
        throw new AssertionError("setInstanceFollowRedirects(false) was never called!");
      }
      if (stolenHits.get() != 0) {
        throw new AssertionError("Redirect target /stolen was contacted " + stolenHits.get() + " times!");
      }

      // 4. Successful streamed multipart upload sends meta + image + page + ink + Authorization
      ManualHttpClient.HttpResult okRes = ManualHttpClient.uploadPromptMultipart(
        pinnedOrigin + "/v1/device/prompts-ok",
        pinnedOrigin,
        "mnl_dev_secret_token",
        "{\\"clientId\\":\\"cid_ok_12345\\"}",
        trustedPrivate,
        imgFile.getAbsolutePath(),
        "lasso.png",
        pageFile.getAbsolutePath(),
        inkFile.getAbsolutePath(),
        5000,
        loopbackFactory
      );
      if (okRes.status != 202) throw new AssertionError("Expected 202, got " + okRes.status);
      if (!"Bearer mnl_dev_secret_token".equals(receivedUploadAuth.get())) {
        throw new AssertionError("Missing Authorization header on upload");
      }
      String rawBody = receivedUploadBody.get();
      if (!rawBody.contains("name=\\"meta\\"") || !rawBody.contains("cid_ok_12345")
          || !rawBody.contains("name=\\"image\\"; filename=\\"lasso.png\\"")
          || !rawBody.contains("name=\\"page\\"; filename=\\"context-page.png\\"")
          || !rawBody.contains("name=\\"ink\\"")) {
        throw new AssertionError("Incomplete multipart upload payload");
      }

      // 5. Security guards: OriginGuard, PathGuard (no arbitrary file access), PNG check, CRLF token check
      try {
        ManualHttpClient.requestJson("GET", "http://machine.example.ts.net:8443/v1/health", pinnedOrigin, null, null, 5000, loopbackFactory);
        throw new AssertionError("HTTP must fail OriginGuard");
      } catch (SecurityException expected) {}

      try {
        ManualHttpClient.requestJson("GET", "https://evil.example:8443/v1/health", pinnedOrigin, null, null, 5000, loopbackFactory);
        throw new AssertionError("Cross-origin must fail OriginGuard");
      } catch (SecurityException expected) {}

      try {
        ManualHttpClient.requestJson("GET", pinnedOrigin + "/v1/device/projects", pinnedOrigin, "tok\\r\\nX-Injected: 1", null, 5000, loopbackFactory);
        throw new AssertionError("CRLF in bearer token must fail");
      } catch (SecurityException expected) {}

      try {
        ManualHttpClient.uploadPromptMultipart(
          pinnedOrigin + "/v1/device/prompts-ok",
          pinnedOrigin,
          "mnl_dev_ok",
          "{\\"clientId\\":\\"cid_12345678\\"}",
          trustedPrivate,
          outsideFile.getAbsolutePath(),
          "page.png",
          null,
          null,
          5000,
          loopbackFactory
        );
        throw new AssertionError("File outside trusted private root must fail PathGuard");
      } catch (SecurityException expected) {}

      try {
        ManualHttpClient.uploadPromptMultipart(
          pinnedOrigin + "/v1/device/prompts-ok",
          pinnedOrigin,
          "mnl_dev_ok",
          "{\\"clientId\\":\\"cid_12345678\\"}",
          trustedPrivate,
          notPngFile.getAbsolutePath(),
          "page.png",
          null,
          null,
          5000,
          loopbackFactory
        );
        throw new AssertionError("Non-PNG upload file must fail");
      } catch (ManualHttpClient.InvalidUploadFileException expected) {}

      System.out.println("JAVA_HTTP_REDIRECT_OK");
    } finally {
      server.stop(0);
    }
  }
}
`,
      );
      execFileSync(javacBin, ["--release", "11", "-cp", classesDir, "-d", harnessDir, testJava], {
        stdio: "pipe",
      });
      const cpSep = process.platform === "win32" ? ";" : ":";

      const out = execFileSync(
        javaBin,
        [
          "-cp",
          `${classesDir}${cpSep}${harnessDir}`,
          "HttpRedirectCheck",
          harnessDir,
          pngFixturePath,
        ],
        { encoding: "utf8" },
      );

      assert.match(out, /JAVA_HTTP_REDIRECT_OK/);
    } finally {
      rmSync(harnessDir, { recursive: true, force: true });
    }
  });
});

describe("review round 1 guards (P1 certainty, P3 nativeHttp wiring, P4 removed section, P6 stable polling)", () => {
  it("P1: evaluates binding certainty for free notebooks (incl. equal-page-count reorder) vs dedicated section notes", () => {
    const freeNoteBinding = {
      pageKey: "pk_11111111111111111111111111111111",
      mode: "page" as const,
      fileKind: "NOTE" as const,
      page: 0,
      notePath: "/storage/emulated/0/Note/Free.note",
      projectKey: "locus",
      noteTotalPages: 2,
      updatedAt: "2026-12-15T10:00:00Z",
    };

    // Same page count (e.g. after reordering page 0 and page 1): STILL uncertain on free NOTE!
    assert.deepEqual(evaluateBindingCertainty("NOTE", 0, 2, freeNoteBinding), {
      bindingUncertain: true,
      structureChanged: false,
    });
    // Page inserted (totalPages 2 -> 3): uncertain AND structureChanged!
    assert.deepEqual(evaluateBindingCertainty("NOTE", 0, 3, freeNoteBinding), {
      bindingUncertain: true,
      structureChanged: true,
    });

    // Dedicated Manual section note: one-tap when unaltered, protected when structure altered!
    const sectionBinding = {
      pageKey: "pk_22222222222222222222222222222222",
      mode: "section" as const,
      fileKind: "NOTE" as const,
      page: 1,
      notePath: "/storage/emulated/0/Note/Manual/doc/sec_r1.note",
      documentId: "doc_1",
      revision: 1,
      sectionId: "expenses",
      sessionId: "ses_1",
      pageIndex: 1,
      pageCount: 2,
      updatedAt: "2026-12-15T10:00:00Z",
    };

    assert.deepEqual(evaluateBindingCertainty("NOTE", 1, 2, sectionBinding), {
      bindingUncertain: false,
      structureChanged: false,
    });
    assert.deepEqual(evaluateBindingCertainty("NOTE", 1, 3, sectionBinding), {
      bindingUncertain: true,
      structureChanged: true,
    });
    assert.deepEqual(evaluateBindingCertainty("NOTE", 1, undefined, sectionBinding), {
      bindingUncertain: true,
      structureChanged: true,
    });

    // Fixed-page DOC keeps one-tap send once bound
    assert.deepEqual(
      evaluateBindingCertainty("DOC", 2, undefined, {
        ...freeNoteBinding,
        fileKind: "DOC",
        page: 2,
      }),
      { bindingUncertain: false, structureChanged: false },
    );
  });

  it("P3: requires nativeHttp in production (no insecure global fetch fallback) and routes JSON + multipart natively", async () => {
    assert.throws(
      () => new ManualApiClient({ allowLoopbackHttp: false }),
      /nativeHttp/i,
      "production ManualApiClient without nativeHttp must throw instead of falling back to RN fetch",
    );

    const calls: string[] = [];

    const fakeNativeHttp = {
      async requestJson(
        method: "GET" | "POST",
        url: string,
        expectedOrigin: string,
        bearerToken: string | null,
        jsonBody: string | null,
      ) {
        calls.push(
          `json:${method}:${url}:${expectedOrigin}:${bearerToken ?? "none"}:${jsonBody ?? ""}`,
        );

        if (url.endsWith("/v1/pair")) {
          const err = new Error("Redirect blocked (HTTP 307)") as Error & { code?: string };
          err.code = "HTTP_REDIRECT_BLOCKED";
          throw err;
        }

        return {
          status: 200,
          body: JSON.stringify({ projects: [{ key: "locus", label: "Locus" }] }),
        };
      },
      async uploadPromptMultipart(
        url: string,
        expectedOrigin: string,
        bearerToken: string | null,
        _metaJson: string,
        imageAbsPath: string,
        imageFileName: string,
        pageAbsPath: string | null,
        inkAbsPath: string | null,
      ) {
        calls.push(
          `upload:${url}:${expectedOrigin}:${bearerToken}:${imageAbsPath}:${imageFileName}:${pageAbsPath ?? ""}:${inkAbsPath ?? ""}`,
        );

        return {
          status: 202,
          body: JSON.stringify({
            prompt: {
              id: "ann_native_1",
              clientId: "cid_native_1",
              kind: "page",
              status: "queued",
              reason: null,
              sessionId: "ses_native_1",
              documentId: null,
              revision: null,
              sectionId: null,
              resolvedRevision: null,
              createdAt: "2026-12-15T10:00:00Z",
            },
            replayed: false,
          }),
        };
      },
    };

    const api = new ManualApiClient({ allowLoopbackHttp: false, nativeHttp: fakeNativeHttp });
    assert.equal(api.usesNativeHttp, true);

    const auth = {
      origin: "https://machine.example.ts.net:8443",
      deviceId: "dev_1",
      token: "mnl_dev_tok",
      deviceName: "Nomad",
      pairedAt: "2026-12-15T10:00:00Z",
    };

    const projs = await api.listProjects(auth);
    assert.equal(projs.length, 1);

    // Redirect rejection from native module maps to non-retryable redirect_blocked error
    await assert.rejects(
      () => api.pair(auth.origin, "ABCD-1234", "Nomad"),
      (err: unknown) =>
        err instanceof ManualApiError &&
        err.code === "redirect_blocked" &&
        err.isRetryable === false,
    );

    // Multipart upload streams file paths natively without loading images/ink into JS
    const sent = await api.sendPrompt(auth, {
      meta: {
        clientId: "cid_native_1",
        kind: "page",
        target: { pageKey: "pk_0123456789abcdef0123456789abcdef", projectKey: "locus" },
        page: { fileKind: "NOTE", page: 0 },
      },
      imagePath: "/data/plugins/manualnomad00001/data/outbox/img.png",
      inkPath: "/data/plugins/manualnomad00001/data/outbox/ink.json",
    });

    assert.equal(sent.status, 202);
    assert.ok(
      calls.some((c) =>
        c.startsWith("upload:https://machine.example.ts.net:8443/v1/device/prompts:"),
      ),
    );
    assert.ok(calls.some((c) => c.endsWith("/outbox/ink.json")));

    // App.tsx must wire createNativeHttpBridge() into ManualApiClient with allowLoopbackHttp: false
    const appSrc = readFileSync(join(PLUGIN_ROOT, "App.tsx"), "utf8");
    assert.match(appSrc, /createNativeHttpBridge\(\)/);
    assert.match(
      appSrc,
      /new ManualApiClient\(\{\s*allowLoopbackHttp:\s*false,\s*nativeHttp\s*\}\)/,
    );
  });

  it("P4: SheetView section selector never falls back to sections[0] when bound section was removed", () => {
    const rev2 = {
      documentId: "doc_1",
      sessionId: "ses_1",
      title: "Plan",
      revision: 2,
      latestRevision: 2,
      createdAt: "2026-12-15T10:00:00Z",
      sections: [
        {
          id: "intro",
          title: "Introduction",
          body: "Intro text",
          png: "/v1/device/documents/doc_1/revisions/2/sections/intro.png",
          annotations: [],
        },
      ],
    };

    const boundToRemoved = {
      pageKey: "pk_33333333333333333333333333333333",
      mode: "section" as const,
      fileKind: "NOTE" as const,
      page: 0,
      notePath: "/storage/emulated/0/Note/Manual/doc_1/removed_r1.note",
      documentId: "doc_1",
      revision: 1,
      sectionId: "old_removed_sec",
      sectionTitle: "Old Section",
      sessionId: "ses_1",
      updatedAt: "2026-12-15T09:00:00Z",
    };

    const selRemoved = selectSheetSection(rev2, boundToRemoved);
    assert.equal(selRemoved.section, null, "must NOT fall back to sections[0]");
    assert.equal(selRemoved.removedInRevision, 2);
    assert.equal(selRemoved.removedSectionId, "old_removed_sec");
    assert.equal(selRemoved.removedSectionTitle, "Old Section");

    // Present section resolves normally
    const selPresent = selectSheetSection(rev2, { ...boundToRemoved, sectionId: "intro" });
    assert.equal(selPresent.section?.id, "intro");
    assert.equal(selPresent.removedInRevision, null);

    // Unbound / blank page still shows sections[0]
    const selBlank = selectSheetSection(rev2, null);
    assert.equal(selBlank.section?.id, "intro");
    assert.equal(selBlank.removedInRevision, null);

    // SheetView renders explicit removed-section message without opening another section
    const sheetSrc = readFileSync(join(PLUGIN_ROOT, "src", "ui", "SheetView.tsx"), "utf8");
    assert.match(sheetSrc, /selectSheetSection/);
    assert.match(sheetSrc, /Section removed in v\{sectionSelection\.removedInRevision\}/);
  });

  it("P6: App.tsx foreground polling effect depends on stable primitive authToken/authRevoked", () => {
    const appSrc = readFileSync(join(PLUGIN_ROOT, "App.tsx"), "utf8");
    assert.match(appSrc, /const authToken = snap\.auth\?\.token \?\? null;/);
    assert.match(appSrc, /const authRevoked = Boolean\(snap\.auth\?\.revoked\);/);
    assert.match(appSrc, /\}, \[controller, isForeground, authToken, authRevoked\]\);/);
    assert.ok(
      !/\}, \[controller, isForeground, snap\.auth\]\);/.test(appSrc),
      "polling effect must not depend on recreated snap.auth object reference",
    );
  });

  it("extracts Error messages safely without instanceof, rejects arbitrary objects, and preserves token redaction", async () => {
    assert.equal(getErrorMessage(new Error("boom"), "fallback"), "boom");
    assert.equal(getErrorMessage(new TypeError("bad type"), "fallback"), "bad type");
    assert.equal(
      getErrorMessage(
        new ManualApiError({ status: 500, code: "err", message: "api failure" }),
        "fallback",
      ),
      "api failure",
    );
    assert.equal(getErrorMessage(new DOMException("aborted", "AbortError"), "fallback"), "aborted");
    assert.equal(
      getErrorMessage(runInNewContext('new Error("cross-realm")'), "fallback"),
      "cross-realm",
    );
    assert.equal(getErrorMessage(new Error(""), "fallback"), "fallback");

    // Plain objects, forged toStringTag, and mutated non-string error messages must fall back safely.
    assert.equal(isErrorValue({ message: "spoofed" }), false);
    assert.equal(getErrorMessage({ message: "spoofed" }, "fallback"), "fallback");
    assert.equal(
      getErrorMessage({ [Symbol.toStringTag]: "Error", message: "forged" }, "fallback"),
      "fallback",
    );
    assert.equal(
      getErrorMessage(Object.assign(new Error("ok"), { message: { leaked: true } }), "fallback"),
      "fallback",
    );
    assert.equal(getErrorMessage("raw string", "fallback"), "fallback");
    assert.equal(getErrorMessage(null, "fallback"), "fallback");

    const secretToken = "mnl_dev_secret_token_999";

    const client = new ManualApiClient({
      allowLoopbackHttp: true,
      fetchImpl: async () => {
        throw new Error(`request failed with Bearer ${secretToken}`);
      },
    });

    await assert.rejects(
      () =>
        client.listProjects({
          origin: "http://127.0.0.1:8787",
          deviceId: "dev_1",
          token: secretToken,
          deviceName: "Nomad",
          pairedAt: "2026-12-16T00:00:00Z",
        }),
      (cause: unknown) => {
        const msg = getErrorMessage(cause, "");
        assert.ok(msg.includes("[redacted]"));
        assert.ok(!msg.includes(secretToken));

        return true;
      },
    );
  });

  it("formats all five outbox states cleanly without exposing raw enum values or retry jargon", () => {
    assert.equal(formatOutboxState("pending"), "Waiting");
    assert.equal(formatOutboxState("sending"), "Sending");
    assert.equal(formatOutboxState("error"), "Failed");
    assert.equal(formatOutboxState("blocked_origin_mismatch"), "Blocked");
    assert.equal(formatOutboxState("auth_required"), "Pair again");

    const outboxSrc = readFileSync(join(PLUGIN_ROOT, "src", "ui", "OutboxView.tsx"), "utf8");
    assert.match(outboxSrc, /formatOutboxState\(item\.state\)/);
    assert.ok(!/\{item\.state\}/.test(outboxSrc));
    assert.ok(!/idempotent/i.test(outboxSrc));
  });
});
