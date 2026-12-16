/**
 * Draws the plugin's mounted React Native tree as a PNG, for evidence only.
 *
 * This is a wireframe of the real host tree (texts, buttons, cards, inputs and their styles),
 * laid out by a small column/row flow and rasterized with resvg. It is not React Native's layout
 * engine and not the tablet's pixels: sizes and line breaks are approximate.
 */

import { Resvg } from "@resvg/resvg-js";
import { Option, pipe, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import type { ReactTestRendererJSON } from "react-test-renderer";

import type { HeadlessReactHost } from "./reactHost.ts";

type Node = ReactTestRendererJSON | string;

type StyleValue = string | number;

/** A flattened React Native style: only its string and number entries matter for the drawing. */
type Style = ReadonlyMap<string, StyleValue>;

const NO_STYLE: Style = new Map();

interface Laid {
  readonly width: number;
  readonly height: number;
  readonly draw: (x: number, y: number) => ReadonlyArray<string>;
}

const SCREEN_WIDTH = 702;

const FONT = "Helvetica, Arial, sans-serif";

const decodeStyleObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

function styleOf(node: Node): Style {
  if (Predicate.isString(node)) return NO_STYLE;

  // React Native style props nest arrays of objects; later entries win, as in StyleSheet.flatten.
  const pending: Array<unknown> = [node.props["style"]];
  const flat = new Map<string, StyleValue>();

  while (pending.length > 0) {
    const item = pending.shift();

    if (Arr.isArray(item)) {
      pending.unshift(...item);
    } else {
      for (const [key, value] of Option.match(decodeStyleObject(item), {
        onNone: () => [],
        onSome: Rec.toEntries,
      })) {
        if (Predicate.isString(value) || Predicate.isNumber(value)) flat.set(key, value);
      }
    }
  }

  return flat;
}

function styleWith(...styles: ReadonlyArray<Style>): Style {
  return new Map(Arr.flatMap(styles, (style) => [...style]));
}

function num(style: Style, key: string, fallback = 0): number {
  const value = style.get(key);

  return Predicate.isNumber(value) ? value : fallback;
}

function str(style: Style, key: string, fallback: string): string {
  const value = style.get(key);

  return Predicate.isString(value) ? value : fallback;
}

function escapeXml(text: string): string {
  return pipe(
    text,
    Str.replaceAll("&", "&amp;"),
    Str.replaceAll("<", "&lt;"),
    Str.replaceAll(">", "&gt;"),
    Str.replaceAll('"', "&quot;"),
  );
}

function textOf(node: Node): string {
  if (Predicate.isString(node)) return node;

  return Arr.join(Arr.map(node.children ?? [], textOf), "");
}

function wrap(text: string, maxChars: number): ReadonlyArray<string> {
  const lines: Array<string> = [];

  for (const paragraph of Str.split("\n")(text)) {
    let line = "";

    for (const word of Str.split(" ")(paragraph)) {
      const next = line.length === 0 ? word : `${line} ${word}`;

      if (next.length > maxChars && line.length > 0) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }

    lines.push(line);
  }

  return lines;
}

function layoutText(raw: string, style: Style, maxWidth: number): Laid {
  const fontSize = num(style, "fontSize", 15);
  const lineHeight = num(style, "lineHeight", Math.round(fontSize * 1.35));
  const bold = ["700", "600", "bold"].includes(str(style, "fontWeight", "400"));
  const upper = str(style, "textTransform", "none") === "uppercase";
  const text = upper ? Str.toUpperCase(raw) : raw;
  const charWidth = fontSize * (bold ? 0.58 : 0.53);
  const maxChars = Math.max(4, Math.floor(maxWidth / charWidth));
  const lines = wrap(text, maxChars);
  const widest = Arr.reduce(lines, 0, (acc, line) => Math.max(acc, line.length));
  const width = Math.min(maxWidth, Math.ceil(widest * charWidth));
  const color = str(style, "color", "#000000");
  const weight = bold ? "700" : "400";

  return {
    width,
    height: lines.length * lineHeight,
    draw: (x, y) =>
      Arr.map(
        lines,
        (line, index) =>
          `<text x="${x}" y="${y + index * lineHeight + fontSize}" font-family="${FONT}" font-size="${fontSize}" font-weight="${weight}" fill="${color}">${escapeXml(line)}</text>`,
      ),
  };
}

function padding(style: Style) {
  const all = num(style, "padding");
  const horizontal = num(style, "paddingHorizontal", all);
  const vertical = num(style, "paddingVertical", all);

  return {
    top: num(style, "paddingTop", vertical) + num(style, "borderWidth"),
    bottom: num(style, "paddingBottom", vertical) + num(style, "borderWidth"),
    left: num(style, "paddingLeft", horizontal) + num(style, "borderWidth"),
    right: num(style, "paddingRight", horizontal) + num(style, "borderWidth"),
  };
}

function layoutNode(node: Node, maxWidth: number, inherited: Style): Option.Option<Laid> {
  if (Predicate.isString(node)) return Option.some(layoutText(node, inherited, maxWidth));

  const style = styleOf(node);

  switch (node.type) {
    case "RNStatusBar":
      return Option.none();
    case "RNText":
      return Option.some(layoutText(textOf(node), styleWith(inherited, style), maxWidth));
    case "RNTextInput": {
      const value = Predicate.isString(node.props["value"]) ? node.props["value"] : "";

      const placeholder = Predicate.isString(node.props["placeholder"])
        ? node.props["placeholder"]
        : "";

      const inner = layoutText(
        value.length > 0 ? value : placeholder,
        new Map<string, StyleValue>([
          ["fontSize", 15],
          ["color", value.length > 0 ? "#000000" : "#8A8A8A"],
        ]),
        maxWidth - 20,
      );

      return Option.some({
        width: maxWidth,
        height: Math.max(44, inner.height + 20),
        draw: (x, y) => [
          `<rect x="${x + 0.5}" y="${y + 0.5}" width="${maxWidth - 1}" height="${Math.max(44, inner.height + 20) - 1}" fill="#FFFFFF" stroke="#1A1A1A" stroke-width="1"/>`,
          ...inner.draw(x + 10, y + 10),
        ],
      });
    }

    case "RNImage":
      return Option.some({
        width: Math.min(maxWidth, 160),
        height: 90,
        draw: (x, y) => [
          `<rect x="${x}" y="${y}" width="${Math.min(maxWidth, 160)}" height="90" fill="#E6E6E6" stroke="#1A1A1A"/>`,
          `<text x="${x + 8}" y="${y + 50}" font-family="${FONT}" font-size="12" fill="#4A4A4A">image</text>`,
        ],
      });
    default:
      return layoutContainer(
        {
          children: node.children ?? [],
          pressable: node.type === "RNPressable",
          disabled: node.props["disabled"] === true,
        },
        style,
        maxWidth,
        inherited,
      );
  }
}

interface Container {
  readonly children: ReadonlyArray<Node>;
  readonly pressable: boolean;
  readonly disabled: boolean;
}

function layoutContainer(
  node: Container,
  style: Style,
  maxWidth: number,
  inherited: Style,
): Option.Option<Laid> {
  const pad = padding(style);
  const innerMax = Math.max(20, maxWidth - pad.left - pad.right);
  const row = str(style, "flexDirection", "column") === "row";
  const gap = num(style, "gap", row ? 8 : 0);
  const children = node.children;
  const placed: Array<{ readonly laid: Laid; readonly dx: number; readonly dy: number }> = [];
  let contentWidth = 0;
  let contentHeight = 0;

  if (row) {
    let cursorX = 0;
    let cursorY = 0;
    let lineHeight = 0;

    for (const child of children) {
      const grow = num(styleOf(child), "flex") > 0;
      const room = grow ? innerMax - cursorX : innerMax;
      const found = layoutNode(child, Math.max(40, room), inherited);

      if (Option.isNone(found)) continue;

      const laid = found.value;

      if (cursorX > 0 && cursorX + laid.width > innerMax) {
        cursorX = 0;
        cursorY += lineHeight + gap;
        lineHeight = 0;
      }

      placed.push({ laid, dx: cursorX, dy: cursorY });
      cursorX += laid.width + gap;
      lineHeight = Math.max(lineHeight, laid.height);
      contentWidth = Math.max(contentWidth, cursorX - gap);
    }

    contentHeight = cursorY + lineHeight;
  } else {
    let cursorY = 0;

    for (const child of children) {
      const childStyle = styleOf(child);
      const found = layoutNode(child, innerMax, inherited);

      if (Option.isNone(found)) continue;

      const laid = found.value;

      const top = num(childStyle, "marginTop", num(childStyle, "marginVertical"));
      const bottom = num(childStyle, "marginBottom", num(childStyle, "marginVertical"));

      placed.push({ laid, dx: 0, dy: cursorY + top });
      cursorY += top + laid.height + bottom + gap;
      contentWidth = Math.max(contentWidth, laid.width);
    }

    contentHeight = Math.max(0, cursorY - gap);
  }

  const pressable = node.pressable;
  const stretch = !pressable && str(style, "alignSelf", "stretch") === "stretch";
  const width = stretch ? maxWidth : Math.min(maxWidth, contentWidth + pad.left + pad.right);

  const height = Math.max(
    num(style, "minHeight"),
    num(style, "height"),
    contentHeight + pad.top + pad.bottom,
  );

  const background = str(style, "backgroundColor", "none");
  const border = num(style, "borderWidth");
  const borderColor = str(style, "borderColor", "#1A1A1A");
  const radius = num(style, "borderRadius");
  const disabled = node.disabled;
  const centered = str(style, "alignItems", "stretch") === "center";
  const offsetX = centered ? Math.max(0, (width - pad.left - pad.right - contentWidth) / 2) : 0;
  const offsetY = Math.max(0, (height - pad.top - pad.bottom - contentHeight) / 2);

  if (placed.length === 0 && background === "none" && border === 0 && height === 0) {
    return Option.none();
  }

  return Option.some({
    width,
    height,
    draw: (x, y) => {
      const box =
        background !== "none" || border > 0
          ? [
              `<rect x="${x + border / 2}" y="${y + border / 2}" width="${Math.max(0, width - border)}" height="${Math.max(0, height - border)}" rx="${radius}" fill="${background === "none" ? "none" : background}" stroke="${border > 0 ? borderColor : "none"}" stroke-width="${border}"/>`,
            ]
          : [];

      const inner = Arr.flatMap(placed, ({ laid, dx, dy }) =>
        laid.draw(x + pad.left + offsetX + dx, y + pad.top + (pressable ? offsetY : 0) + dy),
      );

      const body = [...box, ...inner];

      return disabled ? [`<g opacity="0.45">`, ...body, "</g>"] : body;
    },
  });
}

function isJsonList(
  tree: ReactTestRendererJSON | ReadonlyArray<ReactTestRendererJSON>,
): tree is ReadonlyArray<ReactTestRendererJSON> {
  return Arr.isArray(tree);
}

/**
 * Renders the mounted UI as a PNG `SCREEN_WIDTH * 2` pixels wide. When the plugin view is closed,
 * the drawing says so, because the tablet then shows the document instead.
 */
export function renderUiPng(
  host: HeadlessReactHost,
  opts: { readonly title: string; readonly visible: boolean },
): Uint8Array {
  const roots = Option.match(host.tree(), {
    onNone: (): ReadonlyArray<ReactTestRendererJSON> => [],
    onSome: (tree) => (isJsonList(tree) ? tree : [tree]),
  });

  const header = layoutText(
    opts.title,
    new Map<string, StyleValue>([
      ["fontSize", 13],
      ["color", "#4A4A4A"],
    ]),
    SCREEN_WIDTH - 32,
  );

  const body = layoutContainer(
    { children: roots, pressable: false, disabled: false },
    NO_STYLE,
    SCREEN_WIDTH,
    NO_STYLE,
  );

  const bodyHeight = Option.match(body, { onNone: () => 0, onSome: (laid) => laid.height });
  const top = header.height + 24;

  const bodyLines = Option.match(body, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (laid) => laid.draw(0, top),
  });

  const height = Math.max(936, top + bodyHeight + 16);

  const closed = opts.visible
    ? []
    : [
        `<rect x="0" y="${top}" width="${SCREEN_WIDTH}" height="${height - top}" fill="#FFFFFF" fill-opacity="0.8"/>`,
        `<text x="16" y="${top + 40}" font-family="${FONT}" font-size="18" font-weight="700" fill="#000000">Plugin view closed: the tablet shows the open file</text>`,
      ];

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SCREEN_WIDTH}" height="${height}" viewBox="0 0 ${SCREEN_WIDTH} ${height}">`,
    `<rect width="100%" height="100%" fill="#FFFFFF"/>`,
    ...header.draw(16, 10),
    `<line x1="0" y1="${top - 6}" x2="${SCREEN_WIDTH}" y2="${top - 6}" stroke="#BDBDBD"/>`,
    ...bodyLines,
    ...closed,
    "</svg>",
  ];

  const png = new Resvg(Arr.join(svg, "\n"), {
    fitTo: { mode: "width", value: SCREEN_WIDTH * 2 },
    font: { loadSystemFonts: true, defaultFontFamily: "Helvetica" },
  })
    .render()
    .asPng();

  return new Uint8Array(png);
}
