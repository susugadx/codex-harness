import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const assetPath = relative => relative.split('/').every(part =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) && !/[. ]$/.test(part) &&
  !/^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(part));
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// 配布可能な原本を manifest と独立に列挙する。配布対象の決定には使わない。
export function inventory(root, manifest) {
  const candidates = [];
  if (lstatSync(path.join(root, 'policy/windows/AGENTS.md'), { throwIfNoEntry: false })?.isFile()) {
    candidates.push('policy/windows/AGENTS.md');
  }
  const roles = path.join(root, 'agents');
  for (const entry of readdirSync(roles, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.toml') && idPattern.test(entry.name.slice(0, -5)) &&
        assetPath(entry.name)) candidates.push(`agents/${entry.name}`);
  }
  const skills = path.join(root, 'skills');
  for (const skill of readdirSync(skills, { withFileTypes: true })) {
    if (!skill.isDirectory() || !idPattern.test(skill.name)) continue;
    const directory = path.join(skills, skill.name);
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !['.md', '.yaml', '.toml', '.backup'].includes(path.extname(entry.name))) continue;
      const relative = path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
      if (assetPath(relative)) candidates.push(`skills/${skill.name}/${relative}`);
    }
  }
  const declared = manifest.artifacts.flatMap(({ sourceRoot, files }) => files.map(file => `${sourceRoot}/${file}`));
  return { candidates: candidates.sort(), declared: declared.sort() };
}
