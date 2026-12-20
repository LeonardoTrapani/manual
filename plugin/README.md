# Manual Supernote Plugin

Supernote Nomad / Manta plugin for [Manual](../README.md), built with React Native `0.79.2`,
React `19.0.0`, and pinned `sn-plugin-lib@0.2.5`, following [docs/PROTOCOL.md](../docs/PROTOCOL.md).

**Setting up a tablet? Follow the [Nomad quick start](../docs/NOMAD.md).** This page is the technical
reference.

## Tablet shortcuts in 0.1.0-alpha.5

- **Open latest** checks your paired workspace once. One new or revised PDF normally opens directly.
  When several arrive, choose a title marked **New** or **Updated · vN**. If Manual cannot identify
  the open file when you tap, choose a title even for one PDF. It downloads only after you choose
  and starts on page 1. If you switch files during an automatic download, Manual leaves the new file
  open without a message. Tap **Open latest** again when ready. An empty list is also silent.
  New documents start on page 1. An update resumes the page of an intact earlier version at its
  registered path when the index fits the new PDF. Otherwise it starts on page 1.
- **Send review** sends marked pages to your workspace. Acknowledged reviews leave the PDF open.
  A queued review opens its status with pages, destination and **Retry**. A notebook uses its existing
  page send and destination checks. Lasso selections still have their own **Send**.
- **Plugins > Manual** opens one list of all documents, newest update first, with one `<title>  vN  Open ›` row per ID.
  Downloaded copies open offline. The panel checks for updates while open. Use **Retry** beside a queued review or
  **Details** to inspect it. Use **Plugins > Manual > ••• > Send this page** for one PDF page.
- New and revoked tablets open **Pair with Manual**. Enter the server address and code, then tap **Pair**.
  **Plugins > Manual > ••• > Device** handles pairing again and switching workspace. **Advanced** reveals server
  configuration, device details, the HTTPS check and permissions.

Tap once. Manual silently ignores rapid duplicate taps and additional **Open latest** or
**Send review** taps while either shortcut is running.

On alpha.4, **Plugins > Open latest** and **Plugins > Send review** work the same way. **Home** shows one document.
Use **⚙** for **Settings**, **Documents**, **Sheet > Send page** and **Outbox**. Updating from alpha.4 is optional.
Alpha.3 uses **Manual > Open ›** on Home and separate **Send** and **Send page** actions. It still reviews PDFs;
updating to this release is optional and keeps pairing and the private outbox. The first state load treats the
highest cached revision of each document in this pairing as opened. Alpha.3 stored downloads before
opening, so retry an old failed open from **Manual**. Subsequent opens record the highest revision
only after SDK success, including opens from the list or Earlier versions. Each revision has its own PDF
in `Document/Manual/`. Previous files and their ink stay in place. If the server supports erasures,
the next review identifies previously sent pages whose ink was cleared.

For a PDF from outside Manual, check the exact pages and recipient before confirming. This includes
a plan PDF copied via USB or downloaded from the web, even if Manual has its own identical copy.
Only files opened through Manual are registered for one-tap reviews. The original
PDF stays on the tablet. Manual sends the filename, file digest, page count, marked page images
and their ink only after confirmation. Erasing marks in local PDFs leaves earlier reviews unchanged. Use **Plugins > Manual > ••• > Earlier versions** to revisit earlier PDFs, plans or section notes.
Reopen **Manual** when connected to retry queued reviews.

Nomad and Manta require Chauvet 3.30.45 or later. We recommend 3.32.46 or later. A5 X and A6 X
are untested and unsupported.

## Architecture

