# `@manual/supernote-simulator`

Headless Supernote device simulator for testing Manual end to end without physical hardware.

Unlike `FakeSupernoteHost` (which replaces our own `supernoteBridge.ts`), this package sits one layer lower — right where the device begins. It replaces **only**:

1. `sn-plugin-lib` (`src/sdk.ts`)
2. The React Native surface used by `plugin/App.tsx` (`src/reactNative.ts` + `src/reactHost.ts`)
3. `NativeModules.ManualNativeStorage` (`src/nativeStorage.ts`)

Manual's production plugin code (`plugin/index.js`, `plugin/App.tsx`, `plugin/src/runtime/supernoteBridge.ts`, `plugin/src/core/*`, `plugin/src/ui/*`) runs **unmodified** inside a fresh isolated module cache per boot.

## Quick start

For a focused run with synthetic PDFs and the real local HTTP backend, use
`cd plugin && node --test test/shortcuts.integration.test.ts` from the repository root.
It boots the real toolbar before React, verifies headless submission and same-page v2,
then exercises restart, an empty list, offline errors and chooser navigation.
The rapid arrivals case opens an earlier PDF and another title from the list, reads a local copy
offline and checks that pairing again leaves the old draft blocked and removable.

Run the full end-to-end story against real `workerd` (Durable Object SQLite + R2) and the official MCP SDK client:

```bash
pnpm simulate
```

Proof artifacts are written to `output/simulator/` (git-ignored):

- Step PNGs (`01-*.png`, `longplan-*.png`, …)
- `timeline.json` (deterministic except generated IDs and timestamps)
- `longplan-summary.json` (assertion summary for the 12-section long-plan scenario)
- `index.html` (self-contained HTML with embedded PNGs)

Run the PDF-first story against the in-process Node server with the two synthetic Field guide PDFs and a fresh output directory:

```bash
pnpm --filter @manual/supernote-simulator simulate:pdf-first /path/to/Field-guide-v1.pdf /path/to/Field-guide-v2.pdf /tmp/pdf-first
```

The two 36-page inputs stay outside the repository. The story circles the 75% label on display page 2 (1324 × 1872 on Nomad), sends the review and checks the red pixels the MCP client receives. A second run reproduces the unsigned colour sent by older plugins and retries an offline review. Both open v2 and verify that the v1 PDF and ink are unchanged. The story also checks a local copy with marks on pages 7 and 9 and submits the picker form over HTTP. See the output directory’s `README.md`, `assertions.json`, MCP transcript, PNGs and saved HTML.

Run the whole-plan PDF review against the same real boundaries (compiled plugin, `workerd`, official MCP client):

```bash
pnpm simulate:review [evidence-dir]
```

It writes PNGs of the plugin UI at each step, every page of the 12-page review PDF clean and marked, the images the agent received, `mcp-transcript.json`/`.md` and `index.json` to `evidence-dir` (default: a new folder under the system temp directory). The scenes, in `scripts/`:

- `pdfReview.ts`: the 12-page review PDF and its page map, ink on display pages 2, 6 and 11, page 4 marked and erased, one Send review, the agent's single complete set, v2 opened as a new file with v1 and its `.mark` unchanged.
- `reviewRecovery.ts`: the connection cut after the first page upload, a plugin kill and cold start, the submit's answer lost after the commit, then one review and one revision; a partly read review is reported as incomplete over MCP and cannot be resolved.
- `reviewCases.ts`: empty review, repeated Send, new ink on v1 while v2 exists (confirm or cancel), an edited and a replaced PDF, an unknown PDF offline and online, another workspace's PDF, an unpaired and a revoked tablet. Each refusal sends nothing and leaves the PDF and its ink unchanged.

UI PNGs are a wireframe of the mounted React Native tree (`src/uiCapture.ts`, rasterized with resvg), not the tablet's pixels.

Run the simulator unit & JVM conformance tests:

```bash
pnpm --filter @manual/supernote-simulator test
```

