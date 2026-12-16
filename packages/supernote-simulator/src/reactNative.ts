/**
 * Minimal React Native runtime replacement for the exact surface used by Manual's plugin:
 * AppRegistry, NativeModules, StyleSheet, Image (+ resolveAssetSource), Pressable,
 * View, Text, TextInput, ScrollView, SafeAreaView, StatusBar.
 */

import * as React from "react";
import { Predicate } from "effect";

import type { SimulatedManualNativeStorage } from "./nativeStorage.ts";

export interface ComponentProviderRegistry {
  readonly components: Map<string, () => React.ComponentType>;
}

interface ResolvedAsset {
  readonly uri: string;
}

interface HostProps {
  readonly children?: React.ReactNode;
  readonly onPress?: () => void;
  readonly onChangeText?: (text: string) => void;
  readonly value?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly source?: { readonly uri?: string } | number;
  readonly numberOfLines?: number;
  readonly resizeMode?: string;
  readonly barStyle?: string;
  readonly backgroundColor?: string;
}

function makeHostComponent(tag: string) {
  const Component = (props: HostProps): React.JSX.Element => {
    const { children, ...rest } = props;

    return React.createElement(tag, rest, children);
  };

  Component.displayName = tag;

  return Component;
}

const RNView = makeHostComponent("RNView");

const RNText = makeHostComponent("RNText");

const RNPressable = makeHostComponent("RNPressable");

const RNTextInput = makeHostComponent("RNTextInput");

const RNScrollView = makeHostComponent("RNScrollView");

const RNSafeAreaView = makeHostComponent("RNSafeAreaView");

const RNStatusBar = makeHostComponent("RNStatusBar");

const RNImageBase = makeHostComponent("RNImage");

function resolveAssetSource(source?: { readonly uri?: string } | string | number): ResolvedAsset {
  if (Predicate.isString(source)) {
    return { uri: source };
  }

  if (Predicate.isObject(source) && Predicate.isString(source.uri)) {
    return { uri: source.uri };
  }

  return { uri: "" };
}

const RNImage = Object.assign(RNImageBase, { resolveAssetSource });

export function createReactNativeModule(
  nativeStorage: SimulatedManualNativeStorage,
  registry: ComponentProviderRegistry,
) {
  return {
    AppRegistry: {
      registerComponent(appKey: string, componentProvider: () => React.ComponentType): void {
        registry.components.set(appKey, componentProvider);
      },
    },
    NativeModules: {
      ManualNativeStorage: nativeStorage,
    },
    StyleSheet: {
      create<T>(styles: T): T {
        return styles;
      },
    },
    View: RNView,
    Text: RNText,
    Pressable: RNPressable,
    TextInput: RNTextInput,
    ScrollView: RNScrollView,
    SafeAreaView: RNSafeAreaView,
    StatusBar: RNStatusBar,
    Image: RNImage,
  };
}