- **Entry & SDK wiring** (`index.js`, `src/runtime/supernoteBridge.ts`, `src/bridge/eventBus.ts`):
  - Registers component `Manual` via `AppRegistry.registerComponent`, initializes `PluginManager.init()`,
    and registers `Open latest` and `Send review` as [non-visual buttons](https://docs.supernote.com/en/first-plugin)
    (`showType: 0`), `Manual` as the full-screen entry,
    `Lasso › Send` (on `NOTE` and `DOC` with `editDataTypes: [0, 1, 2, 3, 4, 5]`, including geometric shapes), and the plugin config button.
  - Before attaching SDK listeners, `src/bridge/shortcuts.ts` installs the non-visual handlers.
    The controller and serial operation queue live for the JS process. A cold send can persist and
    deliver a review before React mounts. Only an action requiring UI calls `showPluginView`.
    The queue buffers navigation until mount without replaying the send. Toolbar actions continue
    across panel Stop, Unmount and Destroy while the JS process lives. Unmount and Destroy pause
    panel delivery. Process death leaves saved reviews in the outbox for retry.
    Only the open panel polls. No background timer checks for arrivals or opens files.
  - Never registers `PEN_UP` or `MOTION_EVENT` listeners: prompts are sent **only** on an explicit
    user gesture (full drawn page or lasso selection), never per single stroke.
- **Core protocol, outbox & DOC ink engine** (`src/core/`):
  - `origin.ts`: strict HTTPS origin pinning (e.g. `https://manual.example.com`), blocking
    cross-origin URLs, embedded credentials, and HTTP 3xx redirects so the bearer token cannot leak.
  - `crypto.ts`: pure-TS SHA-256 producing path-free local slot keys (`slot_<32 hex>`) for index
    lookup, fresh random opaque `pageKey` values (`pk_<32 hex>`) per association (never reusing
    index-derived keys on the server after page insertion/removal/reorder or binding eviction), and
    single-use-per-gesture `clientId` values; no local paths ever leave the device.
  - `outbox.ts`: durable private offline queue persisted before POSTing. Retries with exponential
    backoff using the original `clientId` (idempotent per server `(device, clientId)`), handles
    `200 replayed`, pauses on `401` revocation, drops permanent `4xx`, and **refuses** to retransmit
    or auto-transfer queued items after re-pairing (pairing always issues a new `deviceId`; blocked
    items must be dismissed and re-sent from the original sheet).
  - `docInk.ts`: handles `PluginDocAPI.generateCurrentDocImage` potentially omitting handwriting ink.
    Reads `PluginFileAPI.getElements(page, notePath)` + `PluginFileAPI.getPageSize` (Android pixel
    coordinates), works around `sn-plugin-lib@0.2.5`'s `ElementDataAccessor.size() === -1` quirk for
    empty lists, respects `flagDraw` and `eraseLineTrailNums` so erased strokes are never drawn,
    composites valid ink onto the base DOC PNG at thin, legible stroke widths (clamped in both JS
    and native Java so tight handwriting stays readable), and blocks with a Lasso
    (`generateLassoPreview`) recommendation whenever ink state is ambiguous.
  - `controller.ts`: coordinates pairing, allowlisted project selection on unbound pages, explicit
    destination confirmation on free `.note` notebooks (where Supernote exposes no stable page ID
    across insertions/deletions/reorders) while preserving one-tap **Send review** on unaltered dedicated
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
    the host package), and restricts shared writes to `Document/Manual`, `Note/Manual` and `MyStyle/Manual`.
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
  looping automatic dialogs on periodic polling ticks).
- `plugin.permission.FILE:READ` — checking registered PDFs and reading ink for an explicit send.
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
pnpm install --frozen-lockfile   # in the repository root: the E2E tests run Manual in process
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

Automated tests cover the full protocol against Manual's real HTTP handler (in the test process), real PNG pixel
compositing, multi-page template slicing, Java path/origin guards, and `.snplg` packaging, but the
following Supernote firmware behaviors must be verified directly on physical Nomad/Manta hardware:

1. **Sideload & DexClassLoader**: copy `plugin/build/outputs/Manual.snplg` to `MyStyle`, install it
   via **Settings > Apps > Plugins > Select Plugin Package > Install**, open **Manual**, and confirm
   `NativeModules.ManualNativeStorage` loads from `/app.npk` (no "Native module ManualNativeStorage is not loaded" message).
2. **Permissions flow**: verify the Supernote host prompts for `INTERNET`, `FILE:READ`, and
   `FILE:WRITE` when declared under `uses-permissions`, including "Allow once", "Always allow", and
   recovery after "Don't allow".
3. **Cold and warm starts**. Try all three sidebar actions and **Lasso › Send** in notebooks
   and PDFs. Check that a successful review leaves the PDF open and a local PDF shows the privacy
   prompt. Test **Open latest** with zero, one and several arrivals. Verify the SDK page index on
   v2, an offline retry after restart, and **Send this page** from **•••**.
4. **Custom PNG templates in `createNote` / `insertNotePage`**: open a published section (including
   a tall section > 1872 px) via **••• > Earlier versions > Sections > Open section note**. Confirm Supernote renders
   the tiled PNGs from
   `MyStyle/Manual/` cleanly inside `Note/Manual/<docId>/<sectionId>_r<rev>.note` without error
   `802`, and that drawing on it and tapping **Send review** sends the combined template + ink.
5. **Real DOC ink alignment**: open an annotated PDF/EPUB, test whether `generateCurrentDocImage`
   omits ink on the current firmware, verify composited strokes align with the underlying document
   pixels (portrait and rotated pages), and confirm ambiguous pages block cleanly and work via
   Lasso (`generateLassoPreview`).
6. **HTTPS to Manual Cloud**: pair against your Manual's `https://` address with a code from
   `manual_setup`, confirm TLS certificate verification succeeds on Nomad Android, and test
   offline send -> reconnect retry -> revocation (`pnpm operator revoke <space> <id>`).
7. **PDF review (firmware behaviors requiring physical device verification)**:
   - In **Manual**, tap **Open ›**, write on several pages, then tap **Send review**.
   - Real PDF ink coordinates when zoomed, cropped, or in landscape on mixed-size PDFs.
     Only generated plans require a 3:4 page ratio. Test local PDFs with the SDK’s page size, mark
     list, stroke access and page capture on the same document path.
   - Erased stroke representation on PDF pages (`eraseLineTrailNums` / `flagDraw`), the `.mark`
     sidecar's naming, and whether annotating a PDF ever rewrites the PDF file itself (plugin checks
     the PDF's SHA-256 and fails closed with `file_changed` if its bytes change).
   - Whether `getElementCounts` counts erased strokes or elements that `getElements` leaves out. The
     plugin asks for confirmation (`incomplete_elements`) when the list is shorter than the count.
   - Whether `plugin.permission.FILE:WRITE` covers subfolders of `Document/` (`Document/Manual/`)
     when creating downloaded PDFs without overwriting existing files.
