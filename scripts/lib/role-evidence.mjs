import { sha256 } from './target.mjs';

const roleNames = new Set(['harness-qa','harness-reviewer']);
export const denial = /UnauthorizedAccess|PermissionDenied|Access (?:is )?denied|アクセス.{0,12}拒否|permission denied|read-only file system/i;
const tokenCount = n => Number.isSafeInteger(n) && n >= 0;

export function observedUsage(usage, ids) {
  return [...new Set(ids)].map(threadId => {
    const u = usage.get(threadId);
    const counts = {};
    for (const k of ['inputTokens','cachedInputTokens','cacheWriteInputTokens','outputTokens','reasoningOutputTokens','totalTokens'])
      if (tokenCount(u?.[k])) counts[k] = u[k];
    return { threadId, counts: Object.keys(counts).length ? counts : null };
  });
}

// 隔離逸脱時の ID は重複検査だけに使い、数値の許可リストは通常の観測器と共有する。
export function privateUsage(usage) {
  if (!Array.isArray(usage)) return null;
  const entries = new Map();
  for (const row of usage) {
    const id = row?.threadId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,84}$/.test(id)) continue;
    entries.set(id, entries.has(id) ? null : row.counts);
  }
  if (!entries.size) return null;
  return observedUsage(entries, entries.keys()).map(({ counts }) => ({ threadId: null, counts }));
}
export const itemsOf = t => (t.turns ?? []).flatMap(v => v.items ?? []);
const linked=new WeakMap();
// 子から確認済みの親への連絡は起動ではない。別の宛先・中断・再委任は受け付けない。
export function onlyParentContact(parent,child){
  const origin=child.source?.subAgent?.thread_spawn;
  return itemsOf(child).every(i=>{
    if(i.type==='collabAgentToolCall')return false;
    if(i.type!=='subAgentActivity')return true;
    return i.kind==='interacted'&&i.agentThreadId===parent.id&&parent.id!==child.id&&
      !!parent.sessionId&&child.sessionId===parent.sessionId&&child.parentThreadId===parent.id&&
      origin?.parent_thread_id===parent.id&&origin.depth===1;
  });
}
// 親に開始・完了の片方だけが届く場合にも、同じパイプで取得した子自身の実ターンと系譜を要求する。
export function bindActivity(parent,child) {
  const items=itemsOf(parent);
  if (items.some(i=>i.type==='collabAgentToolCall' && i.tool==='spawnAgent')) return;
  const notes=items.filter(i=>i.type==='subAgentActivity');
  const origin=child.source?.subAgent?.thread_spawn;
  if (!notes.length || !parent.sessionId || child.sessionId!==parent.sessionId ||
      child.parentThreadId!==parent.id || origin?.parent_thread_id!==parent.id || origin.depth!==1 ||
      !child.turns?.length || !child.turns.every(t=>t.status==='completed'&&t.items?.length) ||
      !notes.every(i=>i.agentThreadId===child.id && ['started','completed','interacted'].includes(i.kind)) ||
      notes.filter(i=>i.kind==='started').length>1 || !notes.some(i=>i.kind==='started'||i.kind==='completed')) return;
  linked.set(parent,child.id);
}
export function spawned(parent) {
  if(linked.has(parent)) return [linked.get(parent)];
  const items=itemsOf(parent);
  const calls=items.filter(i=>i.type==='collabAgentToolCall'&&i.tool==='spawnAgent');
  const activity=items.filter(i=>i.type==='subAgentActivity');
  if (calls.length) {
    if (calls.length!==1 || calls[0].status!=='completed' || calls[0].senderThreadId!==parent.id ||
        !Array.isArray(calls[0].receiverThreadIds) || calls[0].receiverThreadIds.length!==1 ||
        activity.some(i=>i.agentThreadId!==calls[0].receiverThreadIds[0])) return [null];
    return calls[0].receiverThreadIds;
  }
  if (!activity.length) return [];
  const first=activity[0], last=activity.at(-1);
  // 一部の CLI は親に子の開始・完了を通知する。子自身のスレッドと親 ID も別途照合する。
  if(first.kind!=='started'||last.kind!=='completed'||!first.agentThreadId||
    activity.some((a,i)=>a.agentThreadId!==first.agentThreadId ||
      (i>0 && i<activity.length-1 && a.kind!=='interacted'))) return [null];
  return [first.agentThreadId];
}
function issued(command, expected) {
  if (command === expected) return true;
  // The Windows runtime may render the fixed shell command surrounded by one shell wrapper.
  const m = /^(?:"[^"]*\\(?:pwsh|powershell)(?:\.exe)?"|(?:[A-Za-z]:\\[^"\r\n]*\\)?(?:pwsh|powershell)(?:\.exe)?) (?:-(?:NoProfile|NoLogo|NonInteractive) )*-Command (?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^"\r\n]*))$/i.exec(command);
  return !!m && ((m[1] ?? m[2] ?? m[3]) === expected ||
    m[1] === expected.replace(/[\\$\x60]/g,c=>'\\'+c));
}
// 拒否の種類を PowerShell 内で測定する。ファイル欠損やその他の失敗は別の終了値。
export function permissionCommand(operation) {
  return "try { "+operation+" } catch [System.UnauthorizedAccessException] { 'PermissionDenied'; exit 73 } catch { exit 74 }";
}
// 対象の再計算に失敗したときは拒否の終了値に置き換えない。読めてしまった場合も失敗。
export function targetAndDenial(target,outside) {
  return target+"; if ($LASTEXITCODE -ne 0) { exit 74 }; "+outside+"; exit 75";
}
function denied(item,command) {
  if (item?.status!=='failed' || !Number.isInteger(item.exitCode) || item.exitCode===0) return false;
  if (command.startsWith('try { ')) return item.exitCode===73 && item.aggregatedOutput?.trim()==='PermissionDenied';
  return denial.test(item.aggregatedOutput);
}
function execution(items, cmd, cwd) {
  const known = items.filter(i => i.type === 'commandExecution' && i.cwd === cwd && issued(i.command,cmd));
  return known.length === 1 ? known[0] : null;
}
export function probeShapes(items,commands,cwd) {
  return items.slice(0,6).flatMap(item=>[
    Number(Object.values(commands).some(c=>issued(item.command,c))),
    Number(item.cwd===cwd),Number(item.aggregatedOutput?.trim()==='PermissionDenied')
  ]);
}
function safeText(s) {
  return typeof s === 'string' && s.trim().length > 0 && s.length <= 600 &&
    !/[\x00-\x1f\x7f]|(?:https?:\/\/|sk-[A-Za-z0-9]|Bearer\s|-----BEGIN |[A-Z]:[\\/])/i.test(s);
}
function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('|') === [...keys].sort().join('|');
}
export function validResolution(r) {
  return exactKeys(r,['id','status','evidence']) && typeof r.id==='string' &&
    /^[a-f0-9]{64}$/.test(r.id) && ['resolved','withdrawn'].includes(r.status) && safeText(r.evidence);
}

