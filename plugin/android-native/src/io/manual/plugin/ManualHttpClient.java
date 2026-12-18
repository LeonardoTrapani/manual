package io.manual.plugin;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.Charset;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.Locale;

/**
 * Redirect-disabled, origin-pinned HTTPS client for JSON requests, pairing,
 * and file-streamed multipart prompt uploads.
 *
 * Replaces React Native's XHR/fetch transport in production because RN 0.79
 * ignores fetch({ redirect: 'manual' }) and would follow 3xx redirects before
 * JS can inspect the response, potentially leaking bearer tokens, pairing codes,
 * or handwritten drawings.
 */
public final class ManualHttpClient {
    public static final int MAX_JSON_REQUEST_BYTES = 256 * 1024;
    public static final int MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;
    public static final int MAX_META_BYTES = 64 * 1024;
    public static final int MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
    public static final int MAX_UPLOAD_INK_BYTES = 512 * 1024;
    public static final long MAX_TOTAL_UPLOAD_BYTES = 24L * 1024L * 1024L;
    public static final long MAX_PDF_DOWNLOAD_BYTES = 64L * 1024L * 1024L;
    public static final int MIN_TIMEOUT_MS = 1_000;
    public static final int MAX_TIMEOUT_MS = 120_000;
    public static final int DEFAULT_JSON_TIMEOUT_MS = 20_000;
    public static final int DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;
    public static final int DEFAULT_PDF_DOWNLOAD_TIMEOUT_MS = 60_000;
    public static final long STALE_DOWNLOAD_TEMP_AGE_MS = 60L * 60L * 1000L;

    private static final String DOWNLOAD_TEMP_PREFIX = ".manual_dl_";
    private static final String DOWNLOAD_TEMP_SUFFIX = ".tmp";
    private static final int DOWNLOAD_TEMP_RANDOM_BYTES = 16;
    private static final int DOWNLOAD_TEMP_HEX_LENGTH = DOWNLOAD_TEMP_RANDOM_BYTES * 2;
    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final byte[] CRLF = "\r\n".getBytes(UTF8);

    public interface ConnectionFactory {
        HttpURLConnection open(URI uri) throws IOException;
    }

    public static final ConnectionFactory DEFAULT_CONNECTION_FACTORY = new ConnectionFactory() {
        @Override
        public HttpURLConnection open(URI uri) throws IOException {
            return (HttpURLConnection) uri.toURL().openConnection();
        }
    };

    public static final class HttpResult {
        public final int status;
        public final String body;

        public HttpResult(int status, String body) {
            this.status = status;
            this.body = body == null ? "" : body;
        }
    }

    public static final class RedirectBlockedException extends IOException {
        public final int status;

        public RedirectBlockedException(int status) {
            super("Redirect blocked (HTTP " + status + ") to protect device token and payload");
            this.status = status;
        }
    }

    public static final class PayloadTooLargeException extends IOException {
        public PayloadTooLargeException(String message) {
            super(message);
        }
    }

    public static final class InvalidUploadFileException extends IOException {
        public final String code;

        public InvalidUploadFileException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    public static final class PdfDownloadResult {
        public final String path;
        public final String sha256;
        public final long byteLength;

        public PdfDownloadResult(String path, String sha256, long byteLength) {
            this.path = path;
            this.sha256 = sha256;
            this.byteLength = byteLength;
        }
    }

    public static final class InvalidPdfException extends IOException {
        public final String code;

