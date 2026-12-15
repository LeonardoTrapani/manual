package io.manual.plugin;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;

import java.util.Collections;
import java.util.List;

/**
 * ReactPackage entrypoint registered in PluginConfig.json ("reactPackages")
 * and instantiated by Supernote's DexClassLoader from /app.npk.
 */
public class ManualStoragePackage implements ReactPackage {
    public ManualStoragePackage() {
    }

    @Override
    public List<NativeModule> createNativeModules(ReactApplicationContext reactContext) {
        return Collections.<NativeModule>singletonList(new ManualStorageModule(reactContext));
    }

    @Override
    public List<ViewManager> createViewManagers(ReactApplicationContext reactContext) {
        return Collections.emptyList();
    }

    @Override
    public NativeModule getModule(String name, ReactApplicationContext reactContext) {
        if (ManualStorageModule.NAME.equals(name)) {
            return new ManualStorageModule(reactContext);
        }
        return null;
    }
}
