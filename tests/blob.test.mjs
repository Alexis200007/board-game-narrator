import { test } from "node:test";
import assert from "node:assert/strict";
import { rayon } from "../js/blob.js";

test("bulle : ronde sans voix, ondulée quand on parle", () => {
  for (let th = 0; th < 6.3; th += 0.3) assert.equal(rayon(th, 1.7, 0), 1);
  const r = Array.from({ length: 60 }, (_, i) => rayon((i / 60) * Math.PI * 2, 2, 0.12));
  assert.ok(Math.max(...r) - Math.min(...r) > 0.1);
  assert.ok(r.every((v) => v > 0.85 && v < 1.15)); // jamais déformée au point de ne plus ressembler au bouton
});
