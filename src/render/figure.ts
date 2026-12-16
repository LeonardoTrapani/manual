// The SVG of a section's vector figure, the same for every typeface except its labels.

import { Optic } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import type { Figure, Paint } from "../core/document.ts";

type FigureItem = Figure["shapes"][number];

export type FigureLabel = Extract<FigureItem, { readonly type: "text" }>;

type Line = Extract<FigureItem, { readonly type: "line" }>;

export const escapeXml = (text: string): string =>
  Str.replaceAll(
    '"',
    "&quot;",
  )(Str.replaceAll(">", "&gt;")(Str.replaceAll("<", "&lt;")(Str.replaceAll("&", "&amp;")(text))));

/** A length as SVG writes it here: one decimal at most. */
export const px = (value: number) => (Math.round(value * 10) / 10).toString();

const PAINT_HEX: Record<Paint, string> = {
  black: "#000",
  gray: "#888",
  white: "#fff",
  none: "none",
};

export const paint = (value: Paint = "black") => PAINT_HEX[value];

const strokeAttributes = (item: Exclude<FigureItem, FigureLabel>) => {
  const width = item.strokeWidth ?? 3;

  const dashes =
    item.dashed === true ? ` stroke-dasharray="${px(width * 4)} ${px(width * 3)}"` : "";

  return ` stroke="${paint(item.stroke)}" stroke-width="${px(width)}"${dashes}`;
};

const arrowHead = (line: Line, from: readonly [number, number], to: readonly [number, number]) => {
  const [x, y] = to;
  const angle = Math.atan2(y - from[1], x - from[0]);
  const length = Math.max(14, (line.strokeWidth ?? 3) * 5);

  const corner = (turn: number) =>
    `${px(x - length * Math.cos(angle + turn))},${px(y - length * Math.sin(angle + turn))}`;

  return `<polygon points="${px(x)},${px(y)} ${corner(0.45)} ${corner(-0.45)}" fill="${paint(line.stroke)}"/>`;
};

const lineSvg = (line: Line) => {
  const start = [line.x1, line.y1] as const;
  const end = [line.x2, line.y2] as const;
  const atEnd = line.arrow === "end" || line.arrow === "both";
  const atStart = line.arrow === "start" || line.arrow === "both";

  return (
    `<line x1="${px(line.x1)}" y1="${px(line.y1)}" x2="${px(line.x2)}" y2="${px(line.y2)}"${strokeAttributes(line)} stroke-linecap="round"/>` +
    (atEnd ? arrowHead(line, start, end) : "") +
    (atStart ? arrowHead(line, end, start) : "")
  );
};

const itemSvg = (item: FigureItem, label: (item: FigureLabel) => string): string => {
  switch (item.type) {
    case "rect": {
      const corners =
        item.radius === undefined || item.radius === 0 ? "" : ` rx="${px(item.radius)}"`;

      return `<rect x="${px(item.x)}" y="${px(item.y)}" width="${px(item.width)}" height="${px(item.height)}"${corners} fill="${paint(item.fill ?? "none")}"${strokeAttributes(item)}/>`;
    }

    case "ellipse":
      return `<ellipse cx="${px(item.cx)}" cy="${px(item.cy)}" rx="${px(item.rx)}" ry="${px(item.ry)}" fill="${paint(item.fill ?? "none")}"${strokeAttributes(item)}/>`;

    case "line":
      return lineSvg(item);

    case "text":
      return label(item);
  }
};

/** SVG for a validated figure, clipped to its own box. Never contains source markup. */
export const figureSvg = (
  figure: Figure,
  at: { readonly x: number; readonly y: number; readonly clipId: string },
  label: (item: FigureLabel) => string,
): string =>
  `<clipPath id="${at.clipId}"><rect width="${figure.width}" height="${figure.height}"/></clipPath>` +
  `<g transform="translate(${px(at.x)} ${px(at.y)})" clip-path="url(#${at.clipId})">${Arr.join(
    Arr.map(figure.shapes, (item) => itemSvg(item, label)),
    "",
  )}</g>`;

/** The figure on a white ground, which gives it the bounds of its box whatever it contains: see `band`. */
export const onWhite = (figure: Figure): Figure =>
  Optic.id<Figure>()
    .key("shapes")
    .modify((items) => [
      {
        type: "rect",
        x: 0,
        y: 0,
        width: figure.width,
        height: figure.height,
        fill: "white",
        stroke: "none",
      },
      ...items,
    ])(figure);

export const labelsOf = (figure: Figure): ReadonlyArray<FigureLabel> =>
  Arr.filter(figure.shapes, (item) => item.type === "text");
