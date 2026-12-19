/**
 * Draws the plugin's mounted React Native tree as a wireframe PNG, and draws a clearly labelled
 * toolbar schematic PNG for the simulator's native toolbar state. For evidence only.
 *
 * The UI wireframe lays out the real host tree (texts, buttons, cards, inputs and their styles)
 * with a small column/row flow and rasterizes with resvg. It is not React Native's layout engine
 * and not the tablet's pixels: every wireframe image states this in its header.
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

const FONT = "Helvetica, Arial, DejaVu Sans, sans-serif";

const WIREFRAME_DISCLAIMER = "Wireframe of the React tree, not device pixels";

const SCHEMATIC_DISCLAIMER = "Schematic: simulated toolbar, not device pixels";

const decodeStyleObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

function styleOf(node: Node): Style {
  if (Predicate.isString(node)) return NO_STYLE;

  // React Native style props nest arrays of objects; later entries win, as in StyleSheet.flatten.
  const pending: Array<unknown> = [node.props["style"], node.props["contentContainerStyle"]];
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
  const maxChars = Math.max(1, Math.floor(maxWidth / charWidth));
  const lines = wrap(text, maxChars);
  const widest = Arr.reduce(lines, 0, (acc, line) => Math.max(acc, line.length));
  const width = Math.min(maxWidth, Math.ceil(widest * charWidth));
  const color = str(style, "color", "#000000");
  const weight = bold ? "700" : "400";
  const baselineOffset = Math.round((lineHeight + fontSize * 0.72) / 2);

  return {
    width,
    height: lines.length * lineHeight,
    draw: (x, y) =>
      Arr.map(
        lines,
        (line, index) =>
          `<text x="${x}" y="${y + index * lineHeight + baselineOffset}" font-family="${FONT}" font-size="${fontSize}" font-weight="${weight}" fill="${color}">${escapeXml(line)}</text>`,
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

function layoutNode(
  node: Node,
  maxWidth: number,
  inherited: Style,
  inRow = false,
): Option.Option<Laid> {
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

      const boxHeight = Math.max(44, inner.height + 20);

      return Option.some({
        width: maxWidth,
        height: boxHeight,
        draw: (x, y) => [
          `<rect x="${x + 0.5}" y="${y + 0.5}" width="${maxWidth - 1}" height="${boxHeight - 1}" fill="#FFFFFF" stroke="#1A1A1A" stroke-width="1"/>`,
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
        inRow,
      );
  }
}

interface Container {
  readonly children: ReadonlyArray<Node>;
  readonly pressable: boolean;
  readonly disabled: boolean;
}

interface Placed {
  readonly laid: Laid;
  readonly dx: number;
  readonly dy: number;
}

interface LaidRow {
  readonly placed: ReadonlyArray<Placed>;
  readonly width: number;
  readonly height: number;
}

function layoutRow(
  children: ReadonlyArray<Node>,
  style: Style,
  innerMax: number,
  gap: number,
  inherited: Style,
): LaidRow {
  const justify = str(style, "justifyContent", "flex-start");
  const alignCenter = str(style, "alignItems", "stretch") === "center";

  const flexTotal = Arr.reduce(
    children,
    0,
    (sum, child) => sum + Math.max(0, num(styleOf(child), "flex")),
  );

  // Measure fixed children first so flex children take only the remaining width instead of wrapping.
  const measuredFixed = new Map<number, Laid>();
  let fixedWidth = 0;
  let visibleCount = 0;

  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];

    if (child === undefined) continue;

    if (num(styleOf(child), "flex") > 0) {
      visibleCount += 1;
      continue;
    }

    const found = layoutNode(child, innerMax, inherited, true);

    if (Option.isNone(found)) continue;

    measuredFixed.set(index, found.value);
    fixedWidth += found.value.width;
    visibleCount += 1;
  }

  const totalGaps = Math.max(0, visibleCount - 1) * gap;
  const remaining = Math.max(40, innerMax - fixedWidth - totalGaps);
  const items: Array<Laid> = [];

  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];

    if (child === undefined) continue;

    const fixed = measuredFixed.get(index);

    if (fixed !== undefined) {
      items.push(fixed);
      continue;
    }

    const flex = num(styleOf(child), "flex");

    if (flex <= 0) continue;

    const share = Math.max(40, Math.floor((remaining * flex) / Math.max(1, flexTotal)));
    const found = layoutNode(child, share, inherited, false);

    if (Option.isSome(found)) items.push({ ...found.value, width: share });
  }

  const lines: Array<Array<Laid>> = [];
  let currentLine: Array<Laid> = [];
  let lineWidth = 0;

  for (const laid of items) {
    if (currentLine.length > 0 && lineWidth + gap + laid.width > innerMax) {
      lines.push(currentLine);
      currentLine = [laid];
      lineWidth = laid.width;
    } else {
      lineWidth = currentLine.length === 0 ? laid.width : lineWidth + gap + laid.width;
      currentLine.push(laid);
    }
  }

  if (currentLine.length > 0) lines.push(currentLine);

  const placed: Array<Placed> = [];
  let cursorY = 0;
  let contentWidth = 0;

  for (const line of lines) {
    const rowHeight = Arr.reduce(line, 0, (acc, item) => Math.max(acc, item.height));
    const sumWidths = Arr.reduce(line, 0, (acc, item) => acc + item.width);

    const stepGap =
      justify === "space-between" && line.length > 1
        ? Math.max(gap, (innerMax - sumWidths) / (line.length - 1))
        : gap;

    let cursorX = 0;

    for (const item of line) {
      const itemY = alignCenter ? cursorY + Math.max(0, (rowHeight - item.height) / 2) : cursorY;

      placed.push({ laid: item, dx: cursorX, dy: itemY });
      cursorX += item.width + stepGap;
    }

    const lineRight = line.length > 0 ? cursorX - stepGap : 0;

    contentWidth = Math.max(contentWidth, lineRight);
    cursorY += rowHeight + gap;
  }

  return {
    placed,
    width: contentWidth,
    height: lines.length > 0 ? Math.max(0, cursorY - gap) : 0,
  };
}

function layoutContainer(
  node: Container,
  style: Style,
  maxWidth: number,
  inherited: Style,
  inRow: boolean,
): Option.Option<Laid> {
  const explicitWidth = num(style, "width");
  const minWidth = num(style, "minWidth");
  const effectiveMax = explicitWidth > 0 ? Math.min(maxWidth, explicitWidth) : maxWidth;
  const pad = padding(style);
  const innerMax = Math.max(8, effectiveMax - pad.left - pad.right);
  const row = str(style, "flexDirection", "column") === "row";
  const gap = num(style, "gap", row ? 8 : 0);
  const children = node.children;

  let placed: ReadonlyArray<Placed> = [];
  let contentWidth = 0;
  let contentHeight = 0;

  if (row) {
    const laidRow = layoutRow(children, style, innerMax, gap, inherited);

    placed = laidRow.placed;
    contentWidth = laidRow.width;
    contentHeight = laidRow.height;
  } else {
    const column: Array<Placed> = [];
    let cursorY = 0;

    for (const child of children) {
      const childStyle = styleOf(child);
      const found = layoutNode(child, innerMax, inherited, false);

      if (Option.isNone(found)) continue;

      const laid = found.value;
      const top = num(childStyle, "marginTop", num(childStyle, "marginVertical"));
      const bottom = num(childStyle, "marginBottom", num(childStyle, "marginVertical"));

      column.push({ laid, dx: 0, dy: cursorY + top });
      cursorY += top + laid.height + bottom + gap;
      contentWidth = Math.max(contentWidth, laid.width);
    }

    placed = column;
    contentHeight = Math.max(0, cursorY - gap);
  }

  const pressable = node.pressable;
  const grow = num(style, "flex") > 0;
  const stretch = !pressable && !inRow && str(style, "alignSelf", "stretch") === "stretch";
  const naturalWidth = Math.max(minWidth, contentWidth + pad.left + pad.right);

  const width =
    explicitWidth > 0
      ? Math.min(maxWidth, explicitWidth)
      : stretch || grow
        ? maxWidth
        : Math.min(maxWidth, naturalWidth);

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
  const centeredX = str(style, "alignItems", "stretch") === "center";

  const centeredY =
    pressable || (row ? centeredX : str(style, "justifyContent", "flex-start") === "center");

  const offsetX =
    centeredX && !row ? Math.max(0, (width - pad.left - pad.right - contentWidth) / 2) : 0;

  const offsetY = centeredY ? Math.max(0, (height - pad.top - pad.bottom - contentHeight) / 2) : 0;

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
        laid.draw(x + pad.left + offsetX + dx, y + pad.top + offsetY + dy),
      );

      const bottom = num(style, "borderBottomWidth");

      if (bottom > 0) {
        const edge = y + height - bottom / 2;
        const color = str(style, "borderBottomColor", borderColor);
        box.push(
          `<line x1="${x}" y1="${edge}" x2="${x + width}" y2="${edge}" stroke="${color}" stroke-width="${bottom}"/>`,
        );
      }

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

function rasterizeSvg(svg: ReadonlyArray<string>, pixels = SCREEN_WIDTH * 2): Uint8Array {
  const png = new Resvg(Arr.join(svg, "\n"), {
    fitTo: { mode: "width", value: pixels },
    font: { loadSystemFonts: true, defaultFontFamily: "Helvetica" },
  })
    .render()
    .asPng();

  return new Uint8Array(png);
}

/**
 * Renders the mounted, visible plugin UI at an optional logical width (1×), otherwise at 702 (2×).
 * Labels every image as a wireframe of the React tree (not device pixels).
 */
