import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import {
  ERASED_PAGE,
  MARKED_PAGES,
  reviewPageCaption,
  reviewPageInkState,
} from "../scripts/pdfReview.ts";

describe("pdfReview capture captions", () => {
  it("never captions untouched or erased pages as having the user's ink", () => {
    for (const page of Arr.range(0, 11)) {
      const state = reviewPageInkState(page);
      const caption = reviewPageCaption(page, state);
      const displayPage = page + 1;

      if (Arr.contains(MARKED_PAGES, page)) {
        assert.equal(state, "marked");
        assert.equal(caption, `Page ${displayPage} with the user's ink`);
      } else if (page === ERASED_PAGE) {
        assert.equal(state, "erased");
        assert.equal(Str.includes("with the user's ink")(caption), false);
        assert.equal(caption, `Page ${displayPage} after erasing all marks (no ink)`);
      } else {
        assert.equal(state, "untouched");
        assert.equal(Str.includes("with the user's ink")(caption), false);
        assert.equal(caption, `Page ${displayPage} untouched without ink`);
      }
    }
  });
});
