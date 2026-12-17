import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { merge3, normalizeFigure, normalizeSource, parseBody } from "../src/core/document.ts";
import { canonicalJson, normalizePairingCode, sha256 } from "../src/core/ids.ts";
import { digests, json, outcome } from "./fixtures/goldenCorpus.ts";

// Revision ids, idempotency keys and stored sources hash these outputs, and agents read these refusals: a change to
// any digest below changes what is stored or sent. Update a digest only for an intended change of format.
describe("golden outputs of the document model and canonical JSON", () => {
  it("canonical JSON sorts keys, drops undefined members and writes what JSON cannot as null", () => {
    assert.equal(
      canonicalJson({
        b: 1,
        a: [undefined, Number.NaN, -0, 1e21, "x"],
        c: undefined,
        "": { z: null, y: true },
      }),
      '{"":{"y":true,"z":null},"a":[null,null,0,1e+21,"x"],"b":1}',
    );
    assert.equal(canonicalJson(undefined), "null");
    assert.equal(canonicalJson(" \u0000"), '" \\u0000"');
    assert.equal(
      canonicalJson({ é: 1, Z: 2, a: 3, 10: 4, 2: 5 }),
      '{"10":4,"2":5,"Z":2,"a":3,"é":1}',
    );
    assert.equal(
      sha256(canonicalJson({ b: [1, { d: 2, c: 3 }], a: "x" })),
      sha256('{"a":"x","b":[1,{"c":3,"d":2}]}'),
    );
  });

  it("normalizes pairing codes the same way", () => {
    assert.equal(normalizePairingCode(" ab-cd o0il "), "ABCD0011");
    assert.equal(normalizePairingCode("ha6s jsay"), "HA6SJSAY");
  });

  it("parses, normalizes and merges one example as before", () => {
    assert.equal(
      canonicalJson(
        parseBody("# A **b**\r\n- x\n2) y\n```\n  code\n![a](annotation:n_1)  \ntext `c`"),
      ),
      '[{"level":1,"text":"A b","type":"heading"},{"items":["x"],"ordered":false,"type":"list"},' +
        '{"items":["y"],"ordered":true,"type":"list"},{"text":"  code\\n![a](annotation:n_1)  \\ntext `c`","type":"code"}]',
    );
    assert.equal(
      outcome(() =>
        normalizeFigure(
          json(
            '{"width":200,"height":100,"shapes":[' +
              '{"type":"rect","x":1.26,"y":2,"width":10.04,"height":5,"dashed":false},' +
              '{"type":"text","x":3,"y":4,"text":"Hi","anchor":"end"}]}',
          ),
          "figure",
        ),
      ),
      '{"ok":{"height":100,"shapes":[{"dashed":false,"height":5,"type":"rect","width":10,"x":1.3,"y":2},' +
        '{"anchor":"end","text":"Hi","type":"text","x":3,"y":4}],"width":200}}',
    );
    assert.equal(
      outcome(() => normalizeSource("  T ", [{ id: "a", title: "A", body: "x", figure: null }])),
      '{"ok":{"sections":[{"body":"x","id":"a","title":"A"}],"title":"T"}}',
    );
    assert.equal(
      outcome(() => normalizeSource("T", [{ id: "a", title: "A", body: "", color: 1 }])),
      '{"code":"invalid_source","message":"sections[0] has unknown key \\"color\\"","status":422}',
    );

    const section = (id: string, body: string) => ({ id, title: id, body });

    assert.equal(
      outcome(() =>
        merge3(
          { title: "T", sections: [section("a", "1"), section("b", "1")] },
          { title: "T", sections: [section("b", "1"), section("a", "2")], typeface: "serif" },
          { title: "U", sections: [section("a", "1"), section("b", "3"), section("c", "1")] },
        ),
      ),
      '{"ok":{"ok":true,"source":{"sections":[{"body":"3","id":"b","title":"b"},{"body":"2","id":"a","title":"a"},' +
        '{"body":"1","id":"c","title":"c"}],"title":"U","typeface":"serif"}}}',
    );
  });

  it("gives the same outputs for the whole corpus", () => {
    assert.deepEqual(digests(), {
      parseBody: "dc4de06fba33d4e2f08ff7f8e64e55c8414fa52fed18826072f6733691063239",
      canonicalJson: "edebbd6149d5b5264f288432290d5338136c7193abeded5c9037414f64f794a1",
      normalizeFigure: "483b1bf656a3c0d622f0bee7d9ed5c94bce40e36a80624baa8b406c5e8527016",
      normalizeSource: "f6ee592916c7967f2b6683e5f39c8d24328e6121cff85bf6acd8ced532aff1d1",
      merge3: "03698bbda909070e968876485574b74acbecb98f65d1edb3dfed381d1812ae0e",
    });
  });
});
