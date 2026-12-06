export function exportCsv(reports) {
  const rows = reports.map(({ id, minutes }) => `${id},${minutes || ""}`);
  return ["日報ID,作業時間（分）", ...rows].join("\n");
}
