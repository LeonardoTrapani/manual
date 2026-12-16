# `@manual/supernote-simulator`

Headless Supernote device simulator for testing Manual end to end without physical hardware.

Unlike `FakeSupernoteHost` (which replaces our own `supernoteBridge.ts`), this package sits one layer lower — right where the device begins. It replaces **only**:

1. `sn-plugin-lib` (`src/sdk.ts`)
2. The React Native surface used by `plugin/App.tsx` (`src/reactNative.ts` + `src/reactHost.ts`)
3. `NativeModules.ManualNativeStorage` (`src/nativeStorage.ts`)

Manual's production plugin code (`plugin/index.js`, `plugin/App.tsx`, `plugin/src/runtime/supernoteBridge.ts`, `plugin/src/core/*`, `plugin/src/ui/*`) runs **unmodified** inside a fresh isolated module cache per boot.

## Quick start

Run the full end-to-end story against real `workerd` (Durable Object SQLite + R2) and the official MCP SDK client:

```bash
pnpm simulate
```

Proof artifacts are written to `output/simulator/` (git-ignored):

- Step PNGs (`01-*.png`, `longplan-*.png`, …)
- `timeline.json` (deterministic except generated IDs and timestamps)
- `longplan-summary.json` (assertion summary for the 12-section long-plan scenario)
- `index.html` (self-contained HTML with embedded PNGs)

Run the simulator unit & JVM conformance tests:

```bash
pnpm --filter @manual/supernote-simulator test
```

## Scenario API

```ts
const device = yield * SupernoteDevice.make({ name: "Nomad", network });
yield * device.start();
yield * device.tap("Settings");
yield * device.type("https://machine.example.ts.net:8443", "https://manual.sim.local");
yield * device.type("HA6S-JSAY", pairingCode);
yield * device.tap("Pair");
yield * device.writeOn(0, rolloutInk);
device.lasso({ left: 420, top: 740, right: 1150, bottom: 1300 });
yield * device.pressLassoButton("Send");
yield * device.kill();
yield * device.start();
```

`device.writeOn(page, strokes)` accepts either an array of `StrokeInput` objects or the project's `HandwritingSheet` JSON format (`{ width, height, strokes: [{ id, points: [[x, y, pressure, tMs], ...] }] }`).

## Fidelity & Verification Matrix

Every simulated behavior below is classified by how it is verified:

### Verified against `sn-plugin-lib@0.2.5` types & JS implementation

- `PluginManager.init`, `registerButtonListener`, `registerConfigButtonListener`, `registerLifeStateListener`, `getPluginDirPath`, `openPluginView`, `closePluginView`, `hasPermission`, `requestPermission` (`0` = not granted, `1` = granted once for session, `2` = always granted).
- `PluginCommAPI.registerButton` (type `1` sidebar, type `2` lasso, type `3` text), `getCurrentFilePath`, `getCurrentPage`, `getDeviceType` (`4` = Nomad `1404×1872`, `5` = Manta `1920×2560`), `getLassoRect`, `generateLassoPreview` (writes cropped PNG, returns `{ imagePath, rect, rotateDegree }`).
- `PluginNoteAPI.saveCurrentNote` (requires `FILE:WRITE`; flushes unsaved canvas strokes so `generateNotePng` sees them).
- `PluginDocAPI.generateCurrentDocImage(page, pngPath, size, type)` parameter validation (`page >= 0`, `1 <= width,height <= 5120`, `type in {0, 1}`).
- `PluginFileAPI.getNoteTotalPageNum`, `getPageSize`, `generateNotePng` (validates `.png` suffix, `times` 1×/2× scaling), `getElements`, `getMarkPages`, `createNote` (validates template exists, error `802`), `insertNotePage`, `openFile`.
- `ElementDataAccessor.size()` returning **`-1` when empty** (confirmed directly in `sn-plugin-lib@0.2.5/dist/Element.js`), `getData(index)`, and `element.recycle()` tracking.
- `NativeFileUtils.mkdir`, `fileExists`, `deleteFile`, `listFiles`.

### Verified against our Android Java code (`test/conformance.test.ts`)