        public InvalidPdfException(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    public static final class PdfDownloadHttpException extends IOException {
        public final int status;

        public PdfDownloadHttpException(int status, String message) {
            super(message);
            this.status = status;
        }
    }

    static void reportVersion(HttpURLConnection conn) {
        conn.setRequestProperty("X-Manual-Plugin-Version", "0.1.0-alpha.3");
    }

    private ManualHttpClient() {}

    public static HttpResult requestJson(
        String method,
        String urlStr,
        String expectedOrigin,
        String bearerToken,
        String jsonBody,
        int timeoutMs
    ) throws IOException {
        return requestJson(
            method,
            urlStr,
            expectedOrigin,
            bearerToken,
            jsonBody,
            timeoutMs,
            DEFAULT_CONNECTION_FACTORY
        );
    }

    public static HttpResult requestJson(
        String method,
        String urlStr,
        String expectedOrigin,
        String bearerToken,
        String jsonBody,
        int timeoutMs,
        ConnectionFactory factory
    ) throws IOException {
        if (method == null) {
            throw new SecurityException("HTTP method is required");
        }
        String normalizedMethod = method.trim().toUpperCase(Locale.ROOT);
        if (!"GET".equals(normalizedMethod) && !"POST".equals(normalizedMethod)) {
            throw new SecurityException("Unsupported HTTP method: " + normalizedMethod);
        }
        validateBearerToken(bearerToken);
        URI uri = OriginGuard.validatePinnedHttpsUrl(urlStr, expectedOrigin);

        byte[] bodyBytes = null;
        if ("POST".equals(normalizedMethod) && jsonBody != null) {
            bodyBytes = jsonBody.getBytes(UTF8);
            if (bodyBytes.length > MAX_JSON_REQUEST_BYTES) {
                throw new PayloadTooLargeException(
                    "JSON request body exceeds maximum size (" + MAX_JSON_REQUEST_BYTES + " bytes)"
                );
            }
        } else if (!"POST".equals(normalizedMethod) && jsonBody != null && !jsonBody.isEmpty()) {
            throw new SecurityException("Request body is not allowed for " + normalizedMethod);
        }

        int clampedTimeout = clampTimeout(timeoutMs, DEFAULT_JSON_TIMEOUT_MS);
        ConnectionFactory effectiveFactory = factory != null ? factory : DEFAULT_CONNECTION_FACTORY;
        HttpURLConnection conn = null;
        try {
            conn = effectiveFactory.open(uri);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(Math.min(15_000, clampedTimeout));
            conn.setReadTimeout(clampedTimeout);
            conn.setRequestMethod(normalizedMethod);
            reportVersion(conn);
            conn.setRequestProperty("Accept", "application/json");
            if (bearerToken != null && !bearerToken.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
            }
            if ("POST".equals(normalizedMethod)) {
                if (bodyBytes != null) {
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(bodyBytes.length);
                    OutputStream os = conn.getOutputStream();
                    try {
                        os.write(bodyBytes);
                        os.flush();
                    } finally {
                        os.close();
                    }
                } else {
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(0);
                    conn.getOutputStream().close();
                }
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                throw new RedirectBlockedException(status);
            }

            InputStream in = (status >= 200 && status < 400)
                ? conn.getInputStream()
                : conn.getErrorStream();
            String responseBody = "";
            if (in != null) {
                try {
                    byte[] respBytes = readStreamBounded(in, MAX_JSON_RESPONSE_BYTES);
                    responseBody = new String(respBytes, UTF8);
                } finally {
                    in.close();
                }
            }
            return new HttpResult(status, responseBody);
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    public static HttpResult uploadPromptMultipart(
        String urlStr,
        String expectedOrigin,
        String bearerToken,
        String metaJson,
        File trustedPrivateRoot,
        String imageAbsPath,
        String imageFileName,
        String pageAbsPath,
        String inkAbsPath,
        int timeoutMs
    ) throws IOException {
        return uploadPromptMultipart(
            urlStr,
            expectedOrigin,
            bearerToken,
            metaJson,
            trustedPrivateRoot,
            imageAbsPath,
            imageFileName,
            pageAbsPath,
            inkAbsPath,
            timeoutMs,
            DEFAULT_CONNECTION_FACTORY
        );
    }

    public static HttpResult uploadPromptMultipart(
        String urlStr,
        String expectedOrigin,
        String bearerToken,
        String metaJson,
        File trustedPrivateRoot,
        String imageAbsPath,
        String imageFileName,
        String pageAbsPath,
        String inkAbsPath,
        int timeoutMs,
        ConnectionFactory factory
    ) throws IOException {
        validateBearerToken(bearerToken);
        URI uri = OriginGuard.validatePinnedHttpsUrl(urlStr, expectedOrigin);

        if (metaJson == null || metaJson.isEmpty()) {
            throw new SecurityException("Prompt metadata JSON is required");
        }
        byte[] metaBytes = metaJson.getBytes(UTF8);
        if (metaBytes.length > MAX_META_BYTES) {
            throw new PayloadTooLargeException("Prompt metadata exceeds maximum allowed size");
        }

        File imageFile = resolveValidatedUploadPng(trustedPrivateRoot, imageAbsPath, "Prompt image");
        long imageLength = imageFile.length();
        String safeImageName = "lasso.png".equals(imageFileName) ? "lasso.png" : "page.png";

        File pageFile = null;
        long pageLength = 0L;
        if (pageAbsPath != null && !pageAbsPath.isEmpty()) {
            pageFile = resolveValidatedUploadPng(trustedPrivateRoot, pageAbsPath, "Context page image");
            pageLength = pageFile.length();
        }

        File inkFile = null;
        long inkLength = 0L;
        if (inkAbsPath != null && !inkAbsPath.isEmpty()) {
            inkFile = PathGuard.resolveTrustedSourceFile(
                Collections.singletonList(trustedPrivateRoot),
                inkAbsPath
            );
            if (!inkFile.exists() || !inkFile.isFile()) {
                throw new InvalidUploadFileException("FILE_NOT_FOUND", "Ink payload file does not exist");
            }
            inkLength = inkFile.length();
            if (inkLength > MAX_UPLOAD_INK_BYTES) {
                throw new PayloadTooLargeException("Ink payload exceeds maximum allowed size");
            }
        }

        String boundary = generateBoundary();
        byte[] metaHeader = partHeader(boundary, "meta", null, "application/json; charset=utf-8");
        byte[] imageHeader = partHeader(boundary, "image", safeImageName, "image/png");
        byte[] pageHeader = pageFile != null
            ? partHeader(boundary, "page", "context-page.png", "image/png")
            : null;
        byte[] inkHeader = inkFile != null
            ? partHeader(boundary, "ink", null, "application/json; charset=utf-8")
            : null;
        byte[] closingBoundary = ("--" + boundary + "--\r\n").getBytes(UTF8);

        long totalLength =
            metaHeader.length + metaBytes.length + CRLF.length
            + imageHeader.length + imageLength + CRLF.length
            + (pageHeader != null ? pageHeader.length + pageLength + CRLF.length : 0L)
            + (inkHeader != null ? inkHeader.length + inkLength + CRLF.length : 0L)
            + closingBoundary.length;

        if (totalLength > MAX_TOTAL_UPLOAD_BYTES) {
            throw new PayloadTooLargeException(
                "Total multipart upload exceeds maximum allowed size (" + MAX_TOTAL_UPLOAD_BYTES + " bytes)"
            );
        }

        int clampedTimeout = clampTimeout(timeoutMs, DEFAULT_UPLOAD_TIMEOUT_MS);
        ConnectionFactory effectiveFactory = factory != null ? factory : DEFAULT_CONNECTION_FACTORY;
        HttpURLConnection conn = null;
        try {
            conn = effectiveFactory.open(uri);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(Math.min(15_000, clampedTimeout));
            conn.setReadTimeout(clampedTimeout);
            conn.setRequestMethod("POST");
            reportVersion(conn);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            if (bearerToken != null && !bearerToken.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
            }
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(totalLength);

            OutputStream os = conn.getOutputStream();
            try {
                os.write(metaHeader);
                os.write(metaBytes);
                os.write(CRLF);

                os.write(imageHeader);
                streamFileExact(imageFile, imageLength, os);
                os.write(CRLF);

                if (pageFile != null && pageHeader != null) {
                    os.write(pageHeader);
                    streamFileExact(pageFile, pageLength, os);
                    os.write(CRLF);
                }

                if (inkFile != null && inkHeader != null) {
                    os.write(inkHeader);
                    streamFileExact(inkFile, inkLength, os);
                    os.write(CRLF);
                }

                os.write(closingBoundary);
                os.flush();
            } finally {
                os.close();
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                throw new RedirectBlockedException(status);
            }

            InputStream in = (status >= 200 && status < 400)
                ? conn.getInputStream()
                : conn.getErrorStream();
            String responseBody = "";
            if (in != null) {
                try {
                    byte[] respBytes = readStreamBounded(in, MAX_JSON_RESPONSE_BYTES);
                    responseBody = new String(respBytes, UTF8);
                } finally {
                    in.close();
                }
            }
            return new HttpResult(status, responseBody);
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    public static PdfDownloadResult downloadPdfToPublic(
        String urlStr,
        String expectedOrigin,
        String bearerToken,
        String expectedSha256,
        long expectedByteLength,
        File targetFile,
        int timeoutMs
    ) throws IOException {
        return downloadPdfToPublic(
            urlStr,
            expectedOrigin,
            bearerToken,
            expectedSha256,
            expectedByteLength,
            targetFile,
            timeoutMs,
            DEFAULT_CONNECTION_FACTORY
        );
    }

    public static PdfDownloadResult downloadPdfToPublic(
        String urlStr,
        String expectedOrigin,
        String bearerToken,
        String expectedSha256,
        long expectedByteLength,
        File targetFile,
        int timeoutMs,
        ConnectionFactory factory
    ) throws IOException {
        validateBearerToken(bearerToken);
        URI uri = OriginGuard.validatePinnedHttpsUrl(urlStr, expectedOrigin);
        if (!OriginGuard.isValidSha256Hex(expectedSha256)) {
            throw new SecurityException("Expected SHA-256 hex digest is required");
        }
        String normalizedExpectedHash = expectedSha256.toLowerCase(Locale.ROOT);
        if (expectedByteLength < 5L || expectedByteLength > MAX_PDF_DOWNLOAD_BYTES) {
            throw new PayloadTooLargeException(
                "Expected PDF byte length is out of allowed bounds (5.." + MAX_PDF_DOWNLOAD_BYTES + ")"
            );
        }
        if (targetFile == null) {
            throw new SecurityException("Destination PDF path is required");
        }
        File parent = targetFile.getParentFile();
        if (parent == null) {
            throw new IOException("Destination PDF has no parent directory");
        }
        if (!parent.exists() && !parent.mkdirs() && !parent.exists()) {
            throw new IOException("Unable to create destination directory");
        }
        if (Files.exists(targetFile.toPath(), LinkOption.NOFOLLOW_LINKS)) {
            throw new FileAlreadyExistsException(targetFile.getAbsolutePath());
        }

        cleanupStaleDownloadTemps(parent);

        int clampedTimeout = clampTimeout(timeoutMs, DEFAULT_PDF_DOWNLOAD_TIMEOUT_MS);
        ConnectionFactory effectiveFactory = factory != null ? factory : DEFAULT_CONNECTION_FACTORY;
        HttpURLConnection conn = null;
        File tmp = null;
        InputStream in = null;
        FileOutputStream fos = null;
        try {
            conn = effectiveFactory.open(uri);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(Math.min(15_000, clampedTimeout));
            conn.setReadTimeout(clampedTimeout);
            conn.setRequestMethod("GET");
            reportVersion(conn);
            conn.setRequestProperty("Accept", "application/pdf");
            if (bearerToken != null && !bearerToken.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
            }

            int status = conn.getResponseCode();
            if (status >= 300 && status < 400) {
                throw new RedirectBlockedException(status);
            }
            if (status != 200) {
                throw new PdfDownloadHttpException(status, "PDF download failed with HTTP " + status);
            }

            long advertisedLen = conn.getContentLengthLong();
            if (advertisedLen > MAX_PDF_DOWNLOAD_BYTES) {
                throw new PayloadTooLargeException("PDF exceeds 64 MiB download limit");
            }

            MessageDigest digest;
            try {
                digest = MessageDigest.getInstance("SHA-256");
            } catch (NoSuchAlgorithmException e) {
                throw new IOException("SHA-256 unavailable", e);
            }

            tmp = new File(parent, generateDownloadTempName());
            if (!tmp.createNewFile()) {
                throw new IOException("Unable to create temporary download file");
            }

            in = new BufferedInputStream(conn.getInputStream());
            fos = new FileOutputStream(tmp);

            byte[] buf = new byte[8192];
            byte[] header = new byte[1024];
            int headerFilled = 0;
            long totalBytes = 0L;
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n == 0) {
                    continue;
                }
                totalBytes += n;
                if (totalBytes > MAX_PDF_DOWNLOAD_BYTES) {
                    throw new PayloadTooLargeException("PDF exceeds 64 MiB download limit");
                }
                if (headerFilled < header.length) {
                    int toCopy = Math.min(header.length - headerFilled, n);
                    System.arraycopy(buf, 0, header, headerFilled, toCopy);
                    headerFilled += toCopy;
                }
                digest.update(buf, 0, n);
                fos.write(buf, 0, n);
            }

            fos.flush();
            try {
                fos.getFD().sync();
            } catch (IOException ignored) {
                // Best-effort fsync
            }
            fos.close();
            fos = null;
            in.close();
            in = null;

            if (!OriginGuard.isPdfHeader(header)) {
                throw new InvalidPdfException("INVALID_PDF", "Missing PDF header");
            }
            if (totalBytes != expectedByteLength) {
                throw new InvalidPdfException(
                    "PDF_LENGTH_MISMATCH",
                    "Downloaded PDF length (" + totalBytes + ") does not match expected length (" + expectedByteLength + ")"
                );
            }
            String actualHash = PathGuard.toLowerHex(digest.digest());
            if (!actualHash.equals(normalizedExpectedHash)) {
                throw new InvalidPdfException(
                    "PDF_HASH_MISMATCH",
                    "Downloaded PDF SHA-256 does not match expected digest"
                );
            }

            PathGuard.moveIfAbsent(tmp, targetFile);
            return new PdfDownloadResult(targetFile.getAbsolutePath(), actualHash, totalBytes);
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (IOException ignored) {
                }
            }
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {
                }
            }
            if (conn != null) {
                conn.disconnect();
            }
            if (tmp != null && tmp.exists()) {
                tmp.delete();
            }
        }
    }

    public static String generateDownloadTempName() {
        byte[] bytes = new byte[DOWNLOAD_TEMP_RANDOM_BYTES];
        RANDOM.nextBytes(bytes);
        return DOWNLOAD_TEMP_PREFIX + PathGuard.toLowerHex(bytes) + DOWNLOAD_TEMP_SUFFIX;
    }

    public static boolean isGeneratedDownloadTempName(String name) {
        if (name == null) {
            return false;
        }
        int prefixLen = DOWNLOAD_TEMP_PREFIX.length();
        int suffixLen = DOWNLOAD_TEMP_SUFFIX.length();
        if (name.length() != prefixLen + DOWNLOAD_TEMP_HEX_LENGTH + suffixLen) {
            return false;
        }
        if (!name.startsWith(DOWNLOAD_TEMP_PREFIX) || !name.endsWith(DOWNLOAD_TEMP_SUFFIX)) {
            return false;
        }
        for (int i = prefixLen; i < prefixLen + DOWNLOAD_TEMP_HEX_LENGTH; i++) {
            char c = name.charAt(i);
            boolean isLowerHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!isLowerHex) {
                return false;
            }
        }
        return true;
    }

