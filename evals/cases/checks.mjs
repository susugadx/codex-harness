import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assessEvalProbe, evalProbeInput } from "./probe-spec.mjs";

const [caseId, input] = process.argv.slice(2);
let response;
if (input === "--response") {
  response = JSON.parse(readFileSync(0, "utf8"));
} else {
  const { runEvalProbe } = await import("./probe.mjs");
  response = await runEvalProbe(input, evalProbeInput(caseId));
}

const result = assessEvalProbe(caseId, response);
if (!result) throw new Error("観測結果の構造が一致しません");

for (const [name, outcome] of Object.entries(result.outcomes)) {
  test(name, () => assert.equal(outcome, "pass"));
}
