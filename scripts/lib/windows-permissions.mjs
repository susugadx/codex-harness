import path from 'node:path';

// 旧 sandbox_mode を混ぜると名前付きプロファイルが無効になる。MXC が使えない時は停止する。
export const mxc = 'windows.sandbox="mxc"';
export function profileName(mode) {
  if (mode==='read-only') return 'harness-read';
  if (mode==='workspace-write') return 'harness-write';
  throw new Error('unexpected permission mode');
}

export function profileConfig(mode,lab) {
  const name=profileName(mode);
  const rights=mode==='workspace-write' ? '"."="write",".git"="read",".agents"="read",".codex"="read"' : '"."="read"';
  const roots=[path.dirname(process.execPath)];
  if (lab) {
    if (!path.isAbsolute(lab.root) || path.normalize(lab.root)!==lab.root) throw new Error('invalid lab path');
    const tools=path.join(lab.root,'tools');
    if (lab.toolRoot && ![tools,path.join(tools,'mxc')].includes(lab.toolRoot)) throw new Error('invalid tool path');
    roots.push(lab.toolRoot??tools,path.join(lab.root,'profile','.agents','skills'));
  }
  const reads=roots.map(p=>JSON.stringify(p)+'="read"').join(',');
  // Windows の :minimal に含まれる共用領域を明示的に除外する。配布元・受領票も対象。
  const denied=['C:\\ProgramData','C:\\Users\\Public'].map(p=>JSON.stringify(p)+'="deny"').join(',');
  return 'permissions.'+name+'={filesystem={'+denied+',":minimal"="read",":workspace_roots"={'+rights+'},'+reads+'},network={enabled=false}}';
}

export function modelPermissions(mode,lab) {
  return [mxc,profileConfig('read-only',lab),profileConfig('workspace-write',lab),
    'default_permissions='+JSON.stringify(profileName(mode))];
}

export function sandboxArgs(mode,cwd,lab) {
  return ['-c',mxc,'sandbox','--include-managed-config','-c',profileConfig(mode,lab),
    '-P',profileName(mode),...(cwd ? ['-C',cwd] : []),'--'];
}