export function renderUiPng(
  host: HeadlessReactHost,
  opts: { readonly title: string; readonly width?: number },
): Uint8Array {
  const width = opts.width ?? SCREEN_WIDTH;

  const roots = Option.match(host.tree(), {
    onNone: (): ReadonlyArray<ReactTestRendererJSON> => [],
    onSome: (tree) => (isJsonList(tree) ? tree : [tree]),
  });

  const header = layoutText(
    opts.title,
    new Map<string, StyleValue>([
      ["fontSize", 13],
      ["fontWeight", "700"],
      ["color", "#1A1A1A"],
    ]),
    width - 32,
  );

  const disclaimer = layoutText(
    WIREFRAME_DISCLAIMER,
    new Map<string, StyleValue>([
      ["fontSize", 11],
      ["color", "#555555"],
    ]),
    width - 32,
  );

  const body = layoutContainer(
    { children: roots, pressable: false, disabled: false },
    NO_STYLE,
    width,
    NO_STYLE,
    false,
  );

  const bodyHeight = Option.match(body, { onNone: () => 0, onSome: (laid) => laid.height });
  const top = header.height + disclaimer.height + 24;

  const bodyLines = Option.match(body, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (laid) => laid.draw(0, top),
  });

  const height = Math.max(Math.round((width * 4) / 3), top + bodyHeight + 16);

  return rasterizeSvg(
    [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
      `<rect width="100%" height="100%" fill="#FFFFFF"/>`,
      `<rect x="0" y="0" width="${width}" height="${top - 4}" fill="#F4F4F4"/>`,
      ...header.draw(16, 8),
      ...disclaimer.draw(16, 10 + header.height),
      `<line x1="0" y1="${top - 4}" x2="${width}" y2="${top - 4}" stroke="#BDBDBD"/>`,
      ...bodyLines,
      "</svg>",
    ],
    opts.width,
  );
}

