import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/observe-team.mjs', import.meta.url));

export function runObservation(data: unknown, args: string[] = []) {
  const input = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  return spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
}

export function directRecord<T extends { project: string; ledger: unknown; workId: string }>({ project, ledger, workId, ...measurement }: T) {
  return { project, work: ledger, measurement };
}