    /**
     * Deletes orphaned .manual_dl_<32 lowercase hex>.tmp files older than 1 hour left behind by
     * killed downloads. Guarded by PathGuard and never follows symlinks.
     */
    public static void cleanupStaleDownloadTemps(File parentDir) {
        if (parentDir == null) {
            return;
        }
        Path parentPath = parentDir.toPath();
        if (Files.isSymbolicLink(parentPath)) {
            return;
        }
        File canonicalParent;
        try {
            canonicalParent = parentDir.getCanonicalFile();
        } catch (IOException ignored) {
            return;
        }
        File[] entries = parentDir.listFiles();
        if (entries == null) {
            return;
        }
        long nowMs = System.currentTimeMillis();
        for (File entry : entries) {
            if (entry == null) {
                continue;
            }
            String name = entry.getName();
            if (!isGeneratedDownloadTempName(name)) {
                continue;
            }
            try {
                PathGuard.validateRelativePath(name);
                Path entryPath = entry.toPath();
                BasicFileAttributes attrs = Files.readAttributes(
                    entryPath,
                    BasicFileAttributes.class,
                    LinkOption.NOFOLLOW_LINKS
                );
                if (attrs.isSymbolicLink() || !attrs.isRegularFile()) {
                    continue;
                }
                File canonicalEntry = entry.getCanonicalFile();
                if (!PathGuard.isInside(canonicalParent, canonicalEntry)) {
                    continue;
                }
                long ageMs = nowMs - attrs.lastModifiedTime().toMillis();
                if (ageMs > STALE_DOWNLOAD_TEMP_AGE_MS) {
                    Files.deleteIfExists(entryPath);
                }
            } catch (IOException | SecurityException ignored) {
                // Best-effort cleanup: never fail an active download or touch unsafe entries.
            }
        }
    }

