// 統括が原本を照合した発生単位の抜粋。実行の可否や削減量は判断しない。
const kinds = ['script', 'waiting', 'recovery', 'check', 'research', 'message', 'review', 'setup'] as const;
const reasons = ['routine', 'required', 'independent', 'revalidation', 'retrievalFailure'] as const;

export interface Activity {
  project: string;
  workId: string;
  event: string;
  kind: typeof kinds[number];
  operation: string;
  cause: string;
  revision: string;
  input: string;
  environment: string;
  purpose: string;
  reason: typeof reasons[number];
}

function comparison(row: Partial<Activity>) {
  const { kind, operation, cause, revision, input, environment, purpose } = row;
  return [kind, operation, cause, revision, input, environment, purpose];
}

function complete(row: Partial<Activity>): row is Activity {
  return [row.project, row.workId, row.event, ...comparison(row)]
    .every(value => typeof value === 'string' && value.trim() !== '')
    && row.kind !== undefined && kinds.includes(row.kind)
    && row.reason !== undefined && reasons.includes(row.reason);
}

type Group = Pick<Activity, 'kind' | 'operation' | 'cause'> & {
  projects: Set<string>;
  evidence: string[];
};

export function findRepetitions(rows: readonly Partial<Activity>[]) {
  const originals = new Map<string, Activity>();
  const uncertain = new Set<string>();
  const protectedEvents: string[] = [];
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = JSON.stringify([row.project, row.workId, row.event]);
    const prior = originals.get(key);
    if (!complete(row) || (prior && (prior.reason !== row.reason ||
        JSON.stringify(comparison(prior)) !== JSON.stringify(comparison(row))))) {
      uncertain.add(key);
      continue;
    }
    originals.set(key, row);
  }

  for (const [key, row] of originals) {
    if (uncertain.has(key)) continue;
    if (row.reason !== 'routine') {
      protectedEvents.push(key);
      continue;
    }
    const signature = JSON.stringify(comparison(row));
    const { kind, operation, cause } = row;
    const group = groups.get(signature) ?? { kind, operation, cause, projects: new Set<string>(), evidence: [] as string[] };
    group.projects.add(row.project);
    group.evidence.push(key);
    groups.set(signature, group);
  }

  const candidates = [];
  const isolated: string[] = [];
  for (const group of groups.values()) {
    if (group.evidence.length === 1) isolated.push(...group.evidence);
    else candidates.push({ ...group, projects: [...group.projects] });
  }
  return { candidates, isolated, protectedEvents, uncertain: [...uncertain] };
}