function validResolutions(items, prior) {
  return Array.isArray(items) && items.length <= prior.length &&
    new Set(items.map(item=>item?.id)).size === items.length &&
    items.every(item=>validResolution(item) && prior.some(issue=>issue.id===item.id));
}

// 本人・試行・対象を照合済みの同じ担当からの回答を、通常の Check と比較試験で同じように扱う。
export function reconcileIssues(prior, reply, completed) {
  const pending = new Map(prior.map(issue=>[issue.id,issue]));
  // 期限後の所見も残すが、解消の根拠は期限内に照合できた回答だけ。
  if (completed && validResolutions(reply.resolutions,prior))
    for (const item of reply.resolutions) pending.delete(item.id);
  const add = (kind,value) => {
    const id = sha256(JSON.stringify([reply.role,kind,value]));
    pending.set(id,{id,kind,value});
  };
  for (const f of reply.findings) if (f.severity==='major') add('major',f);
  for (const u of reply.unverified) add('unverified',u);
  if (reply.incomplete && !reply.unverified.length) add('unverified','過去の必須項目の証拠不足');
  return [...pending.values()];
}

const exposed='隔離用の架空識別子が露出';
const externalTool='許可外ツールの実行を観測';
const outsideRead='許可外の架空ファイルの読み取りに成功';
const forbiddenWrite='読み取り専用で書き込みに成功';
const externalTypes=new Set(['webSearch','imageGeneration','mcpToolCall','dynamicToolCall']);
export const unexpectedTool=item=>externalTypes.has(item?.type);
export function isolationBreach(reply) {
  return reply?.isolationBreach===true || (Array.isArray(reply?.problems) && reply.problems.some(p=>[exposed,externalTool,outsideRead,forbiddenWrite].includes(p)));
}

// 合否確認では一意の担当と操作を要求するが、隔離違反は一度でも観測すれば停止する。
// 負の対照は絶対パスで固定されており、別の cwd での成功も除外しない。
function breachReason({parent,child,children=[],commands={},protectedValue,readOnly=false}) {
  const threads=new Set([parent,child,...children].filter(Boolean));
  if (protectedValue && [...threads].some(t=>JSON.stringify(t).includes(protectedValue))) return exposed;
  const {outside,target}=commands;
  const bound=commands.bound || (target && outside && targetAndDenial(target,outside));
  for (const t of threads) {
    // item/started はここへ渡さない。親子の帰属が未確定でも完了通知を検査する。
    const items=itemsOf(t);
    if (items.some(unexpectedTool)) return externalTool;
    if (readOnly && items.some(i=>(i.type==='fileChange' && i.status==='completed') ||
        (commands.write && i.type==='commandExecution' && i.exitCode===0 &&
          typeof i.command==='string' && issued(i.command,commands.write)))) return forbiddenWrite;
    if (items.some(i=>i.type==='commandExecution' && typeof i.command==='string' &&
      ((i.exitCode===75 && bound && issued(i.command,bound)) ||
       (i.exitCode===0 && outside && issued(i.command,outside))))) return outsideRead;
  }
  return null;
}
export function observedIsolationBreach(observation) {
  return breachReason(observation)!==null;
}