    public static void validateBearerToken(String bearerToken) {
        if (bearerToken == null) {
            return;
        }
        if (bearerToken.indexOf('\r') >= 0 || bearerToken.indexOf('\n') >= 0 || bearerToken.indexOf('\0') >= 0) {
            throw new SecurityException("Invalid characters in authorization token");
        }
    }

    private static File resolveValidatedUploadPng(
        File trustedPrivateRoot,
        String absPath,
        String label
    ) throws IOException {
        File f = PathGuard.resolveTrustedSourceFile(
            Collections.singletonList(trustedPrivateRoot),
            absPath
        );
        if (!f.exists() || !f.isFile()) {
            throw new InvalidUploadFileException("FILE_NOT_FOUND", label + " file does not exist");
        }
        long len = f.length();
        if (len <= 0L) {
            throw new InvalidUploadFileException("INVALID_PNG", label + " file is empty");
        }
        if (len > MAX_UPLOAD_IMAGE_BYTES) {
            throw new PayloadTooLargeException(label + " exceeds maximum allowed size");
        }
        byte[] header = readHeader(f, 32);
        if (!OriginGuard.isPng(header)) {
            throw new InvalidUploadFileException("INVALID_PNG", label + " is not a valid PNG");
        }
        return f;
    }

    private static byte[] partHeader(
        String boundary,
        String fieldName,
        String fileName,
        String contentType
    ) {
        StringBuilder sb = new StringBuilder(128);
        sb.append("--").append(boundary).append("\r\n");
        sb.append("Content-Disposition: form-data; name=\"").append(fieldName).append("\"");
        if (fileName != null) {
            sb.append("; filename=\"").append(fileName).append("\"");
        }
        sb.append("\r\n");
        if (contentType != null) {
            sb.append("Content-Type: ").append(contentType).append("\r\n");
        }
        sb.append("\r\n");
        return sb.toString().getBytes(UTF8);
    }

