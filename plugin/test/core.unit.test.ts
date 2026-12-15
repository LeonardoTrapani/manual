import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { computePageKey, generateClientId, sha256Hex } from '../build/test-dist/core/crypto.js';
import { normalizeOrigin, resolvePinnedUrl } from '../build/test-dist/core/origin.js';
import { extractDocPageInk, safeAccessorSize } from '../build/test-dist/core/docInk.js';
import {
  BUTTON_ID_MANUAL,
  BUTTON_ID_SEND_LASSO,
  BUTTON_ID_SEND_PAGE,
  HostActionQueue,
} from '../build/test-dist/bridge/eventBus.js';
import { decodePng, getPixel, makeUnmarkedDocPagePng } from './pngCodec.ts';
import { FakeSupernoteHost, makeSdkAccessor, NodeNativeStorage } from './nodeAdapters.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

describe('crypto & origin security guards', () => {
  it('computes standard SHA-256 and opaque path-free pageKey', () => {
    assert.equal(
      sha256Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const pk1 = computePageKey('/storage/emulated/0/Note/My Sketch.note', 0);
    const pk2 = computePageKey('/storage/emulated/0/Note/My Sketch.note', 1);
    assert.match(pk1, /^pk_[a-f0-9]{32}$/);
    assert.notEqual(pk1, pk2);
    assert.ok(!pk1.includes('Sketch') && !pk1.includes('/'));

    const cid = generateClientId();
    assert.match(cid, /^[A-Za-z0-9_-]{8,64}$/);
  });

  it('enforces HTTPS origin pinning and blocks cross-origin/credential leaks', () => {
    assert.equal(
      normalizeOrigin('https://machine.example.ts.net:8443/'),
      'https://machine.example.ts.net:8443',
    );
    assert.equal(
      normalizeOrigin('https://machine.example.ts.net:443'),
      'https://machine.example.ts.net',
    );
    assert.throws(() => normalizeOrigin('http://machine.example.ts.net:8443'));
    assert.throws(() => normalizeOrigin('https://user:pass@machine.example.ts.net:8443'));
    assert.throws(() => normalizeOrigin('https://machine.example.ts.net:8443/subpath'));

    assert.equal(
      resolvePinnedUrl('https://machine.example.ts.net:8443', '/v1/device/projects'),
      'https://machine.example.ts.net:8443/v1/device/projects',
    );
    assert.throws(() =>
      resolvePinnedUrl('https://machine.example.ts.net:8443', '//evil.example/steal'),
    );
    assert.throws(() =>
      resolvePinnedUrl('https://machine.example.ts.net:8443', 'https://evil.example/steal'),
    );
  });
});

describe('cold-start & warm-start event queue', () => {
  it('buffers cold-start button events until attach and deduplicates rapid repeats', () => {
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
    assert.deepEqual(received, ['send_page', 'send_lasso', 'open_settings']);

    // Warm start: delivered immediately
    clock += 500;
    queue.pushButton(BUTTON_ID_MANUAL);
    assert.deepEqual(received, ['send_page', 'send_lasso', 'open_settings', 'open_panel']);
    detach();
  });
});

describe('DOC ink extraction & PNG pixel compositing', () => {
  let tmpDir: string;
  let storage: NodeNativeStorage;
  let host: FakeSupernoteHost;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'manual-doc-ink-'));
    storage = new NodeNativeStorage(join(tmpDir, 'files'), join(tmpDir, 'external'));
    host = new FakeSupernoteHost(join(tmpDir, 'plugin'));
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles sn-plugin-lib size() === -1 quirk on empty accessors', async () => {
    const empty = makeSdkAccessor<number>([]);
    assert.equal(await empty.size(), -1);
    assert.equal(await safeAccessorSize(empty), 0);
  });

  it('overlays ONLY valid strokes onto an unmarked DOC PNG fixture, omitting flagDraw=false and erased trails', async () => {
    const W = 702;
    const H = 936;
    const basePngPath = join(tmpDir, 'doc-unmarked.png');
    writeFileSync(basePngPath, makeUnmarkedDocPagePng(W, H));

    // Verify base DOC fixture is completely unmarked white in drawing region (y = 200, 350, 500, 650).
    const baseImg = decodePng(readFileSync(basePngPath));
    for (const y of [200, 350, 500, 650]) {
      assert.deepEqual(getPixel(baseImg, 350, y), [255, 255, 255, 255]);
    }

    host.docElements = [
      // Stroke 1: valid black horizontal line at y = 200 (x = 100..600), empty eraseLineTrailNums (size === -1!)
      {
        uuid: 'el-1',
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
        uuid: 'el-2',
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
        uuid: 'el-3',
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
        uuid: 'el-4',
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

    const extracted = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, {
      width: W,
      height: H,
    });
    assert.equal(extracted.ok, true);
    if (!extracted.ok) return;
    assert.equal(extracted.strokeCount, 2, 'only stroke 1 and stroke 2 are visible');
    assert.equal(extracted.segmentCount, 3, 'stroke 1 (1 seg) + stroke 2 (2 visible segs)');
    assert.equal(extracted.erasedTrailCount, 1);
    // All 4 elements recycled cleanly
    assert.deepEqual(host.recycledUuids.slice(-4), ['el-1', 'el-2', 'el-3', 'el-4']);

    const out = await storage.compositeDocInkPng(
      basePngPath,
      extracted.strokes,
      W,
      H,
      host.pluginDir,
      'outbox/doc_composited.png',
    );
    const comp = decodePng(readFileSync(out.path));

    // Stroke 1 visible pixel (x=350, y=200) is black
    const s1Px = getPixel(comp, 350, 200);
    assert.ok(s1Px[0] < 20 && s1Px[1] < 20 && s1Px[2] < 20, `expected dark ink on stroke 1, got ${s1Px}`);

    // Stroke 2 left segment (x=160, y=350) & right segment (x=540, y=350) are black
    assert.ok(getPixel(comp, 160, 350)[0] < 20, 'stroke 2 left visible segment drawn');
    assert.ok(getPixel(comp, 540, 350)[0] < 20, 'stroke 2 right visible segment drawn');
    // Stroke 2 erased gap (x=350, y=350) MUST remain untouched white!
    assert.deepEqual(getPixel(comp, 350, 350), [255, 255, 255, 255], 'flagDraw=false gap must remain white');

    // Stroke 3 (erased by eraseLineTrailNums=[3]) MUST remain untouched white!
    assert.deepEqual(getPixel(comp, 350, 500), [255, 255, 255, 255], 'erased trail #3 must remain white');

    // Eraser trail #4 itself MUST NOT be drawn!
    assert.deepEqual(getPixel(comp, 350, 650), [255, 255, 255, 255], 'eraser trail #4 must not draw ink');
  });

  it('blocks ambiguous DOC pages and suggests Lasso (generateLassoPreview)', async () => {
    const W = 702;
    const H = 936;

    // Case A: flagDraw length mismatch
    host.docElements = [
      {
        uuid: 'amb-1',
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([{ x: 10, y: 10 }, { x: 20, y: 20 }]),
          flagDraw: makeSdkAccessor([true]), // mismatch: 1 != 2
          eraseLineTrailNums: makeSdkAccessor([]),
        },
      },
    ];
    const resFlag = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resFlag.ok, false);
    if (!resFlag.ok) {
      assert.equal(resFlag.reason, 'flag_draw_mismatch');
      assert.equal(resFlag.suggestLasso, true);
    }

    // Case B: coordinates look EMR-scaled (out of Android pixel bounds)
    host.docElements = [
      {
        uuid: 'amb-2',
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
    const resScale = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resScale.ok, false);
    if (!resScale.ok) {
      assert.equal(resScale.reason, 'coordinate_scale_mismatch');
      assert.equal(resScale.suggestLasso, true);
    }

    // Case C: unsupported element type (e.g. TYPE_PICTURE = 200)
    host.docElements = [{ uuid: 'amb-3', type: 200, numInPage: 1 }];
    const resType = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resType.ok, false);
    if (!resType.ok) {
      assert.equal(resType.reason, 'unsupported_elements');
      assert.equal(resType.suggestLasso, true);
    }

    // Case D: getMarkPages indicates marks on page, but getElements returns empty
    host.docElements = [];
    host.markPages = [0];
    const resMissing = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resMissing.ok, false);
    if (!resMissing.ok) {
      assert.equal(resMissing.reason, 'marks_missing_from_elements');
      assert.equal(resMissing.suggestLasso, true);
    }
    host.markPages = [];
  });
});

