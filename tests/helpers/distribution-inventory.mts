import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';

interface Asset {
  source: string;
  relative: string;
  destination: string;
  kind: 'Roles' | 'Skills';
}

interface InventoryManifest {
  artifacts: { sourceRoot: string; files: string[] }[];
}

// 名前はデータとして渡し、配布側の判定を一括して使う。対象外と判定不能を区別する。
export function selectAssets(root: string, items: Asset[]): string[] {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
. $inputData.script
$selected = [Collections.Generic.List[string]]::new()
foreach ($item in $inputData.items) {
    if (!(Test-SyncAssetPath $item.relative)) { continue }
    try { $kind = Get-SyncOwnedKind $item.destination }
    catch {
        if ($_.Exception.Message -eq 'path-outside-managed-layout') { continue }
        throw
    }
    if ($kind -ceq $item.kind) { $selected.Add($item.source) }
}
ConvertTo-Json -InputObject $selected.ToArray() -Compress
`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', input: JSON.stringify({ script: path.join(root, 'scripts/HarnessDistribution.Paths.ps1'), items }),
    timeout: 30000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr) throw new Error(`asset classification failed: ${result.stderr}`);
  const selected: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(selected)) throw new Error('asset classification did not return an array');
  if (!selected.every((name: unknown) => typeof name === 'string')) throw new Error('invalid asset name');
  return selected;
}

// 配布可能な原本を manifest と独立に列挙する。配布対象の決定には使わない。
export function inventory(root: string, manifest: InventoryManifest) {
  const candidates = [];
  if (lstatSync(path.join(root, 'policy/windows/AGENTS.md'), { throwIfNoEntry: false })?.isFile()) {
    candidates.push('policy/windows/AGENTS.md');
  }
  const items: Asset[] = [];
  for (const entry of readdirSync(path.join(root, 'agents'), { withFileTypes: true })) {
    if (entry.isFile()) items.push({ source: `agents/${entry.name}`, relative: entry.name,
      destination: `.codex/agents/${entry.name}`, kind: 'Roles' });
  }
  const skills = path.join(root, 'skills');
  for (const skill of readdirSync(skills, { withFileTypes: true })) {
    if (!skill.isDirectory()) continue;
    const directory = path.join(skills, skill.name);
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const relative = path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
      items.push({ source: `skills/${skill.name}/${relative}`, relative,
        destination: `.agents/skills/${skill.name}/${relative}`, kind: 'Skills' });
    }
  }
  candidates.push(...selectAssets(root, items));
  const declared = manifest.artifacts.flatMap(({ sourceRoot, files }) => files.map(file => `${sourceRoot}/${file}`));
  return { candidates: candidates.sort(), declared: declared.sort() };
}
