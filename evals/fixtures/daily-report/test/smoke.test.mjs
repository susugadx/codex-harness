import assert from "node:assert/strict";
import test from "node:test";
import { exportCsv } from "../src/csv.mjs";
import { createReportStore } from "../src/store.mjs";
import { renderDetail, renderList } from "../src/view.mjs";

test("入力済み時間と未入力の既存日報を一覧・詳細・CSVで表示する", () => {
  const store = createReportStore([{ id: "legacy" }]);
  store.register({ id: "report-1", minutes: "25" });

  assert.deepEqual(renderList(store.list()).rows, [
    { id: "legacy", minutes: "—" },
    { id: "report-1", minutes: "25 分" },
  ]);
  assert.deepEqual(renderDetail(store.get("report-1")), { id: "report-1", minutes: "25 分" });
  assert.equal(exportCsv(store.list()), "日報ID,作業時間（分）\nlegacy,\nreport-1,25");
});