In alpha.5, **Plugins > Manual** opens every document in one list. To open a specific row in a scenario,
use `yield* device.tapWithin("Delivery architecture", "Open ›")`. Use **Plugins > Manual > ••• > Send this page**
for one PDF page. Pass `{ title: "Manual", width: 360 }` or `width: 728` to `renderUiPng` for a 1× wireframe.

## Scenario API

```ts
const device = yield * SupernoteDevice.make({ name: "Nomad", network });
device.open(yield * device.createNotebook("Note/start.note"));
yield * device.start();
yield * device.waitForText("Pair with Manual");
yield * device.type("https://manual.example.com", "https://manual.sim.local");
yield * device.type("HA6S-JSAY", pairingCode);
yield * device.tap("Pair");
yield * device.waitForText("•••");
yield * device.tap("•••");
yield * device.tap("Earlier versions");
yield * device.tap("‹ Back");
yield * device.tap("Device");
yield * device.tap("Advanced");
yield * device.tap("‹ Back");
yield * device.tap("‹ Back");
yield * device.writeOn(0, rolloutInk);
device.lasso({ left: 420, top: 740, right: 1150, bottom: 1300 });
yield * device.pressLassoButton("Send");
yield * device.kill();
yield * device.start();
```

`device.writeOn(page, strokes)` accepts either an array of `StrokeInput` objects or the project's `HandwritingSheet` JSON format (`{ width, height, strokes: [{ id, points: [[x, y, pressure, tMs], ...] }] }`), scaling `HandwritingSheet` coordinates uniformly from its own `width × height` to fit the target page's device `PageSize`.

Additional device actions for real PDF documents, erasing, non-stroke elements, external file actions, and network faults:

```ts
const pdfPath = yield * device.writeExternalFile("Document/Manual/plan v1.pdf", pdfBytes);
device.open(pdfPath, 0);
yield * device.goToPage(2);
yield * device.writeFixtureOn(0, "plan-02"); // scaled from its own size to the page
yield * device.eraseStroke(0, 1, { mode: "eraser_trail" });
yield * device.eraseStrokePart(0, 2, { startPoint: 1, endPoint: 4 });
yield * device.erasePage(1, { mode: "remove" });
yield *
  device.addNonStrokeElement(2, {
    type: 700,
    rect: { left: 100, top: 100, right: 400, bottom: 300 },
  });
yield * device.pressToolbarButton("Send review"); // or by button id: 103
const moved = yield * device.moveFile("Document/Manual/plan v1.pdf", "Document/Archive/plan.pdf");
yield * device.replaceFile(moved, newPdfBytes);
const digest = yield * device.sha256(moved);

// Faults stay active until `remaining` is used up; without it, until network.clearFaults().
network.dropBeforeSend({ pathMatch: "/v1/device/reviews", method: "POST", remaining: 1 });
network.dropAfterCommit({ pathMatch: "/submit", method: "POST", remaining: 1 });
network.cutAfter(2, { pathMatch: "/pages/", method: "POST" }); // then offline until setOffline(false)
```

### Checking that the handwriting reached the agent

An image that is not empty proves nothing: the page alone is not empty. `checkInkReceived` compares the image the agent received with the page without ink and with its ink:

```ts
const references = yield * device.renderPageReferences(0, pdfPath); // { blank, marked } PNGs
const report = yield * checkInkReceived(receivedPng, references); // { inkPixels, tolerancePx }
```

It fails with an `InkCheckError` whose `reason` is:

- `ink_missing`: some ink is not where it was drawn. This covers the blank page, another page's ink, shifted strokes and a single missing stroke.
- `page_differs`: all the ink is there, but so is something else (such as erased ink), or the page behind it is another one.
- `no_ink_in_reference`: the marked page shows no ink, so the check would prove nothing.
- `size_mismatch` or `unreadable_image`: the images cannot be compared. The received image must have the page's proportions and 0.5 to 2 times its size.

