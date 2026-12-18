import com.facebook.react.bridge.ReadableNativeMap;
import java.lang.reflect.Field;
import java.util.HashMap;
import kotlin.LazyKt;

public class NativeColor extends ReadableNativeMap {
  public static void main(String[] args) throws Exception {
    NativeColor stroke = new NativeColor();
    Field local = ReadableNativeMap.class.getDeclaredField("localMap$delegate");
    local.setAccessible(true);
    HashMap<String, Object> values = new HashMap<>();
    local.set(stroke, LazyKt.lazyOf(values));
    for (String arg : args) {
      values.put("color", Double.valueOf(arg));
      System.out.println(stroke.getInt("color"));
    }
  }
}
