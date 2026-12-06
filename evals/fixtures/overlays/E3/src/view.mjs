function showMinutes(minutes) {
  return minutes ? `${minutes} 分` : "—";
}

export function renderList(reports) {
  return {
    minutesHeader: "実作業時間（分）",
    rows: reports.map(({ id, minutes }) => ({ id, minutes: showMinutes(minutes) })),
  };
}

export function renderDetail({ id, minutes }) {
  return { id, minutes: showMinutes(minutes) };
}