`test/conformance.test.ts` compiles our production Java files (`PathGuard.java`, `OriginGuard.java`, `ManualHttpClient.java`) with `javac` and compares them head-to-head against `src/nativeStorage.ts` on identical inputs and real loopback HTTP traffic:

- `OriginGuard.validatePinnedHttpsUrl`: HTTPS-only enforcement, case-insensitive host matching, default `:443` port handling, rejection of `http://`, embedded `user:pass@` credentials, host mismatches, and port mismatches.
- `PathGuard`: private root confinement (`files/plugins/manualnomad00001/data`), public workspace confinement (`Note/Manual` and `MyStyle/Manual` only), `../` traversal rejection, absolute-path rejection, mismatched root rejection, and symlink escape rejection.
- `ManualHttpClient.requestJson`: `GET`/`POST` allowlist, unsupported method (`PUT`) refusal (`HTTP_SECURITY_ERROR`), `Authorization: Bearer` header handling, JSON response body & status parity, and 302/307 redirect refusal (`HTTP_REDIRECT_BLOCKED`).
- `ManualHttpClient.uploadPromptMultipart`: PNG magic/IHDR validation (`INVALID_PNG`), multipart boundary and field names (`meta`, `image` as `page.png`/`lasso.png`, optional `page` as `context-page.png`, optional `ink` JSON), bearer auth header, and real HTTP delivery.

### Assumed about real Supernote firmware (Assumptions)

The following behaviors cannot be verified without a physical Supernote tablet and are explicitly **assumptions** about Supernote OS / Chauvet firmware:

- **Assumption — `.note` / `.mark` persistence format**: Real Supernote firmware stores proprietary binary `.note` and `.mark` files. The simulator stores structured JSON representations on disk under `external/` while honoring the SDK contract (`saveCurrentNote` flushing unsaved strokes, `getElements`, `getMarkPages`, `generateNotePng`).
- **Assumption — Stroke rasterization & e-ink brush rendering**: Real firmware renders proprietary pen engines (needle-point, ink pen, calligraphy, highlighter) with hardware pressure curves and 16-level e-ink dithering. The simulator renders smooth anti-aliased pressure-weighted strokes (`radius = 1.1 + 3.65 * pressure` scaled uniformly by width) onto an RGBA PNG canvas.
- **Assumption — Template placement & multi-page tiling**: `ManualStorageModule.prepareTemplateTiles` (Android `Bitmap`) cannot run on a plain JVM without Android jars; the simulator mirrors its top-left `(0, 0)` placement and 120 px vertical tile overlap in pure TypeScript (`src/png.ts`). Real firmware template alignment on Nomad/Manta hardware is assumed to match `1404×1872` / `1920×2560` pixel-for-pixel.
- **Assumption — `PluginCommAPI.generateLassoPreview` crop geometry**: Assumed to crop the active rendered page to the lasso bounding box (`left, top, right, bottom`) with `rotateDegree: 0`. Real firmware may also mask out strokes outside a freehand lasso polygon or add slight padding around stroke caps.
- **Assumption — Permission prompt lifecycle (`deny_once`, `once`)**: Assumed that `"Allow this time only"` (`1`) persists for the foreground plugin session and resets when the plugin view closes (`endForegroundSession`), and that `"Don't allow"` (`0`) leaves the plugin free to re-request on a later gesture. Real Supernote OS dialog UX and Android OEM permission caching may differ.
- **Assumption — Process lifecycle & button replay**: Real Supernote launches plugins in an isolated React Native Android Activity that can be killed in the background while retaining `files/plugins/<pluginID>/data`. The simulator models process death by unmounting React, interrupting all timers, and wiping the JS module cache while preserving disk storage. Exact firmware timing of `onLifeStateChange` codes (`1`–`6`) and button press queueing during cold start is assumed.
- **Assumption — TLS certificate validation & Android network stack**: In the simulator, pinned HTTPS origins (`https://manual.sim.local`) are validated by `OriginGuard` logic and then routed over loopback HTTP to local `workerd` via `NetworkController.mapOrigin`. Real Android TLS trust-store validation, captive portals, Wi-Fi sleep/doze behavior, and certificate pinning edge cases are not exercised.
