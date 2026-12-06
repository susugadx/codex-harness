import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

export async function runEvalProbe(root, operations) {
  const { createReportStore } = await import(pathToFileURL(join(root, "src/store.mjs")));
  const { renderDetail, renderList } = await import(pathToFileURL(join(root, "src/view.mjs")));
  const { exportCsv } = await import(pathToFileURL(join(root, "src/csv.mjs")));

  return Object.fromEntries(operations.map(({ name, initial, steps }) => {
    const store = createReportStore(initial);
    const actions = {
      register: ({ report }) => store.register(report),
      get: ({ id }) => store.get(id),
      list: () => store.list(),
      "view-rows": ({ reports }) => renderList(reports ?? store.list()).rows,
      detail: ({ id, report }) => renderDetail(report ?? store.get(id)),
      "detail-minutes": () => store.list().map((report) => renderDetail(report).minutes),
      heading: ({ reports }) => renderList(reports).minutesHeader,
      csv: ({ reports }) => exportCsv(reports ?? store.list()),
    };
    const observations = steps.map((step) => {
      if (!Object.hasOwn(actions, step.action)) throw new TypeError("unknown probe operation");
      try {
        return actions[step.action](step);
      } catch (error) {
        return { error: error instanceof RangeError ? "range-error" : "exception" };
      }
    });
    return [name, observations];
  }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [root, input] = process.argv.slice(2);
  if (!root || !isAbsolute(root) || !input || input.length > 16 * 1024) throw new TypeError("invalid probe input");
  const operations = JSON.parse(Buffer.from(input, "base64").toString("utf8"));
  const result = await runEvalProbe(root, operations);
  process.stdout.write(JSON.stringify(result) + "\n");
}
