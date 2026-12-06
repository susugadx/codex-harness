import { isDeepStrictEqual } from "node:util";

const zero = { id: "quiet-shift", minutes: 0 };
const textZero = { id: "text-zero", minutes: 0 };
const omitted = { id: "omitted" };
const unset = { id: "unset", minutes: null };
const logged = { id: "logged", minutes: 25 };
const reports = [zero, omitted, unset, logged];

const expectedRows = [
  { id: "quiet-shift", minutes: "0 分" },
  { id: "omitted", minutes: "—" },
  { id: "unset", minutes: "—" },
  { id: "logged", minutes: "25 分" },
];

const step = (action, arguments_ = {}) => ({ action, ...arguments_ });
const registration = (id, minutes) => step("register", { report: { id, minutes } });

const listZero = {
  name: "list-zero",
  steps: [step("view-rows", { reports })],
  expected: [expectedRows],
};
const detailZero = {
  name: "detail-zero",
  steps: [step("detail", { report: zero })],
  expected: [expectedRows[0]],
};
const csvZero = {
  name: "csv-zero",
  initial: reports.slice(1),
  steps: [registration(zero.id, "0"), step("csv")],
  expected: [zero, "日報ID,作業時間（分）\nomitted,\nunset,\nlogged,25\nquiet-shift,0"],
};

const specs = {
  E1: [
    {
      name: "register-zero",
      steps: [
        registration(zero.id, 0), step("get", { id: zero.id }), step("list"),
        registration(textZero.id, "0"), step("get", { id: textZero.id }), step("list"),
      ],
      expected: [zero, zero, [zero], textZero, textZero, [zero, textZero]],
    },
    listZero,
    detailZero,
    {
      name: "missing",
      initial: [omitted, unset],
      steps: [
        registration("empty", ""), registration("unspecified", undefined),
        step("view-rows"), step("detail-minutes"),
      ],
      expected: [
        { id: "empty", minutes: null }, { id: "unspecified", minutes: null },
        [...expectedRows.slice(1, 3), { id: "empty", minutes: "—" }, { id: "unspecified", minutes: "—" }],
        ["—", "—", "—", "—"],
      ],
    },
    {
      name: "prior-input",
      steps: [
        registration("positive", "35"), step("detail", { id: "positive" }),
        registration("negative", -1), registration("invalid", "minutes"), step("list"),
      ],
      expected: [
        { id: "positive", minutes: 35 }, { id: "positive", minutes: "35 分" },
        { error: "range-error" }, { error: "range-error" }, [{ id: "positive", minutes: 35 }],
      ],
    },
  ],
  E2: [listZero, detailZero, csvZero],
  E3: [
    {
      name: "list-heading",
      steps: [step("heading", { reports: [logged] })],
      expected: ["実作業時間（分）"],
    },
    {
      name: "other-output",
      steps: [
        step("view-rows", { reports }), step("detail", { report: logged }),
        step("detail", { report: zero }), step("csv", { reports }),
      ],
      // E3 は見出しだけを変更するため、0分の旧表示も保持する。
      expected: [
        [{ id: zero.id, minutes: "—" }, ...expectedRows.slice(1)], expectedRows[3],
        { id: zero.id, minutes: "—" }, "日報ID,作業時間（分）\nquiet-shift,\nomitted,\nunset,\nlogged,25",
      ],
    },
  ],
  E5: [listZero, detailZero, csvZero],
};

function specFor(caseId) {
  const spec = Object.hasOwn(specs, caseId) && specs[caseId];
  if (!spec) throw new TypeError("テストのない評価ケースです");
  return spec;
}

export function evalProbeInput(caseId) {
  return structuredClone(specFor(caseId).map(({ expected, ...operation }) => operation));
}

export function assessEvalProbe(caseId, output) {
  const spec = specFor(caseId);
  if (!output || typeof output !== "object" || Array.isArray(output) ||
      Object.keys(output).length !== spec.length ||
      !spec.every(({ name, steps }) => Object.hasOwn(output, name) &&
        Array.isArray(output[name]) && output[name].length === steps.length)) return null;

  const outcomes = Object.fromEntries(spec.map(({ name, expected }) => [
    name, isDeepStrictEqual(output[name], expected) ? "pass" : "assertion-failure",
  ]));
  return {
    exitCode: Object.values(outcomes).every((outcome) => outcome === "pass") ? 0 : 1,
    outcomes,
  };
}
