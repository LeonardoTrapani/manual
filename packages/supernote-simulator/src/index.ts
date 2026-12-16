export { DeviceError, SupernoteDevice, type SupernoteDeviceOptions } from "./device.ts";

export {
  buildPlayerFixture,
  buildRolloutFixture,
  FixtureError,
  loadHandwritingFixture,
  loadLongPlanFixture,
  PLAYER_LASSO_RECT,
  scaleHandwritingSheet,
  type DocumentFixture,
  type FigurePrimitive,
  type HandwritingFixtureName,
  type LongPlanFixture,
  type LongPlanSectionJson,
  type SectionFixture,
} from "./fixtures.ts";

export {
  checkInkReceived,
  InkCheckError,
  type InkCheckReport,
  type PageReferences,
} from "./inkCheck.ts";

export { MarkError, markSidecarPathFor } from "./marks.ts";

export {
  canonicalizePath,
  createManualNativeStorage,
  DEFAULT_JSON_TIMEOUT_MS,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
  MAX_JSON_REQUEST_BYTES,
  MAX_JSON_RESPONSE_BYTES,
  MAX_META_BYTES,
  MAX_PRIVATE_TEXT_BYTES,
  MAX_TIMEOUT_MS,
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_UPLOAD_INK_BYTES,
  MAX_UPLOAD_IMAGE_BYTES,
  MIN_TIMEOUT_MS,
  NativeModuleError,
  PLUGIN_ID,
  resolveExpectedPluginDataRoot,
  resolveExpectedPluginDir,
  resolveTrustedPrivateFile,
  resolveTrustedPublicWorkspaceFile,
  resolveTrustedSourceFile,
  validateBearerToken,
  validatePinnedHttpsUrl,
  type NativeStorageConfig,
  type SimulatedManualNativeStorage,
} from "./nativeStorage.ts";

export {
  NetworkController,
  NetworkError,
  type NetworkFault,
  type RawHttpRequest,
  type RawHttpResponse,
} from "./network.ts";

export {
  fitPdfPageToScreen,
  inspectPdfBytes,
  isPdfBytes,
  PdfError,
  renderPdfPageBytes,
  type PdfDocumentInfo,
  type PdfPageInfo,
} from "./pdf.ts";

export {
  cloneRgba,
  compositeDocInk,
  createBlankRgba,
  cropRgba,
  decodePng,
  drawStrokeOnRgba,
  encodePng,
  isPngBytes,
  mapSupernotePenStyle,
  readPngDimensions,
  scaleRgba,
  tileRgba,
} from "./png.ts";

export {
  PROOF_HEADING,
  ProofError,
  ProofRecorder,
  type ProofStep,
  type ProofTimeline,
} from "./proof.ts";

export { HeadlessReactHost, UiError, type PressableInfo, type TextInputInfo } from "./reactHost.ts";

export {
  bootPluginProcess,
  defaultPluginRoot,
  RuntimeError,
  type BootedPluginProcess,
} from "./runtime.ts";

export { screenSizeForDevice, SupernoteDeviceCore, type CurrentFileRef } from "./sdk.ts";

export type {
  DeviceType,
  DrawableStroke,
  EraseRepresentation,
  FileAppType,
  HandwritingPointTuple,
  HandwritingSheet,
  HandwritingStroke,
  NetworkRequestRecord,
  NonStrokeElementInput,
  NonStrokeElementType,
  PageSize,
  PermissionName,
  PermissionPolicy,
  Rect,
  RegisteredButton,
  StrokeInput,
  StrokePartRange,
  StrokePoint,
  WritableStrokes,
} from "./types.ts";
