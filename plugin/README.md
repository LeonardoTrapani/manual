# Manual Supernote Plugin

Supernote Nomad / Manta plugin for [Manual](../README.md), built with React Native `0.79.2`,
React `19.0.0`, and pinned `sn-plugin-lib@0.2.5`, following [docs/PROTOCOL.md](../docs/PROTOCOL.md).

**Setting up a tablet? Follow the [Nomad quick start](../docs/NOMAD.md).** This page is the technical
reference.

It presents a high-contrast monochrome e-ink UI in English (_"The drawing is the
prompt."_) that sends handwritten pages or lasso selections over HTTPS on explicit user
gestures, polls agent progress and published revisions, and materializes returned document sections
into dedicated, annotatable `.note` files without ever overwriting user originals.

## Architecture

- **Entry & SDK wiring** (`index.js`, `src/runtime/supernoteBridge.ts`, `src/bridge/eventBus.ts`):
  - Registers component `Manual` via `AppRegistry.registerComponent`, initializes `PluginManager.init()`,
    and registers sidebar actions `Manual`, `Send` (notebooks), `Send review` and `Send page` (PDFs),
    `Lasso › Send` (on `NOTE` and `DOC` with `editDataTypes: [0, 1, 2, 3, 4, 5]`, including geometric shapes), and the plugin config button.
  - Attaches button, config-button, and lifecycle listeners at module load via `HostActionQueue` so
    both cold-start and warm-start button presses are delivered reliably without duplicates.
  - Never registers `PEN_UP` or `MOTION_EVENT` listeners: prompts are sent **only** on an explicit
    user gesture (full drawn page or lasso selection), never per single stroke and never as T3
    answers/approvals.
- **Core protocol, outbox & DOC ink engine** (`src/core/`):
  - `origin.ts`: strict HTTPS origin pinning (e.g. `https://machine.example.ts.net:8443`), blocking
    cross-origin URLs, embedded credentials, and HTTP 3xx redirects so the bearer token cannot leak.
  - `crypto.ts`: pure-TS SHA-256 producing path-free local slot keys (`slot_<32 hex>`) for index
    lookup, fresh random opaque `pageKey` values (`pk_<32 hex>`) per association (never reusing
    index-derived keys on the server after page insertion/removal/reorder or binding eviction), and
    single-use-per-gesture `clientId` values; no local paths or T3 identifiers ever leave the device.
  - `outbox.ts`: durable private offline queue persisted before POSTing. Retries with exponential
    backoff using the original `clientId` (idempotent per server `(device, clientId)`), handles
    `200 replayed`, pauses on `401` revocation, drops permanent `4xx`, and **refuses** to retransmit
    or auto-transfer queued items after re-pairing (pairing always issues a new `deviceId`; blocked
    items must be dismissed and re-sent from the original sheet).
  - `docInk.ts`: handles `PluginDocAPI.generateCurrentDocImage` potentially omitting handwriting ink.
    Reads `PluginFileAPI.getElements(page, notePath)` + `PluginFileAPI.getPageSize` (Android pixel
    coordinates), works around `sn-plugin-lib@0.2.5`'s `ElementDataAccessor.size() === -1` quirk for
    empty lists, respects `flagDraw` and `eraseLineTrailNums` so erased strokes are never drawn,
    composites valid ink onto the base DOC PNG, and blocks with a Lasso (`generateLassoPreview`)
    recommendation whenever ink state is ambiguous.
  - `controller.ts`: coordinates pairing, allowlisted project selection on unbound pages, explicit
    destination confirmation on free `.note` notebooks (where Supernote exposes no stable page ID
    across insertions/deletions/reorders) while preserving one-tap **Send** on unaltered dedicated
    Manual section notes verified via `getNoteTotalPageNum`, NOTE `saveCurrentNote()` +
    `generateNotePng()`, Lasso `generateLassoPreview()` + `getLassoRect()` with full-page context
    (no OCR/text sent), foreground-only polling (`stop`/`unmounted` pauses), and non-destructive
    revision materialization (`MyStyle/Manual/` tiled templates +
    `Note/Manual/<docKey>/<sectionKey>_r<rev>.note` via `createNote` + `insertNotePage` + `openFile`).
    Template PNGs in `MyStyle/Manual/` (and dedicated notes in `Note/Manual/`) intentionally
    accumulate without a TTL or automatic deletion so earlier `.note` revisions and handwriting
    history remain intact; remove old unused files manually if you want to reclaim storage.
- **Minimal native Android module** (`android-native/src/io/manual/plugin/`):
  - Because `sn-plugin-lib` has no generic file writer, binary downloader, or PNG compositor, and
    React Native `0.79`'s XHR-backed `fetch` ignores `redirect: 'manual'`, `ManualStoragePackage`
    (`ManualNativeStorage`) is compiled with JDK 21 and dexed via D8 (`r8-8.9.35.jar`) into
    `/app.npk` (`classes.dex`), declared in `PluginConfig.json` under `nativeCodePackage` and
    `reactPackages` for Supernote's `DexClassLoader`.
  - `PathGuard` confines private persistence and native source reads strictly to Supernote's
    Default Accessible Scope (`files/plugins/<pluginID>/data`, `0700`/`0600`), canonically
    verifying the `PluginManager.getPluginDirPath()` root against `Context.getFilesDir()` +
    `plugins` + the manifest `pluginID` (`manualnomad00001`, without hardcoding `/data/data` or
    the host package), and restricts shared writes strictly to `Note/Manual` and `MyStyle/Manual`.
  - `OriginGuard` + `ManualHttpClient` enforce HTTPS origin pinning and
    `HttpURLConnection.setInstanceFollowRedirects(false)` BEFORE following any 3xx redirect for
    all production JSON calls, pairing, file-streamed multipart prompt uploads (streaming private
    PNG/ink files from disk without loading 20 MB into JS), and section PNG downloads, with size
    caps, timeouts, and PNG header validation.

## Permissions

Declared statically in `PluginConfig.json` (`uses-permissions`) and checked/requested at runtime
with `PluginManager.hasPermission` / `PluginManager.requestPermission` (including re-requesting
when a previous "Allow this time only" session expires):

- **Default Accessible Scope (no extra permission)**: private state, outbox, captures, and cached
  PNGs live exclusively under `<PluginManager.getPluginDirPath()>/data` (`files/plugins/<pluginID>/data`).
- `plugin.permission.INTERNET` — HTTPS pairing, prompt uploads, status polling, and section PNG
  downloads. On plugin reopen, requested at most once per foreground session if missing (never
  looping automatic dialogs on periodic polling ticks). T3 OAuth sign-in (`manual t3-login` /
  `manual t3-check`) always runs on the computer, never on the tablet.
- `plugin.permission.FILE:READ` — reading the active page/elements when the user taps **Send**.
- `plugin.permission.FILE:WRITE` — saving the active note (`PluginNoteAPI.saveCurrentNote()`)
  before NOTE capture, and creating dedicated annotatable `.note` files in `Note/Manual/` plus
  page-sized PNG templates in `MyStyle/Manual/` without touching user originals.

## Requirements

- Node.js >= 24, pnpm 12.23.0 (the version the repository root pins and CI uses here), `zip`, `unzip`.
- JDK 21 (`javac` and `java` via `JAVA_HOME` / `PATH`). **No Android SDK installation is required.**

## Reproducible Build, Test & Packaging

The native module build fetches and SHA-256 verifies three pinned Maven artifacts
(`r8-8.9.35.jar`, `android-4.1.1.4.jar`, and `react-android-0.79.2-release.aar` -> `react.jar`)
into `plugin/.cache/android-deps` (or `MANUAL_ANDROID_CACHE_DIR` if set).

```sh
pnpm install --frozen-lockfile   # in the repository root: the E2E tests start the real server
cd plugin
pnpm install --frozen-lockfile

# Typecheck, compile native Java, run unit + pixel + JVM guard + real-HTTP E2E tests,
# build production Manual.snplg, and verify the archive:
pnpm check
```

Individual scripts:

```sh
pnpm typecheck          # TypeScript strict check (RN UI + core)
pnpm fetch:android-deps # Fetch & SHA-256 verify R8/Android/React-Android build jars
pnpm build:native       # Compile Java (--release 11) + D8 -> build/native/app.npk
pnpm test               # Unit, DOC PNG pixel, Java guard, and real local HTTP E2E tests
pnpm build:bundle       # Metro Android production bundle (--dev false, CI=1)
pnpm package            # Assemble build/outputs/Manual.snplg (.zip layout)
pnpm verify:package     # Verify PluginConfig.json, icons, production bundle, and classes.dex
```

To build only the installable package, without the tests: `pnpm run package && pnpm run verify:package`.
The installable artifact is written to `plugin/build/outputs/Manual.snplg`.

## Installing on Supernote

1. Copy `plugin/build/outputs/Manual.snplg` into the `MyStyle` folder on your Supernote device
   (via USB transfer, Supernote Partner, or Supernote Cloud).
2. On the Supernote, open **Settings > Apps > Plugins**, tap **Select Plugin Package**, select
   `Manual.snplg` and tap **Install**
   ([Supernote's guide](https://support.supernote.com/en_US/how-to-install-and-manage-plugins)).
3. Make sure **Manual** is enabled, open a notebook or document, tap **Plugins** on the toolbar and
   choose **Manual**.

Private HTTPS, pairing and a first round trip are in the [Nomad quick start](../docs/NOMAD.md).

## On-Device Hardware Verification Checklist

Automated tests cover the full protocol against the real local Manual HTTP server, real PNG pixel
compositing, multi-page template slicing, Java path/origin guards, and `.snplg` packaging, but the
following Supernote firmware behaviors must be verified directly on physical Nomad/Manta hardware:

1. **Sideload & DexClassLoader**: copy `plugin/build/outputs/Manual.snplg` to `MyStyle`, install it
   via **Settings > Apps > Plugins > Select Plugin Package > Install**, open **Manual**, and confirm
   `NativeModules.ManualNativeStorage` loads from `/app.npk` (no "Native module ManualNativeStorage is not loaded" message).
2. **Permissions flow**: verify the Supernote host prompts for `INTERNET`, `FILE:READ`, and
   `FILE:WRITE` when declared under `uses-permissions`, including "Allow once", "Always allow", and
   recovery after "Don't allow".
3. **Cold-start & warm-start triggers**: test **Manual** and **Lasso › Send** in notebooks and PDFs,
   **Send** in notebooks, and **Send review** and **Send page** in PDFs. Test each action from both
   a cold plugin process and an already-warm session.
4. **Custom PNG templates in `createNote` / `insertNotePage`**: open a published section (including
   a tall section > 1872 px) via **Plans › Sections › Open section note**. Confirm Supernote renders
   the tiled PNGs from
   `MyStyle/Manual/` cleanly inside `Note/Manual/<docId>/<sectionId>_r<rev>.note` without error
   `802`, and that drawing on it and tapping **Send** sends the combined template + ink.
5. **Real DOC ink alignment**: open an annotated PDF/EPUB, test whether `generateCurrentDocImage`
   omits ink on the current firmware, verify composited strokes align with the underlying document
   pixels (portrait and rotated pages), and confirm ambiguous pages block cleanly and work via
   Lasso (`generateLassoPreview`).
6. **Tailscale Serve HTTPS**: pair against `https://<machine>.<tailnet>.ts.net:8443` with a code
   from `pnpm cli pair`, confirm TLS certificate verification succeeds on Nomad Android, and test
   offline send -> reconnect retry -> revocation (`pnpm cli revoke <id>`).
7. **Whole-plan PDF review (firmware behaviors requiring physical device verification)**:
   - In **Plans**, tap **Open plan PDF**, write on several pages, then tap **Send review**.
   - Real PDF ink coordinates when zoomed, cropped, or in landscape (plugin fails closed if the page
     shape deviates from 3:4 by more than 1 % or coordinates fall outside the page).
   - Erased stroke representation on PDF pages (`eraseLineTrailNums` / `flagDraw`), the `.mark`
     sidecar's naming, and whether annotating a PDF ever rewrites the PDF file itself (plugin checks
     the PDF's SHA-256 and fails closed with `file_changed` if its bytes change).
   - Whether `getElementCounts` counts erased strokes or elements that `getElements` leaves out. The
     plugin asks for confirmation (`incomplete_elements`) when the list is shorter than the count.
   - Whether `plugin.permission.FILE:WRITE` covers subfolders of `Document/` (`Document/Manual/`)
     when creating downloaded plan PDFs without overwriting existing files.
