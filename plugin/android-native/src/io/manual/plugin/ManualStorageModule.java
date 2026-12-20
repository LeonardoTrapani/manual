package io.manual.plugin;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.os.Environment;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableArray;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.Charset;
import java.nio.file.FileAlreadyExistsException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Minimal React Native native module loaded via Supernote's DexClassLoader (app.npk).
 * Provides:
 * - Confined, owner-only private JSON/binary persistence (atomic write + rename)
 * - Origin-pinned, redirect-disabled HTTPS JSON, multipart upload, and PNG download
 * - DOC ink stroke compositing onto base PNGs via Android Bitmap/Canvas
 * - Tall section PNG tiling into Nomad/Manta template pages under MyStyle/Manual
 */
public class ManualStorageModule extends ReactContextBaseJavaModule {
    public static final String NAME = "ManualNativeStorage";
    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final int MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;
    private static final int TILE_OVERLAP_PX = 32;

    private final ExecutorService executor = Executors.newFixedThreadPool(2);

    public ManualStorageModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return NAME;
    }

    @ReactMethod
    public void getStorageRoots(Promise promise) {
        try {
            WritableMap result = Arguments.createMap();
            File extDir = Environment.getExternalStorageDirectory();
            result.putString("externalStorageDir", extDir != null ? extDir.getAbsolutePath() : "/storage/emulated/0");
            promise.resolve(result);
        } catch (Throwable t) {
            promise.reject("ROOTS_ERROR", safeMessage(t));
        }
    }

    @ReactMethod
    public void readPrivateText(final String rootDir, final String relPath, final Promise promise) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File trustedRoot = getTrustedPrivateRoot();
                    File target = PathGuard.resolveTrustedPrivateFile(trustedRoot, rootDir, relPath);
                    if (!target.exists() || !target.isFile()) {
                        promise.resolve(null);
                        return;
                    }
                    byte[] bytes = readAllBytes(target, PathGuard.MAX_PRIVATE_TEXT_BYTES);
                    promise.resolve(new String(bytes, UTF8));
                } catch (Throwable t) {
                    promise.reject("READ_ERROR", safeMessage(t));
                }
            }
        });
    }

    @ReactMethod
    public void writePrivateText(
        final String rootDir,
        final String relPath,
        final String content,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    byte[] bytes = (content == null ? "" : content).getBytes(UTF8);
                    if (bytes.length > PathGuard.MAX_PRIVATE_TEXT_BYTES) {
                        promise.reject(
                            "WRITE_TOO_LARGE",
                            "Private text exceeds maximum allowed size (" + PathGuard.MAX_PRIVATE_TEXT_BYTES + " bytes)"
                        );
                        return;
                    }
                    File trustedRoot = getTrustedPrivateRoot();
                    File target = PathGuard.resolveTrustedPrivateFile(trustedRoot, rootDir, relPath);
                    ensurePrivateParent(trustedRoot, target);
                    PathGuard.writeAtomic(target, bytes, true);
                    promise.resolve(true);
                } catch (Throwable t) {
                    promise.reject("WRITE_ERROR", safeMessage(t));
                }
            }
        });
    }

    @ReactMethod
    public void deletePrivateFile(final String rootDir, final String relPath, final Promise promise) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File trustedRoot = getTrustedPrivateRoot();
                    File target = PathGuard.resolveTrustedPrivateFile(trustedRoot, rootDir, relPath);
                    if (!target.exists()) {
                        promise.resolve(true);
                        return;
                    }
                    promise.resolve(target.delete());
                } catch (Throwable t) {
                    promise.reject("DELETE_ERROR", safeMessage(t));
                }
            }
        });
    }

    @ReactMethod
    public void copyFileToPrivate(
        final String srcAbsPath,
        final String rootDir,
        final String relPath,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File src = PathGuard.resolveTrustedSourceFile(getTrustedSourceRoots(), srcAbsPath);
                    if (!src.exists() || !src.isFile()) {
                        promise.reject("FILE_NOT_FOUND", "Source file does not exist");
                        return;
                    }
                    File trustedRoot = getTrustedPrivateRoot();
                    File target = PathGuard.resolveTrustedPrivateFile(trustedRoot, rootDir, relPath);
                    ensurePrivateParent(trustedRoot, target);
                    byte[] bytes = readAllBytes(src, MAX_DOWNLOAD_BYTES);
                    if (!OriginGuard.isPng(bytes)) {
                        promise.reject("INVALID_PNG", "Source file is not a valid PNG");
                        return;
                    }
                    PathGuard.writeAtomic(target, bytes, true);

                    WritableMap out = Arguments.createMap();
                    out.putString("path", target.getAbsolutePath());
                    out.putDouble("byteLength", (double) bytes.length);
                    promise.resolve(out);
                } catch (Throwable t) {
                    promise.reject("COPY_ERROR", safeMessage(t));
                }
            }
        });
    }

    @ReactMethod
    public void fileInfo(final String absPath, final Promise promise) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    WritableMap out = Arguments.createMap();
                    if (absPath == null || absPath.isEmpty()) {
                        out.putBoolean("exists", false);
                        out.putDouble("byteLength", 0);
                        out.putBoolean("isPng", false);
                        promise.resolve(out);
                        return;
                    }
                    File f = PathGuard.resolveTrustedSourceFile(getTrustedSourceRoots(), absPath);
                    if (!f.exists() || !f.isFile()) {
                        out.putBoolean("exists", false);
                        out.putDouble("byteLength", 0);
                        out.putBoolean("isPng", false);
                        promise.resolve(out);
                        return;
                    }
                    out.putBoolean("exists", true);
                    out.putDouble("byteLength", (double) f.length());
                    byte[] header = readHeader(f, 32);
                    int[] dims = OriginGuard.readPngDimensions(header);
                    if (dims != null) {
                        out.putBoolean("isPng", true);
                        out.putInt("width", dims[0]);
                        out.putInt("height", dims[1]);
                    } else {
                        out.putBoolean("isPng", false);
                    }
                    promise.resolve(out);
                } catch (Throwable t) {
                    promise.reject("INFO_ERROR", safeMessage(t));
                }
            }
        });
    }

    @ReactMethod
    public void sha256File(final String absPath, final Promise promise) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File trustedPrivate = getTrustedPrivateRoot();
                    File trustedExt = getTrustedExternalRoot();
                    File f = PathGuard.resolveTrustedSourceFile(
                        Arrays.asList(trustedPrivate, trustedExt),
                        absPath
                    );
                    PathGuard.FileHashResult res = PathGuard.sha256File(f);
                    WritableMap out = Arguments.createMap();
                    out.putString("sha256", res.sha256);
                    out.putDouble("byteLength", (double) res.byteLength);
                    promise.resolve(out);
                } catch (FileNotFoundException e) {
                    promise.reject("FILE_NOT_FOUND", safeMessage(e));
                } catch (SecurityException e) {
                    promise.reject("HASH_SECURITY_ERROR", safeMessage(e));
                } catch (Throwable t) {
                    promise.reject("HASH_ERROR", safeMessage(t));
                }
            }
        });
    }

    @ReactMethod
    public void downloadPdfToPublic(
        final String urlStr,
        final String bearerToken,
        final String expectedOrigin,
        final String expectedSha256,
        final double expectedByteLength,
        final String externalRoot,
        final String relPath,
        final double timeoutMs,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File trustedExtRoot = getTrustedExternalRoot();
                    File target = PathGuard.resolveTrustedPublicWorkspaceFile(
                        trustedExtRoot,
                        externalRoot,
                        "Document/Manual",
                        relPath
                    );
                    ManualHttpClient.PdfDownloadResult res = ManualHttpClient.downloadPdfToPublic(
                        urlStr,
                        expectedOrigin,
                        bearerToken,
                        expectedSha256,
                        Math.round(expectedByteLength),
                        target,
                        (int) Math.round(timeoutMs)
                    );
                    WritableMap out = Arguments.createMap();
                    out.putString("path", res.path);
                    out.putString("sha256", res.sha256);
                    out.putDouble("byteLength", (double) res.byteLength);
                    promise.resolve(out);
                } catch (ManualHttpClient.RedirectBlockedException e) {
                    promise.reject("HTTP_REDIRECT_BLOCKED", safeMessage(e, bearerToken));
                } catch (ManualHttpClient.PdfDownloadHttpException e) {
                    promise.reject("HTTP_" + e.status, safeMessage(e, bearerToken));
                } catch (ManualHttpClient.PayloadTooLargeException e) {
                    promise.reject("PAYLOAD_TOO_LARGE", safeMessage(e, bearerToken));
                } catch (ManualHttpClient.InvalidPdfException e) {
                    promise.reject(e.code, safeMessage(e, bearerToken));
                } catch (FileAlreadyExistsException e) {
                    promise.reject("FILE_ALREADY_EXISTS", safeMessage(e, bearerToken));
                } catch (SecurityException e) {
                    promise.reject("HTTP_SECURITY_ERROR", safeMessage(e, bearerToken));
                } catch (Throwable t) {
                    promise.reject("DOWNLOAD_ERROR", safeMessage(t, bearerToken));
                }
            }
        });
    }

    @ReactMethod
    public void downloadPngToPrivate(
        final String urlStr,
        final String bearerToken,
        final String expectedOrigin,
        final String rootDir,
        final String relPath,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection conn = null;
                try {
                    ManualHttpClient.validateBearerToken(bearerToken);
                    URI uri = OriginGuard.validatePinnedHttpsUrl(urlStr, expectedOrigin);
                    File trustedRoot = getTrustedPrivateRoot();
                    File target = PathGuard.resolveTrustedPrivateFile(trustedRoot, rootDir, relPath);
                    ensurePrivateParent(trustedRoot, target);

                    conn = (HttpURLConnection) uri.toURL().openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setRequestMethod("GET");
                    if (bearerToken != null && !bearerToken.isEmpty()) {
                        conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
                    }
                    ManualHttpClient.reportVersion(conn);
                    conn.setRequestProperty("Accept", "image/png");

                    int status = conn.getResponseCode();
                    if (status >= 300 && status < 400) {
                        promise.reject("HTTP_REDIRECT_BLOCKED", "Redirect blocked to protect device token");
                        return;
                    }
                    if (status != 200) {
                        promise.reject("HTTP_" + status, "Download failed with HTTP " + status);
                        return;
                    }

                    byte[] bytes = readStreamBounded(conn.getInputStream(), MAX_DOWNLOAD_BYTES);
                    int[] dims = OriginGuard.readPngDimensions(bytes);
                    if (dims == null) {
                        promise.reject("INVALID_PNG", "Downloaded payload is not a valid PNG");
                        return;
                    }
                    PathGuard.writeAtomic(target, bytes, true);

                    WritableMap out = Arguments.createMap();
                    out.putString("path", target.getAbsolutePath());
                    out.putInt("width", dims[0]);
                    out.putInt("height", dims[1]);
                    out.putDouble("byteLength", (double) bytes.length);
                    promise.resolve(out);
                } catch (Throwable t) {
                    promise.reject("DOWNLOAD_ERROR", safeMessage(t, bearerToken));
                } finally {
                    if (conn != null) {
                        conn.disconnect();
                    }
                }
            }
        });
    }

    @ReactMethod
    public void requestJson(
        final String method,
        final String urlStr,
        final String expectedOrigin,
        final String bearerToken,
        final String jsonBody,
        final double timeoutMs,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    ManualHttpClient.HttpResult res = ManualHttpClient.requestJson(
                        method,
                        urlStr,
                        expectedOrigin,
                        bearerToken,
                        jsonBody,
                        (int) Math.round(timeoutMs)
                    );
                    WritableMap out = Arguments.createMap();
                    out.putInt("status", res.status);
                    out.putString("body", res.body);
                    promise.resolve(out);
                } catch (ManualHttpClient.RedirectBlockedException e) {
                    promise.reject("HTTP_REDIRECT_BLOCKED", safeMessage(e, bearerToken));
                } catch (ManualHttpClient.PayloadTooLargeException e) {
                    promise.reject("PAYLOAD_TOO_LARGE", safeMessage(e, bearerToken));
                } catch (SecurityException e) {
                    promise.reject("HTTP_SECURITY_ERROR", safeMessage(e, bearerToken));
                } catch (Throwable t) {
                    promise.reject("HTTP_NETWORK_ERROR", safeMessage(t, bearerToken));
                }
            }
        });
    }

    @ReactMethod
    public void uploadPromptMultipart(
        final String urlStr,
        final String expectedOrigin,
        final String bearerToken,
        final String metaJson,
        final String imageAbsPath,
        final String imageFileName,
        final String pageAbsPath,
        final String inkAbsPath,
        final double timeoutMs,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File trustedRoot = getTrustedPrivateRoot();
                    ManualHttpClient.HttpResult res = ManualHttpClient.uploadPromptMultipart(
                        urlStr,
                        expectedOrigin,
                        bearerToken,
                        metaJson,
                        trustedRoot,
                        imageAbsPath,
                        imageFileName,
                        pageAbsPath,
                        inkAbsPath,
                        (int) Math.round(timeoutMs)
                    );
                    WritableMap out = Arguments.createMap();
                    out.putInt("status", res.status);
                    out.putString("body", res.body);
                    promise.resolve(out);
                } catch (ManualHttpClient.RedirectBlockedException e) {
                    promise.reject("HTTP_REDIRECT_BLOCKED", safeMessage(e, bearerToken));
                } catch (ManualHttpClient.PayloadTooLargeException e) {
                    promise.reject("PAYLOAD_TOO_LARGE", safeMessage(e, bearerToken));
                } catch (ManualHttpClient.InvalidUploadFileException e) {
                    promise.reject(e.code, safeMessage(e, bearerToken));
                } catch (SecurityException e) {
                    promise.reject("HTTP_SECURITY_ERROR", safeMessage(e, bearerToken));
                } catch (Throwable t) {
                    promise.reject("HTTP_NETWORK_ERROR", safeMessage(t, bearerToken));
                }
            }
        });
    }

    @ReactMethod
    public void compositeDocInkPng(
        final String basePngPath,
        final ReadableArray strokes,
        final double pageWidth,
        final double pageHeight,
        final String outRootDir,
        final String outRelPath,
        final Promise promise
    ) {
        // Copy ReadableArray into plain Java data on the calling thread before dispatching to executor.
        final List<StrokePayload> parsedStrokes = new ArrayList<StrokePayload>();
        if (strokes != null) {
            for (int i = 0; i < strokes.size(); i++) {
                ReadableMap strokeMap = strokes.getMap(i);
                if (strokeMap == null) {
                    continue;
                }
                int color = strokeMap.hasKey("color") ? strokeMap.getInt("color") : Color.BLACK;
                double width = strokeMap.hasKey("width") ? strokeMap.getDouble("width") : 3.0;
                int alpha = strokeMap.hasKey("alpha") ? strokeMap.getInt("alpha") : 255;
                ReadableArray segmentsArr = strokeMap.hasKey("segments") ? strokeMap.getArray("segments") : null;
                List<float[]> segments = new ArrayList<float[]>();
                if (segmentsArr != null) {
                    for (int s = 0; s < segmentsArr.size(); s++) {
                        ReadableArray pts = segmentsArr.getArray(s);
                        if (pts == null || pts.size() == 0) {
                            continue;
                        }
                        float[] flat = new float[pts.size() * 2];
                        for (int p = 0; p < pts.size(); p++) {
                            ReadableArray pt = pts.getArray(p);
                            if (pt != null && pt.size() >= 2) {
                                flat[p * 2] = (float) pt.getDouble(0);
                                flat[p * 2 + 1] = (float) pt.getDouble(1);
                            }
                        }
                        segments.add(flat);
                    }
                }
                parsedStrokes.add(new StrokePayload(color, width, alpha, segments));
            }
        }

        executor.execute(new Runnable() {
            @Override
            public void run() {
                Bitmap decoded = null;
                Bitmap mutable = null;
                try {
                    if (pageWidth <= 0 || pageHeight <= 0) {
                        promise.reject("INVALID_SIZE", "Page dimensions must be positive");
                        return;
                    }
                    File srcFile = PathGuard.resolveTrustedSourceFile(getTrustedSourceRoots(), basePngPath);
                    if (!srcFile.exists() || !srcFile.isFile()) {
                        promise.reject("FILE_NOT_FOUND", "Base DOC PNG does not exist");
                        return;
                    }
                    if (!OriginGuard.isPng(readHeader(srcFile, 32))) {
                        promise.reject("INVALID_PNG", "Base DOC file is not a valid PNG");
                        return;
                    }
                    File trustedRoot = getTrustedPrivateRoot();
                    File outFile = PathGuard.resolveTrustedPrivateFile(trustedRoot, outRootDir, outRelPath);
                    ensurePrivateParent(trustedRoot, outFile);

                    decoded = BitmapFactory.decodeFile(srcFile.getAbsolutePath());
                    if (decoded == null) {
                        promise.reject("DECODE_ERROR", "Unable to decode base DOC PNG");
                        return;
                    }
                    mutable = decoded.copy(Bitmap.Config.ARGB_8888, true);
                    if (mutable == null) {
                        promise.reject("BITMAP_ERROR", "Unable to allocate mutable bitmap");
                        return;
                    }

                    int bmpW = mutable.getWidth();
                    int bmpH = mutable.getHeight();
                    float sx = (float) (bmpW / pageWidth);
                    float sy = (float) (bmpH / pageHeight);
                    float avgScale = (sx + sy) * 0.5f;

                    Canvas canvas = new Canvas(mutable);
                    Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                    paint.setStyle(Paint.Style.STROKE);
                    paint.setStrokeCap(Paint.Cap.ROUND);
                    paint.setStrokeJoin(Paint.Join.ROUND);

                    float minSide = Math.min(bmpW, bmpH);
                    float maxPenWidth = Math.max(2.0f, minSide * 0.0026f);
                    float maxMarkerWidth = Math.max(6.0f, minSide * 0.012f);

                    for (StrokePayload stroke : parsedStrokes) {
                        int alpha = Math.max(0, Math.min(255, stroke.alpha));
                        float maxWidth = alpha < 255 ? maxMarkerWidth : maxPenWidth;
                        paint.setColor(stroke.color);
                        paint.setAlpha(alpha);
                        paint.setStrokeWidth(Math.max(1.5f, Math.min(maxWidth, (float) stroke.width * avgScale)));

                        for (float[] flat : stroke.segments) {
                            int len = flat.length / 2;
                            if (len <= 0) {
                                continue;
                            }
                            if (len == 1) {
                                float x = flat[0] * sx;
                                float y = flat[1] * sy;
                                paint.setStyle(Paint.Style.FILL);
                                canvas.drawCircle(x, y, Math.max(1.0f, paint.getStrokeWidth() * 0.5f), paint);
                                paint.setStyle(Paint.Style.STROKE);
                            } else {
                                Path path = new Path();
                                path.moveTo(flat[0] * sx, flat[1] * sy);
                                for (int p = 1; p < len; p++) {
                                    path.lineTo(flat[p * 2] * sx, flat[p * 2 + 1] * sy);
                                }
                                canvas.drawPath(path, paint);
                            }
                        }
                    }

                    byte[] pngBytes = encodeBitmapPng(mutable);
                    PathGuard.writeAtomic(outFile, pngBytes, true);

                    WritableMap out = Arguments.createMap();
                    out.putString("path", outFile.getAbsolutePath());
                    out.putInt("width", bmpW);
                    out.putInt("height", bmpH);
                    out.putDouble("byteLength", (double) pngBytes.length);
                    promise.resolve(out);
                } catch (Throwable t) {
                    promise.reject("COMPOSITE_ERROR", safeMessage(t));
                } finally {
                    if (mutable != null && !mutable.isRecycled()) {
                        mutable.recycle();
                    }
                    if (decoded != null && !decoded.isRecycled()) {
                        decoded.recycle();
                    }
                }
            }
        });
    }

    private static final class StrokePayload {
        final int color;
        final double width;
        final int alpha;
        final List<float[]> segments;

        StrokePayload(int color, double width, int alpha, List<float[]> segments) {
            this.color = color;
            this.width = width;
            this.alpha = alpha;
            this.segments = segments;
        }
    }

    @ReactMethod
    public void prepareTemplateTiles(
        final String srcPngPath,
        final double targetWidth,
        final double targetHeight,
        final String externalRoot,
        final String baseRelPrefix,
        final Promise promise
    ) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                Bitmap src = null;
                Bitmap scaled = null;
                try {
                    int tw = (int) Math.round(targetWidth);
                    int th = (int) Math.round(targetHeight);
                    if (tw <= 0 || th <= 0) {
                        promise.reject("INVALID_SIZE", "Target tile size must be positive");
                        return;
                    }
                    File trustedRoot = getTrustedPrivateRoot();
                    File trustedExtRoot = getTrustedExternalRoot();
                    File srcFile = PathGuard.resolveTrustedSourceFile(
                        Collections.singletonList(trustedRoot),
                        srcPngPath
                    );
                    if (!srcFile.exists() || !srcFile.isFile()) {
                        promise.reject("FILE_NOT_FOUND", "Section PNG does not exist");
                        return;
                    }
                    if (!OriginGuard.isPng(readHeader(srcFile, 32))) {
                        promise.reject("INVALID_PNG", "Section file is not a valid PNG");
                        return;
                    }
                    src = BitmapFactory.decodeFile(srcFile.getAbsolutePath());
                    if (src == null) {
                        promise.reject("DECODE_ERROR", "Unable to decode section PNG");
                        return;
                    }
                    int srcW = src.getWidth();
                    int srcH = src.getHeight();
                    int scaledH = Math.max(1, (int) Math.round((double) srcH * tw / Math.max(1, srcW)));
                    if (srcW != tw) {
                        scaled = Bitmap.createScaledBitmap(src, tw, scaledH, true);
                    } else {
                        scaled = src;
                    }

                    List<String> tilePaths = new ArrayList<String>();
                    int step = Math.max(1, th - TILE_OVERLAP_PX);
                    int y = 0;
                    int pageIdx = 0;
                    while (y < scaledH || pageIdx == 0) {
                        int sliceH = Math.min(th, Math.max(0, scaledH - y));
                        Bitmap tile = Bitmap.createBitmap(tw, th, Bitmap.Config.ARGB_8888);
                        try {
                            Canvas canvas = new Canvas(tile);
                            canvas.drawColor(Color.WHITE);
                            if (sliceH > 0) {
                                android.graphics.Rect srcRect = new android.graphics.Rect(0, y, tw, y + sliceH);
                                android.graphics.Rect dstRect = new android.graphics.Rect(0, 0, tw, sliceH);
                                canvas.drawBitmap(scaled, srcRect, dstRect, null);
                            }
                            String relName = baseRelPrefix + "_p" + pageIdx + ".png";
                            File outFile = PathGuard.resolveTrustedPublicWorkspaceFile(
                                trustedExtRoot,
                                externalRoot,
                                "MyStyle/Manual",
                                relName
                            );
                            File parent = outFile.getParentFile();
                            if (parent != null && !parent.exists()) {
                                parent.mkdirs();
                            }
                            byte[] pngBytes = encodeBitmapPng(tile);
                            PathGuard.writeAtomic(outFile, pngBytes, false);
                            tilePaths.add(outFile.getAbsolutePath());
                        } finally {
                            tile.recycle();
                        }
                        if (y + th >= scaledH) {
                            break;
                        }
                        y += step;
                        pageIdx++;
                    }

                    WritableArray arr = Arguments.createArray();
                    for (String p : tilePaths) {
                        arr.pushString(p);
                    }
                    WritableMap out = Arguments.createMap();
                    out.putArray("tiles", arr);
                    out.putInt("width", tw);
                    out.putInt("height", th);
                    out.putInt("sourceWidth", srcW);
                    out.putInt("sourceHeight", srcH);
                    out.putInt("pageCount", tilePaths.size());
                    promise.resolve(out);
                } catch (Throwable t) {
                    promise.reject("TILE_ERROR", safeMessage(t));
                } finally {
                    if (scaled != null && scaled != src && !scaled.isRecycled()) {
                        scaled.recycle();
                    }
                    if (src != null && !src.isRecycled()) {
                        src.recycle();
                    }
                }
            }
        });
    }

    private File getTrustedPrivateRoot() throws IOException {
        return PathGuard.resolveExpectedPluginDataRoot(
            getReactApplicationContext().getFilesDir(),
            PathGuard.PLUGIN_ID
        );
    }

    private List<File> getTrustedSourceRoots() throws IOException {
        return Collections.singletonList(getTrustedPrivateRoot());
    }

    private File getTrustedExternalRoot() throws IOException {
        File extDir = Environment.getExternalStorageDirectory();
        if (extDir == null) {
            extDir = new File("/storage/emulated/0");
        }
        return extDir.getCanonicalFile();
    }

    private static void ensurePrivateParent(File trustedRoot, File target) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            if (!parent.mkdirs() && !parent.exists()) {
                throw new IOException("Unable to create parent directory");
            }
        }
        File cur = parent;
        while (cur != null) {
            PathGuard.lockDownPrivateDir(cur);
            if (cur.equals(trustedRoot)) {
                break;
            }
            cur = cur.getParentFile();
        }
    }

    private static byte[] encodeBitmapPng(Bitmap bitmap) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, baos)) {
            throw new IOException("PNG compression failed");
        }
        return baos.toByteArray();
    }

    private static byte[] readHeader(File file, int maxBytes) throws IOException {
        FileInputStream fis = new FileInputStream(file);
        try {
            byte[] buf = new byte[maxBytes];
            int n = fis.read(buf);
            if (n <= 0) {
                return new byte[0];
            }
            if (n == buf.length) {
                return buf;
            }
            byte[] trimmed = new byte[n];
            System.arraycopy(buf, 0, trimmed, 0, n);
            return trimmed;
        } finally {
            fis.close();
        }
    }

    private static byte[] readAllBytes(File file, int maxBytes) throws IOException {
        if (file.length() > maxBytes) {
            throw new IOException("File exceeds maximum allowed size");
        }
        InputStream in = new BufferedInputStream(new FileInputStream(file));
        try {
            return readStreamBounded(in, maxBytes);
        } finally {
            in.close();
        }
    }

    private static byte[] readStreamBounded(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = in.read(buf)) >= 0) {
            total += n;
            if (total > maxBytes) {
                throw new IOException("Payload exceeds size limit");
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static String safeMessage(Throwable t) {
        return safeMessage(t, null);
    }

    private static String safeMessage(Throwable t, String secretToRedact) {
        String msg = t.getMessage();
        String base = (msg == null || msg.isEmpty()) ? t.getClass().getSimpleName() : msg;
        if (secretToRedact != null && !secretToRedact.isEmpty() && base.contains(secretToRedact)) {
            return base.replace(secretToRedact, "[redacted]");
        }
        return base;
    }
}