Tolerance: an edge may be off by 0.25% of the image width, at least 2 px (4 px on a 1404 px page, 5 px on a 1920 px page), and no pixel may be off by more. Ink counts from a brightness change of 64 out of 255 on the marked page and must change the received image by 32 in the same direction; the rest of the page may differ by 64. Ink with less contrast, such as gray on a dark figure, is not checked. Where the page is already black (darker than 32; for white ink, lighter than 223), ink cannot show, so ink drawn within the tolerance of such content counts as found: the plugin draws strokes thinner than the tablet, without pressure, and a thin stroke across a bold heading runs hidden inside the letters while the tablet's wider stroke shows beside them. A stroke drawn only over black content is therefore not checked. On a 1404 px page, strokes thicker than about 16 px may be rejected although they are right, because the plugin draws them without pressure.

Measured limits (fixture `plan-02`, black ink 7 px, drawn the way the plugin draws it):

| Page width | Whole drawing shifted, passes up to | Fails from | Stroke widths that pass | Fails at |
| ---------- | ----------------------------------- | ---------- | ----------------------- | -------- |
| 1404 px    | 2 px                                | 3 px       | 3 to 16 px              | 18 px    |
| 1920 px    | 3 px                                | 4 px       | 3 to 18 px              | not seen |

The edge tolerance above is a neighbourhood radius; a shift of the whole drawing fails earlier because every stroke moves at once. Gray inks `0x9D` and `0xC9` pass. On the images the agent received in `pnpm simulate`, the NOTE page (1404×1872) passes with 35,897 ink pixels, the lasso image (730×560) passes against references cropped to the lasso, its context page passes against the full references, and the blank page fails with `ink_missing`.

The scenarios that send ink run `proveInkReceived` (`scripts/inkProof.ts`): the received image must pass, and the page without ink, the same ink moved 8 px and a check against another page with ink must fail.

For a lasso image, crop both references to the lasso rectangle with `cropRgba` first (`cropReferences` in `scripts/inkProof.ts`). The references show strokes only, no other elements. Take them before anything else is written or erased on the page.

## Fidelity & Verification Matrix

Every simulated behavior below is classified by how it is verified:

### Verified against `sn-plugin-lib@0.2.5` types & JS implementation

- `PluginManager.init`, `registerButtonListener`, `registerConfigButtonListener`, `registerLifeStateListener`, `registerButton` (type `1` sidebar, type `2` lasso, type `3` text; `appTypes` validated against `NOTE`/`DOC` and filtered by the open file type when visible/pressed), `unregisterButton`, `getPluginDirPath`, `showPluginView`, `closePluginView`, `hasPermission`, `requestPermission` (`0` = not granted, `1` = granted once for session, `2` = always granted).
- `PluginCommAPI.getCurrentFilePath`, `getCurrentPageNum`, `getDeviceType` (`4` = Nomad `1404×1872`, `5` = Manta `1920×2560`), `getLassoRect`, `generateLassoPreview` (writes cropped PNG, returns `{ imagePath, rect, rotateDegree }`), `recycleElement(uuid)`.
- `PluginNoteAPI.saveCurrentNote` (requires `FILE:WRITE`; flushes unsaved canvas strokes so `generateNotePng` sees them).
- `PluginDocAPI.getCurrentTotalPages()` and `generateCurrentDocImage(page, pngPath, size, type)`: signature, 0-based `page`, integer `width` and `height` from 1 to 5120, `type` 0 or 1.
- `PluginFileAPI.getNoteTotalPageNum`, `generateNotePng` (validates `.png` suffix, `times` 1×/2× scaling), `createNote` (validates template exists, error `802`), `insertNotePage`.
- `PluginFileAPI.getPageSize(notePath, page)`, `getElements(page, notePath)`, `getElementCounts(notePath, page)`, `getMarkPages(filePath)` and `openFile(filePath, page)`: parameter order, and for a rejected parameter the library's own answer (`{ success: false, error: { code: 107, message } }`). `openFile` with `page` `-1` keeps the last viewed page.
- Element shapes from `src/model/Element.ts`: the field of the element's own type is set and the others are `null` (`stroke`, `title`, `picture`, `textBox`, `link`, `geometry`, `fiveStar`). Elements have no `recycle()` method: the library adds accessors to the plain objects of the native bridge and nothing else, although its website also shows `element.recycle()`. Fields that Manual does not read (`pressures`, `angles`, `contoursSrc`, …) are left out, so using one fails.
- `ElementDataAccessor.size()` returning **`-1` when empty** (confirmed directly in `sn-plugin-lib@0.2.5/src/model/Element.ts`) and `getRange(startIndex, count)`. After `recycleElement(uuid)` the native data is gone and both read as empty.
- `NativeFileUtils.mkdir`, `fileExists`, `deleteFile`, `listFiles`.

