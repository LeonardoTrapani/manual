import io.manual.plugin.ManualHttpClient;
import io.manual.plugin.OriginGuard;
import io.manual.plugin.PathGuard;

import java.io.File;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.Collections;

/**
 * JVM conformance harness invoked by test/conformance.test.ts to compare our production Java
 * classes (PathGuard, OriginGuard, ManualHttpClient) directly against src/nativeStorage.ts.
 */
public final class NativeConformance {
    private static ManualHttpClient.ConnectionFactory loopbackFactory(final String loopbackBase) {
        return new ManualHttpClient.ConnectionFactory() {
            @Override
            public HttpURLConnection open(URI uri) throws IOException {
                String path = uri.getRawPath() == null ? "" : uri.getRawPath();
                String query = uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery();
                URI target = URI.create(loopbackBase + path + query);
                return (HttpURLConnection) target.toURL().openConnection();
            }
        };
    }

    private static String mapExceptionCode(Throwable err) {
        if (err instanceof ManualHttpClient.RedirectBlockedException) {
            return "HTTP_REDIRECT_BLOCKED";
        }
        if (err instanceof ManualHttpClient.PayloadTooLargeException) {
            return "PAYLOAD_TOO_LARGE";
        }
        if (err instanceof ManualHttpClient.InvalidUploadFileException) {
            return ((ManualHttpClient.InvalidUploadFileException) err).code;
        }
        if (err instanceof SecurityException) {
            return "HTTP_SECURITY_ERROR";
        }
        return "HTTP_NETWORK_ERROR";
    }

    public static void main(String[] args) {
        if (args.length == 0) {
            System.out.println("ERR:NO_CMD");
            return;
        }
        String cmd = args[0];
        try {
            if ("origin".equals(cmd)) {
                URI uri = OriginGuard.validatePinnedHttpsUrl(args[1], args[2]);
                System.out.println("OK:" + uri.toString());
                return;
            }
            if ("private".equals(cmd)) {
                File trusted = new File(args[1]);
                File out = PathGuard.resolveTrustedPrivateFile(trusted, args[2], args[3]);
                System.out.println("OK:" + out.getPath());
                return;
            }
            if ("public".equals(cmd)) {
                File trusted = new File(args[1]);
                String reqRoot = args[2].isEmpty() ? null : args[2];
                File out = PathGuard.resolveTrustedPublicWorkspaceFile(trusted, reqRoot, args[3], args[4]);
                System.out.println("OK:" + out.getPath());
                return;
            }
            if ("source".equals(cmd)) {
                File root = new File(args[1]);
                File out = PathGuard.resolveTrustedSourceFile(Collections.singletonList(root), args[2]);
                System.out.println("OK:" + out.getPath());
                return;
            }
            if ("hash".equals(cmd)) {
                PathGuard.FileHashResult res = PathGuard.sha256File(new File(args[1]));
                System.out.println("OK:" + res.sha256 + ":" + res.byteLength);
                return;
            }
            if ("requestJson".equals(cmd)) {
                String loopback = args[1];
                String method = args[2];
                String url = args[3];
                String origin = args[4];
                String token = args[5].isEmpty() ? null : args[5];
                String body = args[6].isEmpty() ? null : args[6];
                int timeoutMs = Integer.parseInt(args[7]);
                ManualHttpClient.HttpResult res = ManualHttpClient.requestJson(
                    method,
                    url,
                    origin,
                    token,
                    body,
                    timeoutMs,
                    loopbackFactory(loopback)
                );
                System.out.println("OK:" + res.status + ":" + res.body);
                return;
            }
            if ("upload".equals(cmd)) {
                String loopback = args[1];
                String url = args[2];
                String origin = args[3];
                String token = args[4].isEmpty() ? null : args[4];
                String metaJson = args[5];
                File privateRoot = new File(args[6]);
                String imgPath = args[7];
                String imgName = args[8];
                String pagePath = args[9].isEmpty() ? null : args[9];
                String inkPath = args[10].isEmpty() ? null : args[10];
                int timeoutMs = Integer.parseInt(args[11]);
                ManualHttpClient.HttpResult res = ManualHttpClient.uploadPromptMultipart(
                    url,
                    origin,
                    token,
                    metaJson,
                    privateRoot,
                    imgPath,
                    imgName,
                    pagePath,
                    inkPath,
                    timeoutMs,
                    loopbackFactory(loopback)
                );
                System.out.println("OK:" + res.status + ":" + res.body);
                return;
            }
            System.out.println("ERR:UNKNOWN_CMD");
        } catch (Throwable err) {
            System.out.println("ERR:" + mapExceptionCode(err) + ":" + err.getMessage());
        }
    }
}
