import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unlinkedPath } from './target.mjs';
import type { identity } from './space-book.mjs';

type Request =
  | [operation: 'Measure', data: { drive: string; memory: boolean }]
  | [operation: 'Inspect' | 'Remove', data: { generation: string; plan: string; store: string }, directory: string]
  | [operation: 'DiscardPending', data: {
      store: string; identity: ReturnType<typeof identity>; size: number; hash: string;
    }, directory: string];

export function windowsOperation(...[operation, data, directory]: Request): unknown {
  if (process.platform !== 'win32' || process.env.ProgramFiles === undefined || process.env.PATH === undefined) throw new Error();
  const prefix = resolve(process.env.ProgramFiles).toLowerCase() + '\\';
  const candidate = process.env.PATH.split(';').filter(dir => isAbsolute(dir))
    .map(dir => resolve(dir, 'pwsh.exe')).find(file => file.toLowerCase().startsWith(prefix) && existsSync(file));
  const powershell = unlinkedPath(candidate, { kind: 'file' });
  if (!powershell.toLowerCase().startsWith(prefix)) throw new Error();
  const script = fileURLToPath(new URL('../SpaceScratch.ps1', import.meta.url));
  const result = execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script, operation],
    { cwd: directory ?? dirname(script), windowsHide: true, timeout: 30000, maxBuffer: 4096, stdio: ['pipe', 'pipe', 'pipe'],
      input: Buffer.from(JSON.stringify(data)).toString('base64') });
  return JSON.parse(result.toString('utf8'));
}