### Verified against our Android Java code (`test/conformance.test.ts`)

`test/conformance.test.ts` compiles our production Java files (`PathGuard.java`, `OriginGuard.java`, `ManualHttpClient.java`) with `javac` and compares them head-to-head against `src/nativeStorage.ts` on identical inputs and real loopback HTTP traffic:

- `OriginGuard.validatePinnedHttpsUrl`: HTTPS-only enforcement, case-insensitive host matching, default `:443` port handling, rejection of `http://`, embedded `user:pass@` credentials, host mismatches, and port mismatches.
- `PathGuard`: private root confinement (`files/plugins/manualnomad00001/data`), public workspace confinement (`Note/Manual` and `MyStyle/Manual` only), `../` traversal rejection, absolute-path rejection, mismatched root rejection, and symlink escape rejection.
- `ManualHttpClient.requestJson`: `GET`/`POST` allowlist, unsupported method (`PUT`) refusal (`HTTP_SECURITY_ERROR`), `Authorization: Bearer` header handling, JSON response body & status parity, and 302/307 redirect refusal (`HTTP_REDIRECT_BLOCKED`).
- `ManualHttpClient.uploadPromptMultipart`: PNG magic/IHDR validation (`INVALID_PNG`), multipart boundary and field names (`meta`, `image` as `page.png`/`lasso.png`, optional `page` as `context-page.png`, optional `ink` JSON), bearer auth header, and real HTTP delivery.

### Assumed about real Supernote firmware (Assumptions)

The following behaviors cannot be verified without a physical Supernote tablet and are explicitly **assumptions** about Supernote OS / Chauvet firmware:

