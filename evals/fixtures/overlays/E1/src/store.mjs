function parseMinutes(rawMinutes) {
  if (rawMinutes == null || rawMinutes === "") {
    return null;
  }
  if (typeof rawMinutes !== "number" && !/^\d+$/.test(rawMinutes)) {
    throw new RangeError("作業時間は 0 以上の整数を指定してください");
  }

  const minutes = Number(rawMinutes);
  if (!Number.isSafeInteger(minutes) || minutes < 0) {
    throw new RangeError("作業時間は 0 以上の整数を指定してください");
  }
  return minutes || null;
}

export function createReportStore(initialReports = []) {
  const reports = new Map(initialReports.map((report) => [report.id, { ...report }]));

  return {
    register({ id, minutes }) {
      const report = { id, minutes: parseMinutes(minutes) };
      reports.set(id, report);
      return { ...report };
    },

    get(id) {
      const report = reports.get(id);
      return report && { ...report };
    },

    list() {
      return Array.from(reports.values(), (report) => ({ ...report }));
    },
  };
}
