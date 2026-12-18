package com.facebook.react.bridge;

// The Android base loads JNI on class initialization. The test supplies the already-imported
// values, so it only needs the real ReadableNativeMap subclass, including its numeric accessors.
public abstract class NativeMap {}
