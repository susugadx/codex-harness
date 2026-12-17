import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/observe-team.mjs', import.meta.url));

export function runObservation(data, args = []) {
  const input = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  return spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8' });
}

export function directRecord({ project, ledger, workId, ...measurement }) {
  return { project, work: ledger, measurement };
}
