package io.manual.plugin;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.Charset;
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
    public static final int MIN_TIMEOUT_MS = 1_000;
    public static final int MAX_TIMEOUT_MS = 60_000;
    public static final int DEFAULT_JSON_TIMEOUT_MS = 20_000;
    public static final int DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;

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
            conn.setRequestProperty("Accept", "application/json");
            if (bearerToken != null && !bearerToken.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
            }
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