describe('Java native PathGuard & OriginGuard (JVM verification)', () => {
  it('enforces path confinement and HTTPS origin pinning in compiled Java bytecode', () => {
    const classesDir = join(PLUGIN_ROOT, 'build', 'native', 'classes');
    if (!existsSync(join(classesDir, 'io', 'manual', 'plugin', 'PathGuard.class'))) {
      // Skip only if native classes haven't been compiled yet; CI runs build:native first.
      return;
    }
    const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
    const javacBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'javac') : 'javac';
    const harnessDir = mkdtempSync(join(tmpdir(), 'manual-java-guard-test-'));
    try {
      const testJava = join(harnessDir, 'GuardCheck.java');
      writeFileSync(
        testJava,
        `import io.manual.plugin.OriginGuard;
import io.manual.plugin.PathGuard;
import java.io.File;
public class GuardCheck {
  public static void main(String[] args) throws Exception {
    File root = new File(args[0]);
    File ok = PathGuard.resolvePrivateFile(root.getAbsolutePath(), "state/manual-state.json");
    if (!ok.getPath().endsWith("manual-state.json")) throw new AssertionError("bad private path");
    try {
      PathGuard.resolvePrivateFile(root.getAbsolutePath(), "../escape.txt");
      throw new AssertionError("traversal should fail");
    } catch (SecurityException expected) {}
    try {
      PathGuard.resolvePublicWorkspaceFile(root.getAbsolutePath(), "Document", "a.png");
      throw new AssertionError("disallowed subdir should fail");
    } catch (SecurityException expected) {}
    File tile = PathGuard.resolvePublicWorkspaceFile(root.getAbsolutePath(), "MyStyle/Manual", "doc_p0.png");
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
      execFileSync(javacBin, ['--release', '11', '-cp', classesDir, '-d', harnessDir, testJava], {
        stdio: 'pipe',
      });
      const cpSep = process.platform === 'win32' ? ';' : ':';
      const out = execFileSync(
        javaBin,
        ['-cp', `${classesDir}${cpSep}${harnessDir}`, 'GuardCheck', harnessDir],
        { encoding: 'utf8' },
      );
      assert.match(out, /JAVA_GUARDS_OK/);
    } finally {
      rmSync(harnessDir, { recursive: true, force: true });
    }
  });
});
