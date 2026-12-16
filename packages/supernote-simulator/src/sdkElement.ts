/**
 * Page elements as `PluginFileAPI.getElements` of sn-plugin-lib@0.2.5 hands them to a plugin: plain
 * objects from the native bridge, with large stroke data behind accessors that read a native cache.
 * Fields follow `src/model/Element.ts` of the library. A plain object has no `recycle()` method, so
 * a plugin must release elements with `PluginCommAPI.recycleElement(uuid)`.
 */

import * as Arr from "effect/Array";

import type { Rect, StoredElement } from "./types.ts";

interface SdkPoint {
  readonly x: number;
  readonly y: number;
}

interface SdkDataAccessor<T> {
  size(): Promise<number>;
  getRange(startIndex: number, count: number): Promise<ReadonlyArray<T>>;
}

interface SdkStroke {
  readonly penColor: number;
  readonly penType: number;
  readonly points: SdkDataAccessor<SdkPoint>;
  readonly flagDraw: SdkDataAccessor<boolean>;
  readonly eraseLineTrailNums: SdkDataAccessor<number>;
}

interface SdkGeometry {
  readonly penColor: number;
  readonly penType: number;
  readonly penWidth: number;
  readonly type: "GEO_polygon";
  readonly points: ReadonlyArray<SdkPoint>;
  readonly ellipseCenterPoint: null;
  readonly ellipseMajorAxisRadius: number;
  readonly ellipseMinorAxisRadius: number;
  readonly ellipseAngle: number;
}

interface SdkBox {
  readonly X: number;
  readonly Y: number;
  readonly width: number;
  readonly height: number;
  readonly page: number;
  readonly style: number;
  readonly controlTrailNums: ReadonlyArray<number>;
}

interface SdkLink extends SdkBox {
  readonly category: number;
  readonly linkType: number;
  readonly destPath: string;
  readonly destPage: number;
  readonly fullText: string;
  readonly showText: string;
}

interface TypedFields {
  readonly stroke: SdkStroke;
  readonly title: SdkBox;
  readonly picture: { readonly picturePath: string; readonly rect: Rect };
  readonly textBox: {
    readonly textContentFull: string;
    readonly textRect: Rect;
    readonly fontSize: number;
  };
  readonly link: SdkLink;
  readonly geometry: SdkGeometry;
  readonly fiveStar: { readonly points: ReadonlyArray<SdkPoint> };
}

type EmptyFields = { readonly [Field in keyof TypedFields]: null };

/** An element sets the one field of its own type; the others are null. */
type OneTypedField = {
  [Field in keyof TypedFields]: Omit<EmptyFields, Field> & Pick<TypedFields, Field>;
}[keyof TypedFields];

export type SdkElement = OneTypedField & {
  readonly uuid: string;
  readonly type: number;
  readonly pageNum: number;
  readonly layerNum: number;
  readonly numInPage: number;
  readonly thickness: number;
};

const EMPTY_FIELDS: EmptyFields = {
  stroke: null,
  title: null,
  picture: null,
  textBox: null,
  link: null,
  geometry: null,
  fiveStar: null,
};

const DEFAULT_RECT: Rect = { left: 0, top: 0, right: 100, bottom: 100 };

function cornersOf(rect: Rect): ReadonlyArray<SdkPoint> {
  return [
    { x: rect.left, y: rect.top },
    { x: rect.right, y: rect.top },
    { x: rect.right, y: rect.bottom },
    { x: rect.left, y: rect.bottom },
  ];
}

function starPointsIn(rect: Rect): ReadonlyArray<SdkPoint> {
  const radiusX = (rect.right - rect.left) / 2;
  const radiusY = (rect.bottom - rect.top) / 2;

  return Arr.makeBy(5, (index) => {
    const angle = (index * 2 * Math.PI) / 5 - Math.PI / 2;

    return {
      x: rect.left + radiusX + radiusX * Math.cos(angle),
      y: rect.top + radiusY + radiusY * Math.sin(angle),
    };
  });
}

/** `ElementDataAccessor`: `size()` is -1 for empty data, as in sn-plugin-lib@0.2.5. */
function makeAccessor<T>(read: () => ReadonlyArray<T>): SdkDataAccessor<T> {
  return {
    size() {
      const { length } = read();

      return Promise.resolve(length === 0 ? -1 : length);
    },
    getRange(startIndex, count) {
      return Promise.resolve(read().slice(startIndex, startIndex + count));
    },
  };
}

/**
 * The native cache behind the accessors. Every read of a page hands out new uuids, and a recycled
 * uuid has no data left, so code that keeps a uuid or reads after recycling fails here as it may on
 * a tablet.
 */
export class NativeElementCache {
  private readonly elements = new Map<string, StoredElement>();
  private reads = 0;

  recycle(uuid: string): void {
    this.elements.delete(uuid);
  }

  clear(): void {
    this.elements.clear();
  }

  readPage(stored: ReadonlyArray<StoredElement>, page: number): ReadonlyArray<SdkElement> {
    this.reads += 1;
    const read = this.reads;

    return Arr.map(stored, (element) => {
      const uuid = `${element.uuid}@${read}`;
      this.elements.set(uuid, element);

      return {
        uuid,
        type: element.type,
        pageNum: page,
        layerNum: 0,
        numInPage: element.numInPage,
        thickness: element.thickness,
        ...this.typedFieldOf(uuid, element, page),
      };
    });
  }

  private strokeOf(uuid: string, element: StoredElement): SdkStroke {
    const { elements } = this;

    return {
      penColor: element.penColor,
      penType: element.penType,
      points: makeAccessor(() =>
        Arr.map(elements.get(uuid)?.points ?? [], ({ x, y }): SdkPoint => ({ x, y })),
      ),
      flagDraw: makeAccessor(() => elements.get(uuid)?.flagDraw ?? []),
      eraseLineTrailNums: makeAccessor(() => elements.get(uuid)?.eraseLineTrailNums ?? []),
    };
  }

  private typedFieldOf(uuid: string, element: StoredElement, page: number): OneTypedField {
    const rect = element.rect ?? DEFAULT_RECT;
    const text = element.text ?? "";

    const box: SdkBox = {
      X: rect.left,
      Y: rect.top,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      page,
      style: 1,
      controlTrailNums: [],
    };

    switch (element.type) {
      case 0:
        return { ...EMPTY_FIELDS, stroke: this.strokeOf(uuid, element) };
      case 100:
        return { ...EMPTY_FIELDS, title: box };
      case 200:
        return { ...EMPTY_FIELDS, picture: { picturePath: text, rect } };
      case 600:
        return {
          ...EMPTY_FIELDS,
          link: {
            ...box,
            category: 0,
            linkType: 4,
            destPath: text,
            destPage: 0,
            fullText: text,
            showText: text,
          },
        };
      case 700:
        return {
          ...EMPTY_FIELDS,
          geometry: {
            penColor: 0x00,
            penType: 10,
            penWidth: 3,
            type: "GEO_polygon",
            points: cornersOf(rect),
            ellipseCenterPoint: null,
            ellipseMajorAxisRadius: 0,
            ellipseMinorAxisRadius: 0,
            ellipseAngle: 0,
          },
        };
      case 800:
        return { ...EMPTY_FIELDS, fiveStar: { points: starPointsIn(rect) } };
      default:
        // 500 plain text, 501 quoted digest, 502 created digest
        return {
          ...EMPTY_FIELDS,
          textBox: { textContentFull: text, textRect: rect, fontSize: 24 },
        };
    }
  }
}
