package com.facebook.infer.annotation;

public final class Assertions {
  public static <T> T assertNotNull(T value) {
    return java.util.Objects.requireNonNull(value);
  }
}
