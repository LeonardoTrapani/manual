import io.manual.plugin.ManualHttpClient;
import io.manual.plugin.PathGuard;
import java.io.File;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;

// Run the packaged client's multipart encoder against the local Manual server.
public class NativeUpload {
  public static void main(String[] args) throws Exception {
    URI local = URI.create(args[0]);
    if (!"127.0.0.1".equals(local.getHost())) throw new AssertionError("Expected loopback");
    String token = System.getenv("MANUAL_TEST_TOKEN");
    File root = PathGuard.resolveExpectedPluginDataRoot(new File(args[1]), PathGuard.PLUGIN_ID);
    Path outbox = Files.createDirectories(root.toPath().resolve("outbox"));
    Path image = Files.copy(Path.of(args[2]), outbox.resolve("image.png"));
    Path page = Files.copy(Path.of(args[3]), outbox.resolve("page.png"));
    Path ink = Files.writeString(outbox.resolve("ink.json"), "{\"version\":1}");
    String origin = "https://machine.example.ts.net:8443";
    for (int expected : new int[] {202, 200}) {
      ManualHttpClient.HttpResult result = ManualHttpClient.uploadPromptMultipart(
        origin + "/v1/device/prompts", origin, token, args[4], root, image.toString(),
        "lasso.png", page.toString(), ink.toString(), 5000,
        uri -> (HttpURLConnection) local.resolve(uri.getRawPath()).toURL().openConnection());
      if (result.status != expected) throw new AssertionError(result.status + " " + result.body);
      System.out.println(result.body);
    }
  }
}