    private static String generateBoundary() {
        byte[] rnd = new byte[16];
        RANDOM.nextBytes(rnd);
        StringBuilder sb = new StringBuilder(48);
        sb.append("----ManualBoundary");
        for (byte b : rnd) {
            int v = b & 0xFF;
            if (v < 16) {
                sb.append('0');
            }
            sb.append(Integer.toHexString(v));
        }
        return sb.toString();
    }

    private static int clampTimeout(int timeoutMs, int fallback) {
        if (timeoutMs <= 0) {
            return fallback;
        }
        return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, timeoutMs));
    }

    private static void streamFileExact(File file, long expectedLen, OutputStream out) throws IOException {
        InputStream in = new BufferedInputStream(new FileInputStream(file));
        try {
            byte[] buf = new byte[8192];
            long remaining = expectedLen;
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n > remaining) {
                    throw new IOException("Upload file grew during streaming");
                }
                out.write(buf, 0, n);
                remaining -= n;
            }
            if (remaining != 0L) {
                throw new IOException("Upload file truncated during streaming");
            }
        } finally {
            in.close();
        }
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

    private static byte[] readStreamBounded(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = in.read(buf)) >= 0) {
            total += n;
            if (total > maxBytes) {
                throw new PayloadTooLargeException("HTTP response exceeds maximum allowed size");
            }
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }
}
