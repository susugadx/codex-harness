import assert from "node:assert/strict";
import test from "node:test";
import { renderList } from "../src/view.mjs";

test("一覧で記録済み 0 分と未入力の旧日報を区別する", () => {
  const { rows } = renderList([{ id: "quiet-shift", minutes: 0 }, { id: "omitted" }]);
  assert.deepEqual(rows, [{ id: "quiet-shift", minutes: "0 分" }, { id: "omitted", minutes: "—" }]);
});
