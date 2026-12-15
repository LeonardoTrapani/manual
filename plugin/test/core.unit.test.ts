import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import {
  computePageKey,
  generateClientId,
  makeUniqueFileToken,
  sha256Hex,
} from '../build/test-dist/core/crypto.js';
import { normalizeOrigin, resolvePinnedUrl } from '../build/test-dist/core/origin.js';
import { extractDocPageInk, safeAccessorSize } from '../build/test-dist/core/docInk.js';
import {
  describePromptStatusIt,
  getLatestSectionAnnotation,
  ManualController,
  PERM_FILE_WRITE,
  PERM_INTERNET,
  selectSectionInkPath,
  selectSectionPrompts,
} from '../build/test-dist/core/controller.js';
import { ManualApiClient } from '../build/test-dist/core/apiClient.js';
import {
  BUTTON_ID_MANUAL,
  BUTTON_ID_SEND_LASSO,
  BUTTON_ID_SEND_PAGE,
  HostActionQueue,
} from '../build/test-dist/bridge/eventBus.js';
import { decodePng, getPixel, makeSyntheticSketchPng, makeUnmarkedDocPagePng } from './pngCodec.ts';
import {
  FakeSupernoteHost,
  makeNodeMultipartBuilder,
  makeSdkAccessor,
  MANIFEST_PLUGIN_ID,
  NodeNativeStorage,
} from './nodeAdapters.ts';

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

  it('produces collision-free unique file tokens for 64-char IDs sharing a 48-char prefix', () => {
    const prefix = 'a'.repeat(50);
    const idA = `${prefix}_section_alpha`;
    const idB = `${prefix}_section_beta1`;
    assert.equal(idA.length, 64);
    assert.equal(idB.length, 64);
    const tokA = makeUniqueFileToken(idA, 'section');
    const tokB = makeUniqueFileToken(idB, 'section');
    assert.notEqual(tokA, tokB);
    assert.match(tokA, /^[A-Za-z0-9_-]+_[a-f0-9]{12}$/);
    assert.match(tokB, /^[A-Za-z0-9_-]+_[a-f0-9]{12}$/);

    // Case-only and punctuation-only variants must also never collide on case-insensitive FS.
    const tokUpper = makeUniqueFileToken('Summary', 'section');
    const tokLower = makeUniqueFileToken('summary', 'section');
    assert.notEqual(tokUpper.toLowerCase(), tokLower.toLowerCase());
    assert.notEqual(makeUniqueFileToken('sec-1'), makeUniqueFileToken('sec_1'));
  });

  it('registers lasso editDataTypes with geometric shapes (5) and documents sideload steps', () => {
    const indexSrc = readFileSync(join(PLUGIN_ROOT, 'index.js'), 'utf8');
    assert.match(indexSrc, /editDataTypes:\s*\[\s*0,\s*1,\s*2,\s*3,\s*4,\s*5\s*\]/);

    const readmeSrc = readFileSync(join(PLUGIN_ROOT, 'README.md'), 'utf8');
    assert.ok(readmeSrc.includes('MyStyle'), 'README must mention MyStyle folder');
    assert.ok(
      readmeSrc.includes('Settings → Apps → Plugins → Add Plugin'),
      'README must include Settings → Apps → Plugins → Add Plugin instructions',
    );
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
    host = new FakeSupernoteHost(storage.pluginDir);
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
    const captureDir = join(storage.privateRoot, 'capture');
    mkdirSync(captureDir, { recursive: true });
    const basePngPath = join(captureDir, 'doc-unmarked.png');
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
      storage.privateRoot,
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

    // Case E: incomplete eraseLineTrailNums (getRange returns fewer items than size())
    host.docElements = [
      {
        uuid: 'amb-erase-short',
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([{ x: 10, y: 10 }, { x: 20, y: 20 }]),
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
    const resShortErase = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resShortErase.ok, false);
    if (!resShortErase.ok) {
      assert.equal(resShortErase.reason, 'incomplete_erase_trails');
      assert.equal(resShortErase.suggestLasso, true);
    }

    // Case F: incomplete flagDraw (getRange returns fewer booleans than size() / non-boolean entry)
    host.docElements = [
      {
        uuid: 'amb-flag-short',
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: makeSdkAccessor([{ x: 10, y: 10 }, { x: 20, y: 20 }]),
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
    const resShortFlag = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resShortFlag.ok, false);
    if (!resShortFlag.ok) {
      assert.equal(resShortFlag.reason, 'flag_draw_mismatch');
      assert.equal(resShortFlag.suggestLasso, true);
    }

    // Case G: accessor throws read error -> blocked with read_error + elements still recycled
    const recycledBefore = host.recycledUuids.length;
    host.docElements = [
      {
        uuid: 'amb-throw',
        type: 0,
        numInPage: 1,
        stroke: {
          penColor: 0,
          penType: 10,
          points: {
            async size() {
              throw new Error('IPC binder failure');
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
    const resReadErr = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    assert.equal(resReadErr.ok, false);
    if (!resReadErr.ok) {
      assert.equal(resReadErr.reason, 'read_error');
      assert.equal(resReadErr.suggestLasso, true);
    }
    assert.equal(host.recycledUuids[recycledBefore], 'amb-throw');

    // Case H: getMarkPages failure must NOT be ignored when 0 strokes found
    host.docElements = [];
    host.markPagesResponseOverride = { success: false, error: { code: 500, message: 'mark read error' } };
    const resMarkFail = await extractDocPageInk(host, '/storage/emulated/0/Document/spec.pdf', 0, { width: W, height: H });
    host.markPagesResponseOverride = null;
    assert.equal(resMarkFail.ok, false);
    if (!resMarkFail.ok) {
      assert.equal(resMarkFail.reason, 'marks_check_failed');
      assert.equal(resMarkFail.suggestLasso, true);
    }
  });
});

describe('state resilience, section ink isolation & service status mapping', () => {
  it('refuses to wipe corrupted or oversized state on init and blocks writing >4MB state', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'manual-state-guard-'));
    try {
      const st = new NodeNativeStorage(join(tmp, 'files'), join(tmp, 'external'));
      const h = new FakeSupernoteHost(st.pluginDir);
      const api = new ManualApiClient({ allowLoopbackHttp: true });

      // Write corrupted JSON to state file
      const stateFile = join(st.privateRoot, 'state', 'manual-state.json');
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, '{corrupted_json', 'utf8');

      const ctrl = new ManualController(h, st, api);
      await assert.rejects(() => ctrl.init(), /corrotto/i);
      // Original file must remain intact (never overwritten with emptyState!)
      assert.equal(readFileSync(stateFile, 'utf8'), '{corrupted_json');

      // Oversized (>4MB) state file must also reject init without wiping
      writeFileSync(stateFile, 'x'.repeat(4 * 1024 * 1024 + 64), 'utf8');
      const ctrl2 = new ManualController(h, st, api);
      await assert.rejects(() => ctrl2.init(), /maximum allowed size|leggere lo stato/i);
      assert.ok(readFileSync(stateFile).byteLength > 4 * 1024 * 1024);

      // Direct writePrivateText > 4MB is rejected before writing
      await assert.rejects(
        () => st.writePrivateText(st.privateRoot, 'state/too-big.json', 'a'.repeat(4 * 1024 * 1024 + 1)),
        /maximum allowed size/i,
      );
      assert.equal(existsSync(join(st.privateRoot, 'state', 'too-big.json')), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('confines private storage strictly to PluginManager.getPluginDirPath()/data matching manifest pluginID', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'manual-sdk-scope-'));
    try {
      const filesDir = join(tmp, 'files');
      const st = new NodeNativeStorage(filesDir, join(tmp, 'external'));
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
      const aliasPlugins = join(tmp, 'alias-files', 'plugins');
      mkdirSync(aliasPlugins, { recursive: true });
      const aliasPluginDir = join(aliasPlugins, MANIFEST_PLUGIN_ID);
      symlinkSync(st.pluginDir, aliasPluginDir);
      const aliasHost = new FakeSupernoteHost(aliasPluginDir);
      const aliasCtrl = new ManualController(aliasHost, st, api);
      await aliasCtrl.init();

      // Missing getPluginDirPath() is rejected
      const emptyHost = new FakeSupernoteHost('');
      const emptyCtrl = new ManualController(emptyHost, st, api);
      await assert.rejects(() => emptyCtrl.init(), /getPluginDirPath/i);

      // Legacy forbidden filesDir/manual_plugin is rejected
      const legacyHost = new FakeSupernoteHost(join(filesDir, 'manual_plugin'));
      const legacyCtrl = new ManualController(legacyHost, st, api);
      await assert.rejects(() => legacyCtrl.init(), /Untrusted private storage root/i);

      // Different pluginID directory is rejected
      const wrongIdHost = new FakeSupernoteHost(join(filesDir, 'plugins', 'otherplugin99999'));
      const wrongIdCtrl = new ManualController(wrongIdHost, st, api);
      await assert.rejects(() => wrongIdCtrl.init(), /Untrusted private storage root/i);

      // Direct access to plugin root (without /data subdir) or legacy manual_plugin is rejected
      await assert.rejects(
        () => st.writePrivateText(st.pluginDir, 'PluginConfig.json', '{}'),
        /Untrusted private storage root/i,
      );
      await assert.rejects(
        () => st.writePrivateText(join(filesDir, 'manual_plugin'), 'state/manual-state.json', '{}'),
        /Untrusted private storage root/i,
      );

      // Foreign source files (cache, legacy manual_plugin, plugin root manifest) are rejected
      const foreignPng = makeSyntheticSketchPng(32, 32);
      const cacheFile = join(tmp, 'cache', 'leaked.png');
      mkdirSync(dirname(cacheFile), { recursive: true });
      writeFileSync(cacheFile, foreignPng);
      await assert.rejects(
        () => st.copyFileToPrivate(cacheFile, st.privateRoot, 'outbox/x.png'),
        /Untrusted source file path/i,
      );
      const rootManifestFile = join(st.pluginDir, 'PluginConfig.json');
      writeFileSync(rootManifestFile, '{}', 'utf8');
      await assert.rejects(() => st.fileInfo(rootManifestFile), /Untrusted source file path/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('requests FILE:WRITE before saveCurrentNote even after an expired one-time session', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'manual-save-perm-'));
    try {
      const st = new NodeNativeStorage(join(tmp, 'files'), join(tmp, 'external'));
      const h = new FakeSupernoteHost(st.pluginDir);
      h.currentFilePath = join(st.externalStorageDir, 'Note', 'Draft.note');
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
              id: 'ann_perm_1',
              clientId: 'cid_perm_1',
              kind: 'page',
              status: 'queued',
              reason: null,
              sessionId: 'ses_perm_1',
              documentId: null,
              revision: null,
              sectionId: null,
              resolvedRevision: null,
              createdAt: '2026-12-15T10:00:00Z',
            },
            replayed: false,
          }),
          { status: 202, headers: { 'content-type': 'application/json' } },
        );

      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        fetchImpl: fakeFetch,
        buildMultipartFile: makeNodeMultipartBuilder(),
      });

      // Seed paired auth state in private storage
      await st.writePrivateText(
        st.privateRoot,
        'state/manual-state.json',
        JSON.stringify({
          version: 1,
          auth: {
            origin: 'http://127.0.0.1:9999',
            deviceId: 'dev_perm',
            token: 'mnl_dev_perm',
            deviceName: 'Nomad',
            pairedAt: '2026-12-15T09:00:00Z',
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

      const deniedPage = await ctrl.sendGesture('page', { projectKey: 'locus' });
      assert.equal(deniedPage.outcome, 'permission_denied');
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(!h.callLog.includes('saveCurrentNote'), 'saveCurrentNote must not run when FILE:WRITE denied');

      // Lasso on NOTE also requires FILE:WRITE before saveCurrentNote
      h.callLog = [];
      h.requestedPermissions = [];
      const deniedLasso = await ctrl.sendGesture('lasso', { projectKey: 'locus' });
      assert.equal(deniedLasso.outcome, 'permission_denied');
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(!h.callLog.includes('saveCurrentNote'));

      // User grants "Allow this time only" (1) -> saveCurrentNote succeeds
      h.permissions[PERM_FILE_WRITE] = 0;
      h.requestPermissionHandler = (perm) => (perm === PERM_FILE_WRITE ? 1 : 2);
      h.callLog = [];
      h.requestedPermissions = [];
      const okPage = await ctrl.sendGesture('page', { projectKey: 'locus' });
      assert.equal(okPage.outcome, 'sent');
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(h.callLog.includes('saveCurrentNote'));

      // One-time session expires again -> next NOTE send re-checks & re-requests FILE:WRITE!
      h.permissions[PERM_FILE_WRITE] = 0;
      h.callLog = [];
      h.requestedPermissions = [];
      const okSecond = await ctrl.sendGesture('page');
      assert.equal(okSecond.outcome, 'sent');
      assert.ok(h.requestedPermissions.includes(PERM_FILE_WRITE));
      assert.ok(h.callLog.includes('saveCurrentNote'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('requests INTERNET on reopen when one-time session expired without looping automatic dialogs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'manual-poll-perm-'));
    try {
      const st = new NodeNativeStorage(join(tmp, 'files'), join(tmp, 'external'));
      const h = new FakeSupernoteHost(st.pluginDir);
      let docFetches = 0;
      const fakeFetch = async (input: string) => {
        if (input.includes('/v1/device/documents')) {
          docFetches += 1;
          return new Response(JSON.stringify({ documents: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const api = new ManualApiClient({
        allowLoopbackHttp: true,
        fetchImpl: fakeFetch,
      });

      await st.writePrivateText(
        st.privateRoot,
        'state/manual-state.json',
        JSON.stringify({
          version: 1,
          auth: {
            origin: 'http://127.0.0.1:9999',
            deviceId: 'dev_poll',
            token: 'mnl_dev_poll',
            deviceName: 'Nomad',
            pairedAt: '2026-12-15T09:00:00Z',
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

      await ctrl.pollOnce({ permissionPrompt: 'once_per_session' });
      assert.deepEqual(h.requestedPermissions, [PERM_INTERNET], 'reopen prompts once');
      assert.equal(docFetches, 0);

      // 2. Duplicate reopen event in same foreground session + periodic interval ticks MUST NOT re-prompt!
      await ctrl.pollOnce({ permissionPrompt: 'once_per_session' });
      await ctrl.pollOnce(); // default 'never' (6s foreground interval)
      await ctrl.pollOnce();
      assert.deepEqual(h.requestedPermissions, [PERM_INTERNET], 'no repeated automatic dialogs');
      assert.equal(docFetches, 0);

      // 3. Explicit user refresh tap ('always') prompts once on demand
      h.requestPermissionHandler = () => 0;
      await ctrl.pollOnce({ permissionPrompt: 'always' });
      assert.equal(h.requestedPermissions.length, 2);

      // 4. Plugin closes (foreground session ends) and reopens -> prompts once again; user grants "Allow this time only" (1)
      ctrl.onForegroundSessionEnd();
      h.requestPermissionHandler = () => 1;
      await ctrl.pollOnce({ permissionPrompt: 'once_per_session' });
      assert.equal(h.requestedPermissions.length, 3);
      assert.equal(docFetches, 1, 'poll runs immediately once granted');

      // 5. Subsequent interval poll runs silently without prompting while permission is active
      await ctrl.pollOnce();
      assert.equal(h.requestedPermissions.length, 3);
      assert.equal(docFetches, 2);

      // 6. One-time permission expires later (even if stop event was missed) -> next reopen prompts again!
      h.permissions[PERM_INTERNET] = 0;
      await ctrl.pollOnce({ permissionPrompt: 'once_per_session' });
      assert.equal(h.requestedPermissions.length, 4);
      assert.equal(docFetches, 3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prevents ink from another document leaking into SheetView even when sectionId matches', () => {
    const docBRev = {
      documentId: 'doc_B',
      sessionId: 'ses_B',
      title: 'Doc B',
      revision: 1,
      latestRevision: 1,
      createdAt: '2026-12-15T10:00:00Z',
      sections: [
        {
          id: 'summary',
          title: 'Summary B',
          body: 'Body B',
          png: '/v1/device/documents/doc_B/revisions/1/sections/summary.png',
          annotations: [],
        },
      ],
    };
    const promptFromDocA = {
      id: 'ann_from_doc_A',
      clientId: 'cid_doc_A_001',
      kind: 'page' as const,
      status: 'resolved' as const,
      reason: null,
      sessionId: 'ses_A',
      documentId: 'doc_A',
      revision: 1,
      sectionId: 'summary', // Same sectionId, DIFFERENT document!
      resolvedRevision: 2,
      createdAt: '2026-12-15T09:00:00Z',
    };
    const promptFromSesA = {
      id: 'ann_from_ses_A',
      clientId: 'cid_ses_A_001',
      kind: 'page' as const,
      status: 'delivered' as const,
      reason: null,
      sessionId: 'ses_A',
      documentId: null,
      revision: null,
      sectionId: null,
      resolvedRevision: null,
      createdAt: '2026-12-15T09:05:00Z',
    };
    const cached = {
      ann_from_doc_A: '/private/outbox/doc_A_ink.png',
      ann_from_ses_A: '/private/outbox/ses_A_ink.png',
    };

    const prompts = selectSectionPrompts(docBRev, docBRev.sections[0]!, [promptFromDocA, promptFromSesA]);
    assert.equal(prompts.length, 0);
    const inkPath = selectSectionInkPath(docBRev, docBRev.sections[0]!, [promptFromDocA, promptFromSesA], cached);
    assert.equal(inkPath, null, 'must never display ink from another document or session');

    // When a prompt belongs to doc_B + summary, it IS selected (and newest wins)
    const olderB = {
      ...promptFromDocA,
      id: 'ann_B_old',
      sessionId: 'ses_B',
      documentId: 'doc_B',
      createdAt: '2026-12-15T10:01:00Z',
    };
    const newerB = {
      ...promptFromDocA,
      id: 'ann_B_new',
      sessionId: 'ses_B',
      documentId: 'doc_B',
      createdAt: '2026-12-15T10:05:00Z',
    };
    const secWithAnns = { ...docBRev.sections[0]!, annotations: [olderB, newerB] };
    assert.equal(getLatestSectionAnnotation(secWithAnns, [])?.id, 'ann_B_new');
    assert.equal(
      selectSectionInkPath(docBRev, secWithAnns, [olderB, newerB], {
        ...cached,
        ann_B_old: '/private/outbox/old_B.png',
        ann_B_new: '/private/outbox/new_B.png',
      }),
      '/private/outbox/new_B.png',
    );
  });

  it('describes all service statuses and fixed delivery reasons from latest server contract', () => {
    const base = {
      id: 'ann_1',
      clientId: 'cid_12345678',
      kind: 'page' as const,
      sessionId: 'ses_1',
      documentId: null,
      revision: null,
      sectionId: null,
      resolvedRevision: null,
      createdAt: '2026-12-15T10:00:00Z',
    };
    assert.equal(describePromptStatusIt({ ...base, status: 'queued', reason: 'agent_busy' }).label, 'Agente occupato');
    assert.equal(describePromptStatusIt({ ...base, status: 'delivering', reason: 'reconcile_pending' }).label, 'Verifica consegna');
    assert.equal(describePromptStatusIt({ ...base, status: 'held', reason: 'needs_input' }).label, 'In attesa di risposta');
    assert.equal(describePromptStatusIt({ ...base, status: 'held', reason: 'status_unknown' }).label, 'Stato thread incerto');
    assert.equal(describePromptStatusIt({ ...base, status: 'held', reason: 'host_timeout' }).label, 'Timeout host');

    // Operator-wait T3 MCP OAuth / contract reasons (both held and delivering reconciliation):
    // must point to t3-login / t3-check on the computer and explicitly exclude T3 OAuth on the tablet.
    const authHeld = describePromptStatusIt({ ...base, status: 'held', reason: 'host_auth_required' });
    assert.equal(authHeld.label, 'Accesso T3 richiesto');
    assert.equal(authHeld.tone, 'warn');
    assert.match(authHeld.detail, /t3-login/);
    assert.match(authHeld.detail, /t3-check/);
    assert.match(authHeld.detail, /computer/i);
    assert.match(authHeld.detail, /nessun OAuth T3 sul tablet/i);

    const permHeld = describePromptStatusIt({ ...base, status: 'held', reason: 'host_permission_denied' });
    assert.equal(permHeld.label, 'Permessi T3 insufficienti');
    assert.equal(permHeld.tone, 'warn');
    assert.match(permHeld.detail, /t3-login/);
    assert.match(permHeld.detail, /t3-check/);
    assert.match(permHeld.detail, /computer/i);
    assert.match(permHeld.detail, /nessun OAuth T3 sul tablet/i);

    const unsupHeld = describePromptStatusIt({ ...base, status: 'held', reason: 'host_unsupported' });
    assert.equal(unsupHeld.label, 'T3 non compatibile');
    assert.equal(unsupHeld.tone, 'warn');
    assert.match(unsupHeld.detail, /t3-check/);
    assert.match(unsupHeld.detail, /computer/i);
    assert.match(unsupHeld.detail, /nessun OAuth T3 sul tablet/i);

    assert.equal(
      describePromptStatusIt({ ...base, status: 'delivering', reason: 'host_auth_required' }).label,
      'Accesso T3 richiesto',
    );
    assert.equal(
      describePromptStatusIt({ ...base, status: 'delivering', reason: 'host_permission_denied' }).label,
      'Permessi T3 insufficienti',
    );
    assert.equal(
      describePromptStatusIt({ ...base, status: 'delivering', reason: 'host_unsupported' }).label,
      'T3 non compatibile',
    );

    const notSendable = describePromptStatusIt({ ...base, status: 'failed', reason: 'thread_not_sendable' });
    assert.equal(notSendable.label, 'Thread non scrivibile');
    assert.equal(notSendable.tone, 'error');
    assert.match(notSendable.detail, /sola lettura|archiviato/i);

    assert.equal(describePromptStatusIt({ ...base, status: 'failed', reason: 'delivery_unconfirmed' }).label, 'Consegna non confermata');
    assert.equal(describePromptStatusIt({ ...base, status: 'failed', reason: 'project_not_configured' }).label, 'Progetto rimosso');
    assert.equal(describePromptStatusIt({ ...base, status: 'failed', reason: 'thread_already_bound' }).label, 'Thread già associato');
  });
});

describe('Java native PathGuard & OriginGuard (JVM verification)', () => {
  it('enforces SDK plugin dir confinement, manifest pluginID consistency, no foreign roots, and HTTPS origin pinning', () => {
    const manifestCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'PluginConfig.json'), 'utf8'));
    assert.equal(typeof manifestCfg.pluginID, 'string');
    assert.ok(manifestCfg.pluginID.length > 0, 'PluginConfig.json must define pluginID');

    // Static hygiene check on Java sources: no hardcoded /data/data, host package, legacy manual_plugin, or foreign source roots
    const moduleJava = readFileSync(
      join(PLUGIN_ROOT, 'android-native', 'src', 'io', 'manual', 'plugin', 'ManualStorageModule.java'),
      'utf8',
    );
    const guardJava = readFileSync(
      join(PLUGIN_ROOT, 'android-native', 'src', 'io', 'manual', 'plugin', 'PathGuard.java'),
      'utf8',
    );
    for (const src of [moduleJava, guardJava]) {
      assert.ok(!src.includes('/data/data'), 'Java native code must not hardcode /data/data');
      assert.ok(!src.includes('pluginhost'), 'Java native code must not hardcode host package');
      assert.ok(!src.includes('manual_plugin'), 'Java native code must not reference forbidden filesDir/manual_plugin');
      assert.ok(!src.includes('getCacheDir'), 'Java native code must not allow cacheDir as source root');
      assert.ok(!src.includes('getExternalCacheDir'), 'Java native code must not allow externalCacheDir as source root');
      assert.ok(!src.includes('getExternalFilesDir'), 'Java native code must not allow externalFilesDir as source root');
    }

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
      execFileSync(javacBin, ['--release', '11', '-cp', classesDir, '-d', harnessDir, testJava], {
        stdio: 'pipe',
      });
      const cpSep = process.platform === 'win32' ? ';' : ':';
      const out = execFileSync(
        javaBin,
        ['-cp', `${classesDir}${cpSep}${harnessDir}`, 'GuardCheck', harnessDir, manifestCfg.pluginID],
        { encoding: 'utf8' },
      );
      assert.match(out, /JAVA_GUARDS_OK/);
    } finally {
      rmSync(harnessDir, { recursive: true, force: true });
    }
  });
});