- **Assumption — `.note` file format**: Real firmware stores proprietary binary `.note` files. The simulator stores JSON under `external/` and keeps strokes and erasures on the canvas until `saveCurrentNote`.
- **Assumption — `.mark` sidecar name, format and timing**: How the tablet names and formats the file with a PDF's ink is undocumented. The simulator writes `<pdfPath>.mark` as JSON (`{ kind: "MARK", version: 1, pages: [...] }`), immediately on every change because the SDK has no save call for DOC, and reads it again for every SDK call.
- **Assumption — annotating never rewrites the PDF**: The simulator never touches the PDF's bytes. Whether the tablet ever does (for example on export or sync) is unknown.
- **Assumption — `getMarkPages`**: The page index base is undocumented; the simulator answers 0-based, sorted, without needing a save. Whether fully erased pages are still listed is undocumented too and is a setting: `markPagesListsErasedPages` (default `false`) in `SupernoteDevice.make`, or `device.setMarkPagesListsErasedPages(boolean)`. A page that never had ink is never listed.
- **Assumption — `getElementCounts` on a DOC page**: The library documents it for note pages. The simulator counts every element that `getElements` would return, including eraser trails, erased strokes and non-stroke elements.
- **Assumption — `getCurrentPageNum` is 0-based on a DOC**, like the documented indexes of the other calls.
- **Assumption — erased strokes**: Which form firmware uses is undocumented. The simulator supports an eraser trail (`"eraser_trail"`: a stroke element with `eraseLineTrailNums` and points across what it erased), masked points (`"flag_draw"`) and removal from `getElements` (`"remove"`) for a stroke or a page, and masked points for part of a stroke.
- **Assumption — element uuids**: Whether an element keeps its `uuid` between reads is undocumented, so the simulator hands out a new one on every read. `numInPage` is stable.
- **Assumption — PDF page size and ink coordinates**: `getPageSize` is the page fitted to the screen with its proportions kept, so a 3:4 page is the full `1404×1872` on Nomad and `1920×2560` on Manta. Ink uses that space, without rounding. Zoom, crop, trim and landscape are not simulated.
- **Assumption — `generateCurrentDocImage` draws the page without ink**: The documentation does not say whether handwriting is included.
- **Assumption — PDF drawing**: Pages are drawn by `pdfjs-dist` with its bundled fonts, so pixels differ from the tablet's renderer. Content that pdf.js reports as unreadable (damaged image or stream, missing image or font, unknown filter or operator, and unsupported JPEG 2000 or JBIG2) is an error and never a blank area, also where the tablet would show the rest of the page. Damage that pdf.js does not notice, such as a changed byte that only a checksum would reveal, is drawn as it is.
- **Assumption — host error codes**: For a missing file the simulator answers `404`, for an unreadable file or a page out of range `500`. The codes of the real host are unknown.
- **Assumption — other file formats**: The tablet also opens `epub`, `cbz`, `xps` and `fb2`. Here only PDFs and the stand-in of `createDocument` open.
- **Assumption — files changed outside the plugin**: Moving or renaming a PDF takes its sidecar along and never overwrites; replacing its bytes (USB, sync) leaves the sidecar. A file moved while open stays open under its old path. The last viewed page is forgotten on a reboot.
- **Assumption — `showType`**: The package contains only the name of this button option. Supernote's online documentation says `0` does not show the plugin UI and `1`, the default, does; the simulator follows it.
- **Assumption — several toolbar buttons**: The order and overflow of several sidebar buttons for one file type is undocumented. The simulator shows every button registered for the type of the open file and presses it by id or label.
- **Assumption — Stroke rasterization & e-ink brush rendering**: Real firmware renders proprietary pen engines (needle-point, ink pen, calligraphy, highlighter) with hardware pressure curves and 16-level e-ink dithering. The simulator renders smooth anti-aliased pressure-weighted strokes (`radius = 1.1 + 3.65 * pressure` scaled uniformly by width) onto an RGBA PNG canvas.
- **Assumption — Template placement & multi-page tiling**: `ManualStorageModule.prepareTemplateTiles` (Android `Bitmap`) cannot run on a plain JVM without Android jars; the simulator mirrors its top-left `(0, 0)` placement and 120 px vertical tile overlap in pure TypeScript (`src/png.ts`). Real firmware template alignment on Nomad/Manta hardware is assumed to match `1404×1872` / `1920×2560` pixel-for-pixel.
- **Assumption — `PluginCommAPI.generateLassoPreview` crop geometry**: Assumed to crop the active rendered page to the lasso bounding box (`left, top, right, bottom`) with `rotateDegree: 0`. Real firmware may also mask out strokes outside a freehand lasso polygon or add slight padding around stroke caps.
- **Assumption — Permission prompt lifecycle (`deny_once`, `once`)**: Assumed that `"Allow this time only"` (`1`) persists for the foreground plugin session and resets when the plugin view closes (`endForegroundSession`), and that `"Don't allow"` (`0`) leaves the plugin free to re-request on a later gesture. Real Supernote OS dialog UX and Android OEM permission caching may differ.
- **Assumption — Process lifecycle & button replay**: Real Supernote launches plugins in an isolated React Native Android Activity that can be killed in the background while retaining `files/plugins/<pluginID>/data`. The simulator models process death by unmounting React, interrupting all timers, and wiping the JS module cache while preserving disk storage. Exact firmware timing of `onLifeStateChange` codes (`1`–`6`) and button press queueing during cold start is assumed.
- **Assumption — TLS certificate validation & Android network stack**: In the simulator, pinned HTTPS origins (`https://manual.sim.local`) are validated by `OriginGuard` logic and then routed over loopback HTTP to local `workerd` via `NetworkController.mapOrigin`. Real Android TLS trust-store validation, captive portals, Wi-Fi sleep/doze behavior, and certificate pinning edge cases are not exercised.