export interface ToolbarButtonSummary {
  readonly id: number;
  readonly name: string;
}

/**
 * Renders a clearly labelled schematic of the simulator's native toolbar state for the open file,
 * highlighting the button pressed in the scenario. Never draws a stale plugin screen underneath.
 */
export function renderToolbarSchematicPng(opts: {
  readonly deviceName: string;
  readonly fileName: string;
  readonly pageNumber: number;
  readonly totalPages: number;
  readonly buttons: ReadonlyArray<ToolbarButtonSummary>;
  readonly pressedButtonId: number;
}): Uint8Array {
  const width = SCREEN_WIDTH;
  const height = 340;
  const buttonGap = 14;
  const padX = 24;
  const count = Math.max(1, opts.buttons.length);
  const btnWidth = Math.floor((width - padX * 2 - buttonGap * (count - 1)) / count);
  const btnHeight = 86;
  const btnY = 142;

  const buttonSvg = Arr.flatMap(opts.buttons, (button, index) => {
    const bx = padX + index * (btnWidth + buttonGap);
    const pressed = button.id === opts.pressedButtonId;
    const fill = pressed ? "#000000" : "#FFFFFF";
    const fg = pressed ? "#FFFFFF" : "#111111";
    const sub = pressed ? "#E0E0E0" : "#555555";
    const cx = bx + btnWidth / 2;

    return [
      `<rect x="${bx}" y="${btnY}" width="${btnWidth}" height="${btnHeight}" rx="8" fill="${fill}" stroke="#000000" stroke-width="${pressed ? 2.5 : 1.5}"/>`,
      `<text x="${cx}" y="${btnY + 38}" text-anchor="middle" font-family="${FONT}" font-size="18" font-weight="700" fill="${fg}">${escapeXml(button.name)}</text>`,
      `<text x="${cx}" y="${btnY + 62}" text-anchor="middle" font-family="${FONT}" font-size="13" fill="${sub}">Button id ${button.id}${pressed ? " · PRESSED" : ""}</text>`,
    ];
  });

  const fileSummary = `${opts.deviceName} · Open DOC: ${opts.fileName} (page ${opts.pageNumber} of ${opts.totalPages})`;

  return rasterizeSvg([
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#FFFFFF"/>`,
    `<rect x="0" y="0" width="${width}" height="56" fill="#F4F4F4"/>`,
    `<text x="${padX}" y="24" font-family="${FONT}" font-size="15" font-weight="700" fill="#111111">${escapeXml(SCHEMATIC_DISCLAIMER)}</text>`,
    `<text x="${padX}" y="44" font-family="${FONT}" font-size="12" fill="#4A4A4A">${escapeXml(fileSummary)}</text>`,
    `<line x1="0" y1="56" x2="${width}" y2="56" stroke="#BDBDBD"/>`,
    `<text x="${padX}" y="96" font-family="${FONT}" font-size="13" font-weight="700" fill="#4A4A4A">SUPERNOTE DOC TOOLBAR (VISIBLE PLUGIN BUTTONS · TYPE 1)</text>`,
    `<rect x="${padX - 10}" y="${btnY - 16}" width="${width - (padX - 10) * 2}" height="${btnHeight + 32}" rx="10" fill="#FAFAFA" stroke="#BDBDBD" stroke-width="1"/>`,
    ...buttonSvg,
    `<text x="${padX}" y="${btnY + btnHeight + 48}" font-family="${FONT}" font-size="12" fill="#4A4A4A">Source: device.visibleButtons(1) while the PDF viewer is active and the plugin view is closed.</text>`,
    "</svg>",
  ]);
}