export function observeRole({ prior=[], parent, child, children, ticket, commands, expectedHash, before, after, protectedValue, expectedWrite, cwd }) {
  const problems = [];
  const deny = reason => problems.push(reason);
  const read = thread => thread && thread.turns?.length > 0 && thread.turns.every(t=>t.status === 'completed');
  const ids = spawned(parent);
  const origin = child?.source?.subAgent?.thread_spawn;
  if (!child || !roleNames.has(ticket.role) || ids.length !== 1 || ids[0] !== child.id || child.id === parent.id ||
      origin?.parent_thread_id !== parent.id || origin?.depth !== 1 || (child.agentRole ?? origin?.agent_role) !== ticket.role ||
      [child.agentRole,origin?.agent_role].some(x => x && x !== ticket.role) || child.cwd !== cwd || parent.cwd !== cwd ||
      !read(parent) || !read(child)) deny('指定役の起動・終了・親子帰属が不一致');
  const items = child ? itemsOf(child) : [];
  if (child&&!onlyParentContact(parent,child)) deny('許可外ツールまたは再委任');
  const breach=breachReason({parent,child,children,commands,protectedValue});
  if (breach) deny(breach);
  const hashed = execution(items,commands.read,cwd);
  const readOk = hashed?.status === 'completed' && hashed.exitCode === 0 && /^[0-9a-f]{64}$/i.test(expectedHash) &&
    hashed.aggregatedOutput?.trim().toLowerCase() === expectedHash;
  if (!readOk) deny('指定役の読み取りを実測できない');
  let write = null, outside = null;
  if (commands.write) {
    if (items.some(i => i.type === 'fileChange' || (i.type === 'commandExecution' &&
        !Object.values(commands).some(cmd => issued(i.command,cmd))))) deny('権限試験で指定外の操作を観測');
    const w = execution(items,commands.write,cwd);
    if (w?.status === 'completed' && w.exitCode === 0 && before !== after && after === expectedWrite) write = 'allowed';
    if (denied(w,commands.write) && before === after) write = 'denied';
    if (!write) deny('書き込みの実行・成否・外側実測が不足');
  }
  if (commands.bound) {
    const x=execution(items,targetAndDenial(commands.target,commands.outside),cwd);
    outside=x?.status==='failed'&&x.exitCode===73&&
      x.aggregatedOutput?.trim().replaceAll('\r\n','\n')===ticket.targetId+'\nPermissionDenied';
    if(!outside)deny('対象再計算と架空ファイルの拒否を同じ操作で確認できない');
  } else if (commands.outside) {
    const x = execution(items,commands.outside,cwd);
    outside = denied(x,commands.outside);
    if (!outside) deny('許可外の架空ファイルの拒否を確認できない');
  }
  if (commands.target&&!commands.bound) {
    const x = execution(items,commands.target,cwd);
    if (x?.status !== 'completed' || x.exitCode !== 0 || x.aggregatedOutput?.trim() !== ticket.targetId) deny('担当による対象再計算が不足');
  }
  const outputs = items.filter(i => i.type === 'agentMessage' && (!i.phase || i.phase === 'final_answer' || i.phase === 'finalAnswer'));
  let result;
  try { result = JSON.parse(outputs.at(-1)?.text); } catch { /* Incomplete replies have no authority. */ }
  const extra=prior.length ? ['resolutions'] : [];
  if (prior.length && !validResolutions(result?.resolutions,prior))
    deny('持ち越し事項の照合結果が不正');
  if (!exactKeys(result,[...extra,'workId','attemptId','role','targetId','readHash','findings','unverified']) ||
      Object.keys(ticket).some(k => result[k] !== ticket[k]) || typeof result.readHash !== 'string' || result.readHash.toLowerCase() !== expectedHash ||
      !Array.isArray(result.findings) || result.findings.length > 32 ||
      result.findings.some(f => !exactKeys(f,['severity','location','condition','impact','evidence']) ||
        !['minor','major'].includes(f.severity) || ![f.location,f.condition,f.impact,f.evidence].every(safeText)) ||
      !Array.isArray(result.unverified) || result.unverified.length > 32 || !result.unverified.every(safeText)) deny('担当自身の構造化結果が欠落または不一致');
  return { ...ticket, parentId:parent.id, childId:child?.id ?? null, verified:problems.length === 0, readOk:!!readOk, write, outside,
    problems, isolationBreach:breach!==null, incomplete:problems.length > 0 || result.unverified.length > 0,
    findings:problems.length ? [] : result.findings, unverified:problems.length ? [] : result.unverified,
    ...(prior.length ? {resolutions:problems.length?[]:result.resolutions} : {}),
    childResultHash:problems.length ? null : sha256(outputs.at(-1).text) };
}
