package io.manual.plugin;

import java.net.URI;
import java.net.URISyntaxException;

/**
 * Enforces HTTPS origin pinning and PNG header validation so bearer tokens
 * are never sent to an unexpected origin or redirected elsewhere.
 */
public final class OriginGuard {
    private static final byte[] PNG_MAGIC = new byte[] {
        (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
    };
    private static final byte[] PDF_MAGIC = new byte[] {
        (byte) '%', (byte) 'P', (byte) 'D', (byte) 'F', (byte) '-'
    };

    private OriginGuard() {}

    public static URI validatePinnedHttpsUrl(String urlStr, String expectedOrigin) {
        if (urlStr == null || expectedOrigin == null) {
            throw new SecurityException("URL and expected origin are required");
        }
        final URI target;
        final URI expected;
        try {
            target = new URI(urlStr);
            expected = new URI(expectedOrigin);
        } catch (URISyntaxException e) {
            throw new SecurityException("Malformed URI");
        }

        String expectedScheme = expected.getScheme();
        if (!"https".equalsIgnoreCase(expectedScheme)) {
            throw new SecurityException("Only HTTPS origins are allowed");
        }
        if (expected.getUserInfo() != null || target.getUserInfo() != null) {
            throw new SecurityException("Embedded URI credentials are forbidden");
        }
        if (expected.getHost() == null || target.getHost() == null) {
            throw new SecurityException("URI host is required");
        }
        if (!"https".equalsIgnoreCase(target.getScheme())) {
            throw new SecurityException("Target URL must use HTTPS");
        }
        if (!expected.getHost().equalsIgnoreCase(target.getHost())) {
            throw new SecurityException("Target host does not match pinned origin");
        }
        if (effectivePort(expected) != effectivePort(target)) {
            throw new SecurityException("Target port does not match pinned origin");
        }
        return target;
    }

    public static int effectivePort(URI uri) {
        int port = uri.getPort();
        if (port > 0) {
            return port;
        }
        if ("https".equalsIgnoreCase(uri.getScheme())) {
            return 443;
        }
        if ("http".equalsIgnoreCase(uri.getScheme())) {
            return 80;
        }
        return -1;
    }

    public static boolean isPng(byte[] bytes) {
        if (bytes == null || bytes.length < 24) {
            return false;
        }
        for (int i = 0; i < PNG_MAGIC.length; i++) {
            if (bytes[i] != PNG_MAGIC[i]) {
                return false;
            }
        }
        return bytes[12] == 'I' && bytes[13] == 'H' && bytes[14] == 'D' && bytes[15] == 'R';
    }

    public static int[] readPngDimensions(byte[] bytes) {
        if (!isPng(bytes)) {
            return null;
        }
        int width = ((bytes[16] & 0xFF) << 24)
            | ((bytes[17] & 0xFF) << 16)
            | ((bytes[18] & 0xFF) << 8)
            | (bytes[19] & 0xFF);
        int height = ((bytes[20] & 0xFF) << 24)
            | ((bytes[21] & 0xFF) << 16)
            | ((bytes[22] & 0xFF) << 8)
            | (bytes[23] & 0xFF);
        if (width <= 0 || height <= 0) {
            return null;
        }
        return new int[] { width, height };
    }

    public static boolean isPdfHeader(byte[] bytes) {
        if (bytes == null || bytes.length < PDF_MAGIC.length) {
            return false;
        }
        // Preserve originals with a preamble, using the same window as the upload validator.
        for (int i = 0; i <= Math.min(1024, bytes.length) - PDF_MAGIC.length; i++) {
            int j = 0;
            while (j < PDF_MAGIC.length && bytes[i + j] == PDF_MAGIC[j]) j++;
            if (j == PDF_MAGIC.length) return true;
        }
        return false;
    }

    public static boolean isValidSha256Hex(String hex) {
        if (hex == null || hex.length() != 64) {
            return false;
        }
        for (int i = 0; i < 64; i++) {
            char c = hex.charAt(i);
            boolean ok = (c >= '0' && c <= '9')
                || (c >= 'a' && c <= 'f')
                || (c >= 'A' && c <= 'F');
            if (!ok) {
                return false;
            }
        }
        return true;
    }
}
