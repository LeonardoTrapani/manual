/**
 * Headless React 19 renderer host built on react-test-renderer.
 * Mounts the real plugin/App.tsx, inspects rendered text/buttons/inputs/images,
 * triggers real Pressable onPress and TextInput onChangeText handlers, and notifies
 * reactive commit listeners so tests never rely on polling loops.
 */

import * as React from "react";
import TestRenderer, {
  type ReactTestInstance,
  type ReactTestRenderer,
  type ReactTestRendererJSON,
} from "react-test-renderer";
import { Effect, Option, Order, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export class UiError extends Schema.TaggedError<UiError, { readonly brand: unique symbol }>()(
  "UiError",
  {
    message: Schema.String,
  },
) {}

interface ActGlobal {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
}

// SAFETY: React 19 checks globalThis.IS_REACT_ACT_ENVIRONMENT to allow async act() in headless test hosts.
(globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;

function collectText(node: ReactTestInstance | string): string {
  if (Predicate.isString(node)) return node;

  const parts = Arr.map(node.children, collectText);
  const joined = String(node.type) === "RNText" ? Arr.join(parts, "") : Arr.join(parts, " ");

  return Str.trim(Str.replace(/\s+/gu, " ")(joined));
}

function findNodesByHostTag(
  root: ReactTestInstance,
  tag: string,
): ReadonlyArray<ReactTestInstance> {
  return root.findAll((node) => String(node.type) === tag);
}

export interface PressableInfo {
  readonly label: string;
  readonly disabled: boolean;
  readonly instance: ReactTestInstance;
}

export interface TextInputInfo {
  readonly placeholder: string;
  readonly value: string;
  readonly instance: ReactTestInstance;
}

function readStringProp(instance: ReactTestInstance, key: string): string {
  const val = instance.props[key];

  return Predicate.isString(val) ? val : "";
}

function readBooleanProp(instance: ReactTestInstance, key: string): boolean {
  const val = instance.props[key];

  return Predicate.isBoolean(val) ? val : false;
}

function runAct(fn: () => void | Promise<void>): Effect.Effect<void, UiError> {
  return Effect.tryPromise({
    try: () => Promise.resolve(React.act(fn)).then(() => undefined),
    catch: (cause) =>
      UiError.make({
        message: Predicate.isError(cause) ? cause.message : String(cause),
      }),
  });
}

export class HeadlessReactHost {
  private renderer: Option.Option<ReactTestRenderer> = Option.none();
  private readonly commitListeners = new Set<() => void>();

  onCommit(listener: () => void): () => void {
    this.commitListeners.add(listener);

    return () => {
      this.commitListeners.delete(listener);
    };
  }

  private notifyCommit(): void {
    for (const listener of this.commitListeners) {
      listener();
    }
  }

  mount(Component: React.ComponentType): Effect.Effect<void, UiError> {
    const notify = () => {
      this.notifyCommit();
    };

    const setRenderer = (next: Option.Option<ReactTestRenderer>) => {
      this.renderer = next;
    };

    const flush = () => this.flush();

    // State updates inside the plugin do not re-render its parent. Observe commits of the
    // entire subtree so waitForText wakes even when the network is offline or held at a gate.
    const tree = React.createElement(
      React.Profiler,
      { id: "Manual", onRender: notify },
      React.createElement(Component),
    );

    return Effect.gen(function* () {
      yield* runAct(() => {
        const created = TestRenderer.create(tree);
        setRenderer(Option.some(created));
      });
      yield* flush();
    }).pipe(Effect.withSpan("ReactHost.mount"));
  }

  unmount(): Effect.Effect<void, UiError> {
    const currentOpt = this.renderer;

    const clearRenderer = () => {
      this.renderer = Option.none();
    };

    return Effect.gen(function* () {
      if (Option.isNone(currentOpt)) return;

      clearRenderer();
      yield* runAct(() => {
        currentOpt.value.unmount();
      });
    }).pipe(Effect.withSpan("ReactHost.unmount"));
  }

  isMounted(): boolean {
    return Option.isSome(this.renderer);
  }

  flush(): Effect.Effect<void, UiError> {
    const notify = () => {
      this.notifyCommit();
    };

    return Effect.gen(function* () {
      yield* runAct(() =>
        Promise.resolve()
          .then(() => undefined)
          .then(() => undefined),
      );
      notify();
    }).pipe(Effect.withSpan("ReactHost.flush"));
  }

  private requireRoot(): Option.Option<ReactTestInstance> {
    return Option.map(this.renderer, (r) => r.root);
  }

  /** The rendered host tree, for drawing it (`uiCapture.ts`). */
  tree(): Option.Option<ReactTestRendererJSON | ReadonlyArray<ReactTestRendererJSON>> {
    return Option.flatMap(this.renderer, (r) => Option.fromNullishOr(r.toJSON()));
  }

  textContent(): string {
    const rootOpt = this.requireRoot();

    return Option.isSome(rootOpt) ? collectText(rootOpt.value) : "";
  }

  findPressables(): ReadonlyArray<PressableInfo> {
    const rootOpt = this.requireRoot();

    if (Option.isNone(rootOpt)) return [];

    const nodes = findNodesByHostTag(rootOpt.value, "RNPressable");

    return Arr.map(nodes, (instance): PressableInfo => ({
      label: collectText(instance),
      disabled: readBooleanProp(instance, "disabled"),
      instance,
    }));
  }

  findTextInputs(): ReadonlyArray<TextInputInfo> {
    const rootOpt = this.requireRoot();

    if (Option.isNone(rootOpt)) return [];

    const nodes = findNodesByHostTag(rootOpt.value, "RNTextInput");

    return Arr.map(nodes, (instance): TextInputInfo => ({
      placeholder: readStringProp(instance, "placeholder"),
      value: readStringProp(instance, "value"),
      instance,
    }));
  }

  imageUris(): ReadonlyArray<string> {
    const rootOpt = this.requireRoot();

    if (Option.isNone(rootOpt)) return [];

    const nodes = findNodesByHostTag(rootOpt.value, "RNImage");

    return Arr.filterMap(nodes, (node) => {
      const source: unknown = node.props.source;

      if (Predicate.isObject(source) && "uri" in source && Predicate.isString(source.uri)) {
        return Result.succeed(source.uri);
      }

      return Result.failVoid;
    });
  }

  findPressable(query: string | RegExp): Option.Option<PressableInfo> {
    const list = this.findPressables();

    if (Predicate.isString(query)) {
      const lower = Str.toLowerCase(query);
      const exact = Arr.findFirst(list, (p) => Str.toLowerCase(p.label) === lower);

      if (Option.isSome(exact)) return exact;

      const prefix = Arr.findFirst(list, (p) => Str.startsWith(lower)(Str.toLowerCase(p.label)));

      if (Option.isSome(prefix)) return prefix;

      return Arr.findFirst(list, (p) => Str.includes(lower)(Str.toLowerCase(p.label)));
    }

    return Arr.findFirst(list, (p) => query.test(p.label));
  }

  pressWithin(containerText: string, buttonQuery: string | RegExp): Effect.Effect<void, UiError> {
    const rootOpt = this.requireRoot();
    const flush = () => this.flush();

    return Effect.gen(function* () {
      if (Option.isNone(rootOpt)) {
        return yield* UiError.make({ message: "React tree is not mounted" });
      }

      const lowerContainer = Str.toLowerCase(containerText);
      const views = findNodesByHostTag(rootOpt.value, "RNView");

      const matchingViews = Arr.filter(views, (v) =>
        Str.includes(lowerContainer)(Str.toLowerCase(collectText(v))),
      );

      const byShortestText = Order.mapInput(
        Order.Number,
        (node: ReactTestInstance) => collectText(node).length,
      );

      // Deepest (smallest text) container that holds both the label and the target Pressable.
      const sorted = Arr.sort(matchingViews, byShortestText);

      const matched = Arr.findFirst(sorted, (view) => {
        const pressables = findNodesByHostTag(view, "RNPressable");

        return Arr.some(pressables, (node) => {
          const label = collectText(node);

          return Predicate.isString(buttonQuery)
            ? Str.toLowerCase(label) === Str.toLowerCase(buttonQuery)
            : buttonQuery.test(label);
        });
      });

      if (Option.isNone(matched)) {
        return yield* UiError.make({
          message: `No Pressable matching ${String(buttonQuery)} inside container "${containerText}"`,
        });
      }

      const targetNode = Arr.findFirst(findNodesByHostTag(matched.value, "RNPressable"), (node) => {
        const label = collectText(node);

        return Predicate.isString(buttonQuery)
          ? Str.toLowerCase(label) === Str.toLowerCase(buttonQuery)
          : buttonQuery.test(label);
      });

      if (Option.isNone(targetNode)) {
        return yield* UiError.make({
          message: `No Pressable matching ${String(buttonQuery)} inside container "${containerText}"`,
        });
      }

      if (readBooleanProp(targetNode.value, "disabled")) {
        return yield* UiError.make({
          message: `Pressable "${collectText(targetNode.value)}" inside "${containerText}" is disabled`,
        });
      }

      const onPress: unknown = targetNode.value.props.onPress;

      if (!Predicate.isFunction(onPress)) {
        return yield* UiError.make({
          message: `Pressable inside "${containerText}" has no onPress handler`,
        });
      }

      yield* runAct(() => Promise.resolve(onPress()).then(() => undefined));
      yield* flush();
    }).pipe(Effect.withSpan("ReactHost.pressWithin"));
  }

  press(query: string | RegExp): Effect.Effect<void, UiError> {
    const found = this.findPressable(query);
    const pressables = this.findPressables();
    const flush = () => this.flush();

    return Effect.gen(function* () {
      if (Option.isNone(found)) {
        const labels = Arr.join(
          Arr.map(pressables, (p) => `"${p.label}"`),
          ", ",
        );

        return yield* UiError.make({
          message: `No Pressable matching ${String(query)}. Visible: [${labels}]`,
        });
      }

      if (found.value.disabled) {
        return yield* UiError.make({
          message: `Pressable "${found.value.label}" is disabled`,
        });
      }

      const onPress: unknown = found.value.instance.props.onPress;

      if (!Predicate.isFunction(onPress)) {
        return yield* UiError.make({
          message: `Pressable "${found.value.label}" has no onPress handler`,
        });
      }

      yield* runAct(() => Promise.resolve(onPress()).then(() => undefined));
      yield* flush();
    }).pipe(Effect.withSpan("ReactHost.press"));
  }

  typeText(placeholderOrLabel: string, value: string): Effect.Effect<void, UiError> {
    const inputs = this.findTextInputs();
    const lower = Str.toLowerCase(placeholderOrLabel);

    const byPlaceholder = Arr.findFirst(
      inputs,
      (inp) =>
        Str.toLowerCase(inp.placeholder) === lower ||
        Str.includes(lower)(Str.toLowerCase(inp.placeholder)),
    );

    const match = Option.isSome(byPlaceholder)
      ? byPlaceholder
      : this.findInputByPrecedingLabel(lower);

    const flush = () => this.flush();

    return Effect.gen(function* () {
      if (Option.isNone(match)) {
        const available = Arr.join(
          Arr.map(inputs, (i) => `"${i.placeholder}"`),
          ", ",
        );

        return yield* UiError.make({
          message: `No TextInput matching "${placeholderOrLabel}". Available: [${available}]`,
        });
      }

      const onChangeText: unknown = match.value.instance.props.onChangeText;

      if (!Predicate.isFunction(onChangeText)) {
        return yield* UiError.make({
          message: `TextInput "${placeholderOrLabel}" has no onChangeText handler`,
        });
      }

      yield* runAct(() => {
        onChangeText(value);
      });
      yield* flush();
    }).pipe(Effect.withSpan("ReactHost.typeText"));
  }

  private findInputByPrecedingLabel(lowerLabel: string): Option.Option<TextInputInfo> {
    const rootOpt = this.requireRoot();

    if (Option.isNone(rootOpt)) return Option.none();

    const views = findNodesByHostTag(rootOpt.value, "RNView");

    for (const view of views) {
      const children = view.children;

      for (let i = 0; i < children.length - 1; i += 1) {
        const cur = children[i];
        const next = children[i + 1];

        if (
          cur !== undefined &&
          next !== undefined &&
          !Predicate.isString(cur) &&
          !Predicate.isString(next) &&
          String(cur.type) === "RNText" &&
          String(next.type) === "RNTextInput" &&
          Str.includes(lowerLabel)(Str.toLowerCase(collectText(cur)))
        ) {
          return Option.some({
            placeholder: readStringProp(next, "placeholder"),
            value: readStringProp(next, "value"),
            instance: next,
          });
        }
      }
    }

    return Option.none();
  }
}
