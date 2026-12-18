import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newWork,reserve,settle,updateLedger,finish,retrospective,createLedger,resumeLedger } from '../scripts/lib/work.mjs';
import { sha256 } from '../scripts/lib/target.mjs';

test('並列1/2、共有パスの競合・権限・再試行と期限',()=>{
  for(const parallel of [1,2]){
    const w=newWork('job',{parallel,minutes:5},0);
    reserve(w,{agent:'dev',id:'one',role:'worker',writes:['src/view']},1);
    assert.throws(()=>reserve(w,{agent:'dev',id:'x',role:'parent',writes:['SRC']},1));
    if (parallel===2) {
      assert.throws(()=>reserve(w,{agent:'dev',id:'same',role:'parent',writes:['tests/a']},1));
      reserve(w,{agent:'dev',id:'two',role:'parent',writes:['tests/a'],checkout:'other'},1);
    }
    assert.throws(()=>reserve(w,{agent:'dev',id:'three',role:'explorer'},1));
    settle(w,'one','completed',2);
    assert.throws(()=>reserve(w,{agent:'dev',id:'one',role:'worker'},4));
    assert.throws(()=>reserve(w,{agent:'dev',id:'x',role:'harness-qa',writes:['tmp']},4));
    assert.throws(()=>reserve(w,{agent:'dev',id:'expired',role:'harness-qa'},w.deadline));
  }
  const w=newWork('j',{fixes:1,reviews:1,infraRetries:1},0);
  for (const [id,role,kind] of [['base','harness-reviewer','initial'],['fix','parent','fix'],['retry','parent','infra-retry']]){
    reserve(w,{agent:role,targetId:sha256(role),id,role,kind,progress:sha256(id)},1);settle(w,id,'failed',2);
  }
  for(const [role,kind] of [['parent','fix'],['worker','infra-retry'],['harness-reviewer','fix']])
    assert.throws(()=>reserve(w,{agent:'dev',id:'extra',targetId:sha256('extra'),role,kind,progress:sha256('new')},3),/limit reached/);
});
test('通常仕事は進捗に基づき継続し、再起動や試行名の変更で同じ失敗を繰り返さない',()=>{
  let w=newWork('job',{},0);
  assert.equal(w.deadline,null);
  for (const role of ['worker','harness-reviewer','harness-qa','explorer']) {
    for (let i=0;i<7;i++) {
      const id=role+i, started=(w.attempts.length+1)*3600000;
      const kind=i===0?'initial':i%2?'fix':'infra-retry';
      reserve(w,{agent:role,targetId:sha256(role+Math.ceil(i/2)),id,role,kind,progress:sha256('diff'+i)},started);
      settle(w,id,i===6?'completed':'failed',started+100);
      w=JSON.parse(JSON.stringify(w));
      assert.equal(w.attempts.at(-1).state,i===6?'completed':'failed');

    }
    for(const progress of [undefined,'',sha256('diff0'),sha256('diff4')])
      assert.throws(()=>reserve(w,{agent:'dev',id:'another',targetId:sha256('another'),role,kind:'fix',progress}),/progress/);
  }
  assert.equal(w.attempts.length,28);
  assert.equal(w.attempts.filter(a=>a.state==='failed').length,24);
});
test('期限・使用済み枠・失敗を再起動後も保持、作業中のlockで二重起動を防ぐ',t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'harness-ledger-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  createLedger(dir,'j',{reviewMode:'two-source'},0);
  resumeLedger(dir,'j',w=>{reserve(w,{agent:'dev',id:'once',role:'worker'},1);return w;});
  assert.throws(()=>updateLedger(dir,w=>{reserve(w,{agent:'dev',id:'once',role:'worker'},2);return w;}));
  writeFileSync(path.join(dir,'parent.lock'),'');
  assert.throws(()=>updateLedger(dir,()=>null));
  assert.equal(JSON.parse(readFileSync(path.join(dir,'work.json'))).attempts.length,1);
});

test('空の台帳パスでは cwd を使わず、相対パスと既存の台帳を使える', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-ledger-path-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const module = new URL('../scripts/lib/work.mjs', import.meta.url).href;
  const verify = [
    "import assert from 'node:assert/strict';",
    "import { readdirSync, writeFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const { newWork, readLedger, updateLedger, reserve } = await import(process.argv[1]);",
    "let changed = false;",
    "for (const invalid of ['', undefined, null, 7]) {",
    "  assert.throws(() => updateLedger(invalid, () => { changed = true; return newWork('unexpected'); }), /nonempty ledger directory/);",
    "  assert.throws(() => readLedger(invalid), /nonempty ledger directory/);",
    "}",
    "const components = ['invalid\\u0000', 'invalid\\u001f'];",
    "if (process.platform === 'win32') components.push('bad:name', 'bad.', 'bad ', 'NUL', 'bad?');",
    "for (const component of components) {",
    "  const relative = component + path.sep + '..';",
    "  for (const invalid of [relative, process.cwd() + path.sep + relative]) {",
    "    assert.throws(() => updateLedger(invalid, () => { changed = true; return newWork('unexpected'); }), /absolute_local_path_required/);",
    "    assert.throws(() => readLedger(invalid), /absolute_local_path_required/);",
    "  }",
    "}",
    "assert.equal(changed, false);",
    "assert.deepEqual(readdirSync('.'), []);",
    "writeFileSync('work.json', JSON.stringify(newWork('current-directory')));",
    "assert.throws(() => readLedger(''), /nonempty ledger directory/);",
    "const relative = path.join('private', 'ledger');",
    "assert.equal(readLedger(relative), null);",
    "const expected = newWork('relative');",
    "updateLedger(relative, old => { assert.equal(old, null); return expected; });",
    "assert.deepEqual(readLedger(relative), expected);",
    "updateLedger(path.resolve(relative), old => { assert.deepEqual(old, expected);",
    "  reserve(old, { id: 'again', agent: 'lead', role: 'parent' }); return old; });",
    "assert.equal(readLedger(relative).attempts[0].id, 'again');"
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', verify, module], { cwd: dir, windowsHide: true });
});

function evidence(targetId = sha256('final')) {
  const work=newWork('j',{reviews:1},0);
  const roles=['harness-qa','harness-reviewer'].map(role=>{
    reserve(work,{id:role,role,agent:role,targetId},1);settle(work,role,'completed',2);
    return {verified:true,readOk:true,workId:'j',attemptId:role,role,targetId,agent:role,incomplete:false,findings:[]};
  });
  return {work,targetId,roles,tests:[{source:'process',name:'daily',targetId,exit:0,count:1}],requiredTests:['daily']};
}
test('終了には最新対象・独立した両担当・必須テストが揃うことが必要',()=>{
  assert.equal(finish(evidence()).status,'技術完了・受け入れ待ち');
  for(const change of [e=>e.roles.pop(),e=>e.roles.push(e.roles[0]),e=>{e.roles[0].incomplete=true;},
    e=>{e.work.attempts[1].agent=e.roles[1].agent=e.roles[0].agent;},e=>{e.roles[1].targetId=sha256('old');},
    e=>{e.roles[1].findings=[{severity:'major',condition:'CSV',location:'view'}];},
    e=>{e.tests[0].count=0;},e=>{e.tests[0].exit=1;},e=>{e.tests[0].source='self';}]){
    const x=evidence();change(x);const result=finish(x);assert.equal(result.status,'未完了・判断待ち');assert.ok(result.resume);
  }
});

function addFinding(e, role, action = 'refute', severity = 'minor') {
  const reply = e.roles[role];
  const number = reply.findings.push({severity, location:'src/view', condition:'特定の入力'});
  const finding = {workId:e.work.workId, targetId:e.targetId, attemptId:reply.attemptId, number};
  const record = {finding, action, status:'non-blocking', requirement:'利用経路の既存契約',
    condition:'事前条件を確認', impact:'影響範囲を確認', evidence:'case-1', decidedBy:'parent'};
  (e.findingDispositions ??= []).push(record);
  return record;
}

function confirmFinding(record, reply, original) {
  delete record.confirmation;
  record.confirmation = {decision:structuredClone(record),
    attemptId:reply.attemptId, agent:reply.agent, confirmed:true, evidence:'supplement-1'};
  if (original) {
    const { confirmation, ...decision } = original;
    record.confirmation.originalDecision = structuredClone(decision);
  }
  return record.confirmation;
}

test('処置入力の省略は旧契約を維持し、明示して所見ゼロならその件数が分かる', () => {
  const e = evidence();
  const oldResult = {status:'技術完了・受け入れ待ち', problems:[], resume:null};
  assert.deepEqual(finish(e), oldResult);
  assert.deepEqual(finish({...e, findingDispositions:[]}), {
    ...oldResult, findingSummary:{total:0, nonBlocking:0, deferred:0, accepted:0}
  });
  addFinding(e, 0);
  delete e.findingDispositions;
  assert.deepEqual(finish(e), oldResult);
  e.roles[0].findings[0].severity = 'major';
  assert.deepEqual(finish(e).problems, ['重大所見 1 件']);
});

test('重大所見の反証と重複整理では独立確認と元所見を保持する', () => {
  const e = evidence();
  const original = addFinding(e, 0, 'refute', 'major');
  const duplicate = addFinding(e, 1, 'duplicate', 'major');
  duplicate.duplicateOf = {...original.finding};
  confirmFinding(original, e.roles[1]);
  const snapshot = structuredClone(e);
  assert.deepEqual(finish(e).problems, ['所見 harness-reviewer:1 の有効な独立確認なし']);
  assert.deepEqual(e, snapshot);
  confirmFinding(duplicate, e.roles[1], original);
  const confirmed = structuredClone(e);
  const result = finish(e);
  assert.equal(result.status, '技術完了・受け入れ待ち');
  assert.deepEqual(result.findingSummary, {total:2, nonBlocking:2, deferred:0, accepted:0});
  assert.deepEqual(e, confirmed);
});

test('重複は処置済みの非重複所見へ直接結び、未処置・未解決・循環を拒否する', () => {
  const e = evidence();
  const original = addFinding(e, 0);
  const duplicate = addFinding(e, 1, 'duplicate');
  duplicate.duplicateOf = {...original.finding};
  assert.deepEqual(finish(e).problems, []);
  for (const change of [
    records => records.shift(),
    records => { records[0].status = 'fix-required'; },
    records => { records[0].evidence = ''; },
    records => { records[1].duplicateOf.number = 3; },
    records => { records[1].duplicateOf = records[1].finding; },
    records => { records[0].action = 'duplicate'; records[0].duplicateOf = records[1].finding; },
  ]) {
    const specimen = structuredClone(e);
    change(specimen.findingDispositions);
    assert.ok(finish(specimen).problems.includes('所見 harness-reviewer:1 の重複先に有効な処置なし'));
  }
  const chained = addFinding(e, 0, 'duplicate');
  chained.duplicateOf = {...duplicate.finding};
  assert.deepEqual(finish(e).problems, ['所見 harness-qa:2 の重複先に有効な処置なし']);
});

test('追加保証の見送りと残存不具合の限定受容を区別し、修正必須と判断待ちは止める', () => {
  const e = evidence();
  const deferred = addFinding(e, 0, 'defer');
  deferred.requirement = '予約時に将来の全検査予算を保証する契約はない';
  deferred.impact = '予約超過の拒否と終了時の必須検査は維持される';
  const accepted = addFinding(e, 1, 'accept');
  accepted.remainingImpact = '補助表示で長い名前の確認に追加操作が必要';
  assert.deepEqual(finish(e).problems, ['所見 harness-reviewer:1 の有効な独立確認なし']);
  confirmFinding(accepted, e.roles[0]);
  const result = finish(e);
  assert.equal(result.status, '技術完了・受け入れ待ち');
  assert.deepEqual(result.findingSummary, {total:2, nonBlocking:2, deferred:1, accepted:1});
  for (const change of [
    records => { records[0].requirement = '今回の台帳では回数上限を使わない';
      records[0].status = 'fix-required'; },
    records => { delete records[1].status; },
    records => { records[1].status = 'fix-required'; },
    records => { records[1].status = 'judgment-pending'; },
    records => { delete records[1].remainingImpact; },
  ]) {
    const specimen = structuredClone(e);
    change(specimen.findingDispositions);
    assert.equal(finish(specimen).status, '未完了・判断待ち');
  }
});

test('全所見の処置を現在の対象と番号に一対一で対応させ、根拠を必須にする', () => {
  const e = evidence();
  addFinding(e, 0);
  assert.deepEqual(finish(e).problems, []);
  for (const change of [
    s => { s.findingDispositions = []; },
    s => { s.findingDispositions = null; },
    s => { s.findingDispositions = new Array(1); },
    (s, d) => { d.finding.targetId = sha256('別対象'); },
    (s, d) => { d.finding.attemptId = 'unknown'; },
    (s, d) => { d.finding.number = 2; },
    (s, d) => { d.finding.number = 0; },
    (s, d) => { d.finding.number = '1'; },
    (s, d) => { s.findingDispositions.push({...d, action:'defer'}); },
    (s, d) => { d.action = 'unknown'; },
    ...['requirement', 'condition', 'impact', 'evidence', 'decidedBy'].map(field => (s, d) => { d[field] = ' '; }),
  ]) {
    const specimen = structuredClone(e);
    change(specimen, specimen.findingDispositions[0]);
    assert.equal(finish(specimen).status, '未完了・判断待ち');
  }
});

test('独立確認の対象・処置・確認者を照合し、同じ対象の古い担当の追補も拒否する', () => {
  const e = evidence();
  const record = addFinding(e, 1, 'accept');
  record.remainingImpact = '補助表示への局所的な影響';
  confirmFinding(record, e.roles[0]);
  assert.deepEqual(finish(e).problems, []);
  for (const change of [
    (c, d) => { d.decidedBy = ' ' + c.agent + ' '; },
    c => { c.agent = 'parent'; },
    c => { c.confirmed = false; },
    c => { c.evidence = ' '; },
    c => { c.decision.action = 'defer'; },
    c => { c.decision.finding.number = 2; },
    c => { c.decision.finding.targetId = sha256('別対象'); },
  ]) {
    const specimen = structuredClone(e);
    const d = specimen.findingDispositions[0];
    change(d.confirmation, d);
    assert.deepEqual(finish(specimen).problems, ['所見 harness-reviewer:1 の有効な独立確認なし']);
  }
  const old = e.roles[0];
  reserve(e.work, {id:'qa-next', role:old.role, agent:old.agent, targetId:e.targetId,
    kind:'fix', progress:sha256('再検査')});
  settle(e.work, 'qa-next', 'completed');
  const next = {...old, attemptId:'qa-next'};
  e.roles.push(next);
  assert.deepEqual(finish(e).problems, ['所見 harness-reviewer:1 の有効な独立確認なし']);
  confirmFinding(record, next);
  assert.deepEqual(finish(e).problems, []);
});

test('処置は仕事ごとに照合し、追補後に受容理由や重複先を変えたら再確認を求める', () => {
  const e = evidence();
  const accepted = addFinding(e, 0, 'accept');
  accepted.remainingImpact = '補助画面での追加操作';
  const other = addFinding(e, 0);
  const duplicate = addFinding(e, 1, 'duplicate', 'major');
  duplicate.duplicateOf = {...accepted.finding};
  confirmFinding(accepted, e.roles[1]);
  confirmFinding(duplicate, e.roles[1], accepted);
  assert.deepEqual(finish(JSON.parse(JSON.stringify(e))).problems, []);
  for (const change of [
    s => { s.work.workId = 'another'; for (const r of s.roles) r.workId = s.work.workId; },
    s => { s.findingDispositions[0].remainingImpact = '全画面での追加操作'; },
    s => { s.findingDispositions[0].evidence = 'case-2'; },
    s => { s.findingDispositions[2].duplicateOf.number = other.finding.number; },
  ]) {
    const specimen = structuredClone(e);
    change(specimen);
    assert.equal(finish(specimen).status, '未完了・判断待ち');
  }
  accepted.remainingImpact = '補助画面の再表示操作';
  confirmFinding(accepted, e.roles[1]);
  assert.equal(finish(e).status, '未完了・判断待ち');
  confirmFinding(duplicate, e.roles[1], accepted);
  assert.deepEqual(finish(e).problems, []);
});

test('重大な重複の追補は、参照先の minor の処置変更でも失効する', () => {
  const e = evidence();
  const original = addFinding(e, 0);
  const duplicate = addFinding(e, 1, 'duplicate', 'major');
  duplicate.duplicateOf = {...original.finding};
  confirmFinding(duplicate, e.roles[0]);
  assert.equal(finish(e).status, '未完了・判断待ち');
  confirmFinding(duplicate, e.roles[0], original);
  assert.deepEqual(finish(e).problems, []);
  original.action = 'defer';
  assert.equal(finish(e).status, '未完了・判断待ち');
  confirmFinding(duplicate, e.roles[0], original);
  assert.deepEqual(finish(e).problems, []);
});

test('前回のみの未処置所見は親が outstanding に残し、最新の所見ゼロでも停止する', () => {
  const e = evidence();
  const old = e.roles[0];
  old.findings.push({severity:'major', location:'src/view', condition:'再送'});
  reserve(e.work, {id:'qa-next', role:old.role, agent:old.agent, targetId:e.targetId,
    kind:'fix', progress:sha256('入力補完')});
  settle(e.work, 'qa-next', 'completed');
  e.roles.push({...old, attemptId:'qa-next', findings:[]});
  e.findingDispositions = [];
  e.outstanding = ['harness-qa:1 再送の所見が未処置'];
  assert.equal(finish(e).status, '未完了・判断待ち');
  assert.deepEqual(finish(e).problems, e.outstanding);
});

test('未完了や一部不正な応答でも有効な所見の番号を保ち、終了と独立確認は止める', () => {
  const e = evidence();
  const qa = e.roles[0];
  const expected = ['harness-qa の必須項目未検証'];
  qa.incomplete = true;
  const record = addFinding(e, 0, 'refute', 'major');
  confirmFinding(record, e.roles[1]);
  const result = finish(e);
  assert.equal(result.status, '未完了・判断待ち');
  assert.deepEqual(result.problems, expected);
  assert.equal(result.findingSummary.total, 1);
  assert.deepEqual(finish({...e, findingDispositions:undefined}).problems, expected);
  assert.ok(finish({...e, findingDispositions:[]}).problems.includes('所見 harness-qa:1 の処置なし'));
  qa.incomplete = false;
  qa.findings.unshift(null);
  record.finding.number = 2;
  confirmFinding(record, e.roles[1]);
  assert.deepEqual(finish(e).problems, expected);
  confirmFinding(record, qa);
  assert.ok(finish(e).problems.includes('所見 harness-qa:2 の有効な独立確認なし'));
});

test('期限超過・失敗・未回収でも帰属を確認できた所見は数え、独立証拠にはしない', () => {
  for (const state of ['stopped', 'failed', 'running', 'completed']) {
    const e = evidence();
    e.work = newWork('j', {minutes:1}, 0);
    for (const r of e.roles) {
      reserve(e.work, {id:r.attemptId, role:r.role, agent:r.agent, targetId:e.targetId}, 1);
    }
    const [qa, reviewer] = e.roles;
    settle(e.work, reviewer.attemptId, 'completed', 2);
    if (state !== 'running') settle(e.work, qa.attemptId, state === 'failed' ? state : 'completed',
      state === 'stopped' ? e.work.deadline + 1 : e.work.deadline);
    assert.equal(e.work.attempts[0].state, state);
    addFinding(e, 0);
    const major = addFinding(e, 1, 'refute', 'major');
    confirmFinding(major, qa);
    const result = finish(e);
    assert.equal(result.findingSummary.total, 2);
    assert.equal(result.findingSummary.nonBlocking, state === 'completed' ? 2 : 1);
    assert.equal(result.status, state === 'completed' ? '技術完了・受け入れ待ち' : '未完了・判断待ち');
    qa.readOk = false;
    assert.equal(finish(e).findingSummary.total, 1);
  }
});

test('採否を記録しても、必須テスト・担当記録・未検証・外部条件の停止は維持する', () => {
  for (const [change, expected] of [
    [e => { e.tests[0].exit = 1; }, '最新対象の必須テスト不足'],
    [e => { e.roles[1].incomplete = true; }, 'harness-reviewer の必須項目未検証'],
    [e => { e.roles[1].findings.length++; }, 'harness-reviewer の必須項目未検証'],
    [e => { e.roles[1].targetId = sha256('別対象'); }, 'harness-reviewer の有効な独立証拠なし'],
    [e => { e.work.attempts[1].agent = e.roles[1].agent = e.roles[0].agent; }, 'harness-reviewer の有効な独立証拠なし'],
    [e => reserve(e.work, {id:'reader', role:'explorer', agent:'reader'}), '未回収の担当あり'],
    [e => { e.outstanding = ['最新 HEAD の CI 未達']; }, '最新 HEAD の CI 未達'],
  ]) {
    const e = evidence();
    addFinding(e, 0, 'refute', 'major');
    confirmFinding(e.findingDispositions[0], e.roles[0]);
    assert.deepEqual(finish(e).problems, []);
    change(e);
    const result = finish(e);
    assert.equal(result.status, '未完了・判断待ち');
    assert.ok(result.problems.includes(expected));
  }

  const e = evidence();
  e.work = newWork('j');
  const reader = {role:'explorer', agent:'reader'};
  reserve(e.work, {...reader, id:'input'});
  settle(e.work, 'input', 'completed');
  for (const r of e.roles) {
    reserve(e.work, {id:r.attemptId, role:r.role, agent:r.agent, targetId:e.targetId,
      dependsOn:r.role === 'harness-reviewer' ? ['input'] : []});
    settle(e.work, r.attemptId, 'completed');
  }
  confirmFinding(addFinding(e, 0, 'refute', 'major'), e.roles[1]);
  assert.deepEqual(finish(e).problems, []);
  reserve(e.work, {...reader, id:'input-next', kind:'fix', progress:sha256('changed')});
  settle(e.work, 'input-next', 'completed');
  assert.deepEqual(finish(e).problems, [
    '未完了の担当または古い依存あり', '所見 harness-qa:1 の有効な独立確認なし'
  ]);
});

test('同じ検証対象の証拠で終了し、対象更新後は旧対象の処置を合算しない', () => {
  const e = evidence();
  const previous = addFinding(e, 0);
  assert.deepEqual(finish(e).problems, []);
  const updated = evidence(sha256('updated'));
  addFinding(updated, 0);
  assert.deepEqual(finish({...updated, findingDispositions:[previous]}).problems, [
    '処置に別対象または不明な所見の参照あり', '所見 harness-qa:1 の処置なし'
  ]);
  assert.deepEqual(finish({...updated, findingDispositions:[previous, ...updated.findingDispositions]}).problems,
    ['処置に別対象または不明な所見の参照あり']);
  assert.deepEqual(finish(updated).problems, []);
  assert.deepEqual(finish(e).problems, []);
});
test('振り返りは同一の根拠をまとめ、重大な未解決・根拠なしを候補に転じない',()=>{
  const a={cause:'CSV omission',impact:'rework',proposal:'test both consumers',measure:'E2',evidence:['qa:1']};
  assert.deepEqual(retrospective([{...a,evidence:[]},{...a,unresolvedMajor:true}]),[]);
  const result=retrospective([a,{...a,evidence:['review:2','qa:1']}]);
  assert.equal(result.length,1);assert.deepEqual(result[0].evidence,['qa:1','review:2']);
});

test('同じ役の別作業を並列化しても依存先の完了と編集範囲は守る',()=>{
  const w = newWork('daily');
  reserve(w,{id:'a',agent:'first',role:'worker',task:'view',writes:['src/view']});
  const second = {id:'b',agent:'second',role:'worker',task:'api',writes:['src/api'],checkout:'other'};
  assert.throws(()=>reserve(w,{...second,dependsOn:['a']}),/dependency/);
  assert.throws(()=>reserve(w,{...second,writes:['SRC/view/x']}),/overlapping/);
  assert.throws(()=>reserve(w,{...second,checkout:'Shared'}),/one writer/);
  reserve(w,second);
  settle(w,'a','completed');
  reserve(w,{id:'c',agent:'reader',role:'explorer',dependsOn:['a']});
  settle(w,'b','failed');
  assert.throws(()=>reserve(w,{id:'d',agent:'lead',role:'parent',dependsOn:['b']}),/dependency/);
  assert.throws(()=>newWork('invalid',{minutes:Number.MAX_SAFE_INTEGER}),/deadline/);
});

test('未回収、実装担当の兼任、古い証拠、異常な報告と残件を合格にしない',()=>{
  for (const change of [
    e=>{e.roles[0].role='harness-reviewer';},
    e=>{e.roles[0].workId='other';},
    e=>{e.roles[0].verified='false';},
    e=>{delete e.roles[0].incomplete;},
    e=>{e.roles[0].findings=[{severity:'unknown'}];},
    e=>{e.work.attempts[0].targetId=sha256('stale');},
    e=>{e.tests.push({...e.tests[0],exit:1});},
    e=>{e.tests[0].count='1';},
    e=>{e.outstanding=['統合未確認'];},
    e=>reserve(e.work,{id:'edit',agent:'dev',role:'worker'}),
    // 予約時の拒否を経ていない既存台帳でも終了判定が兼任を検出する。
    e=>{reserve(e.work,{id:'edit',agent:'dev',role:'worker'});settle(e.work,'edit','completed');
      e.work.attempts.at(-1).agent=e.roles[0].agent;},
    e=>{reserve(e.work,{id:'edit',agent:'dev',role:'worker'});settle(e.work,'edit','failed');},
    e=>reserve(e.work,{id:'again',agent:'qa',role:'harness-qa',targetId:e.targetId,kind:'fix',progress:sha256('fix')}),
  ]) {
    const specimen = evidence();
    change(specimen);
    assert.equal(finish(specimen).status,'未完了・判断待ち');
  }
  const same = evidence();
  for (const r of same.roles) r.findings.push({severity:'major',location:'view',condition:'private detail'});
  assert.deepEqual(finish(same).problems,['重大所見 1 件']);
});

test('依存の修正開始で旧試行とそれを使った後続を失効し、再統合後だけ完了できる',()=>{
  const e=evidence(), w=e.work;
  const api={agent:'backend',role:'worker',task:'api',checkout:'back',writes:['api']};
  const ui={agent:'frontend',role:'worker',task:'ui',checkout:'front',writes:['ui']};
  reserve(w,{...api,id:'a1'});settle(w,'a1','completed');
  reserve(w,{...ui,id:'u1',dependsOn:['a1']});settle(w,'u1','completed');
  const stale=()=>assert.throws(()=>reserve(w,{id:'reader',role:'explorer',agent:'reader',dependsOn:['a1']}),/dependency/);
  reserve(w,{...api,id:'a2',kind:'fix',progress:sha256('fix')});
  stale();settle(w,'a2','failed');stale();
  reserve(w,{...api,id:'a3',kind:'fix',progress:sha256('next')});settle(w,'a3','completed');stale();
  assert.throws(()=>reserve(w,{id:'reader',role:'explorer',agent:'reader',dependsOn:['u1']}),/dependency/);
  assert.equal(finish(e).status,'未完了・判断待ち');
  reserve(w,{...ui,id:'u2',kind:'fix',progress:sha256('integrate'),dependsOn:['a3']});settle(w,'u2','completed');
  assert.equal(finish(e).status,'技術完了・受け入れ待ち');
});

test('通常の再レビューをインフラ再試行として数えない',()=>{
  const w=newWork('job',{reviews:1});
  const base={role:'harness-reviewer',agent:'independent',targetId:sha256('job')};
  const retry={...base,id:'again',kind:'infra-retry',progress:sha256('changed')};
  assert.throws(()=>reserve(w,retry),/unsuccessful/);
  reserve(w,{...base,id:'review'});settle(w,'review','completed');
  assert.throws(()=>reserve(w,retry),/unsuccessful|limit reached/);
  assert.throws(()=>reserve(w,{...retry,kind:'fix'}),/limit reached/);
});

test('3枠以上で同じ検査役を追加しても、全担当の最新かつ独立した証拠が必要',()=>{
  for (const role of ['harness-qa','harness-reviewer']) {
    const e=evidence();
    e.work=newWork('j',{parallel:3});
    for (const r of e.roles) reserve(e.work,{id:r.attemptId,role:r.role,agent:r.agent,targetId:e.targetId});
    const extra={id:'extra',role,task:'edge',agent:'third',targetId:e.targetId};
    reserve(e.work,extra);
    assert.throws(()=>reserve(e.work,{id:'fourth',role:'explorer',agent:'other'}),/parallel/);
    for(const a of e.work.attempts) settle(e.work,a.id,'completed');
    const fails=()=>assert.equal(finish(e).status,'未完了・判断待ち');
    fails();
    const r={...e.roles.find(r=>r.role===role),attemptId:'extra',agent:'third'};
    e.roles.push(r);
    assert.equal(finish(e).status,'技術完了・受け入れ待ち');
    r.findings=[{severity:'major',condition:'limit',location:'api'}];
    fails();
    const fix={...extra,id:'next',kind:'fix',progress:sha256('updated')};
    assert.throws(()=>reserve(e.work,{...fix,task:'renamed'}),/prior/);
    reserve(e.work,fix);
    settle(e.work,'next','completed');
    fails();
    assert.throws(()=>reserve(e.work,{...fix,id:'alias',task:'renamed'}),/prior/);
    assert.throws(()=>reserve(e.work,{...fix,id:'duplicate'}),/progress/);
    e.roles.push({...r,attemptId:'next',findings:[]});
    assert.equal(finish(e).status,'技術完了・受け入れ待ち');
    e.work.attempts.at(-1).agent=e.roles.at(-1).agent=role;
    fails();
    e.work.attempts.at(-1).agent=e.roles.at(-1).agent='third';
    e.work.attempts=e.work.attempts.filter(a=>a.id!==role);
    fails();
  }
});

test('明示した最後のレビュー枠は必須の全体検査に残す',()=>{
  const w=newWork('one',{reviews:1});
  const main={id:'full',agent:'reviewer',role:'harness-reviewer',targetId:sha256('target')};
  const part={...main,id:'part',agent:'extra',task:'security'};
  assert.throws(()=>reserve(w,part),/limit reached/);
  assert.equal(w.attempts.length,0);
  reserve(w,main);
  assert.throws(()=>reserve(w,part),/limit reached/);
  const two=newWork('two',{reviews:2,parallel:3});
  reserve(two,part);
  assert.throws(()=>reserve(two,{...part,id:'another',task:'api',agent:'another'}),/limit reached/);
  reserve(two,main);
  for (const state of ['completed','failed']) {
    const job=newWork('limited',{reviews:2,infraRetries:0});
    reserve(job,main);
    settle(job,main.id,state);
    assert.throws(()=>reserve(job,{...part,targetId:sha256('new')}),/limit reached/);
    if (state==='failed') assert.throws(()=>reserve(job,part),/limit reached/);
    else reserve(job,part);
  }
});

test('検査中に依存が更新されたら古い全体検査では枠を解放しない',()=>{
  const w=newWork('stale',{reviews:2,parallel:3});
  const input={role:'explorer',id:'input',agent:'source'};
  const full={role:'harness-reviewer',id:'full',agent:'reviewer',targetId:sha256('t'),dependsOn:['input']};
  reserve(w,input);
  settle(w,input.id,'completed');
  reserve(w,full);
  reserve(w,{...input,id:'update',kind:'fix',progress:sha256('changed')});
  settle(w,'update','completed');
  const extra={...full,agent:'extra',id:'part',task:'edge',dependsOn:['update']};
  assert.throws(()=>reserve(w,extra),/limit reached/);
  settle(w,full.id,'completed');
  assert.throws(()=>reserve(w,extra),/limit reached/);
  reserve(w,{...full,id:'fresh',kind:'fix',progress:sha256('new input'),dependsOn:['update']});
  assert.equal(w.attempts.at(-1).id,'fresh');
});

test('今回の追加検査の再予約で失効する依存も枠の判定に反映する',()=>{
  for (const running of [true,false]) {
    const w=newWork('replace',{reviews:3});
    const full={role:'harness-reviewer',id:'full',agent:'reviewer',targetId:sha256('t')};
    const extra={...full,agent:'extra',id:'part',task:'edge'};
    reserve(w,extra);
    settle(w,extra.id,'completed');
    reserve(w,{...full,dependsOn:[extra.id]});
    if (!running) settle(w,full.id,'completed');
    assert.throws(()=>reserve(w,{...extra,id:'replace',kind:'fix',progress:sha256('fix')}),/limit reached/);
    // 独立した別作業は全体検査の依存を失効させない。
    reserve(w,{...extra,id:'other',task:'other',agent:'third'});
  }
});

test('追加検査の更新で失効する他の分担分にも再検査枠を残す',()=>{
  for (const role of ['harness-reviewer','harness-qa']) {
    const main={id:'main',role,agent:'core',targetId:sha256('t')};
    const a={...main,id:'a',task:'api',agent:'first'};
    const b={...main,id:'b',task:'view',agent:'second',dependsOn:['a']};
    for (const extra of [0,1]) {
      const w=newWork('chain',{reviews:4+extra,fixes:1+extra});
      for (const req of [main,a,b]) { reserve(w,req); settle(w,req.id,'completed'); }
      const update={...a,id:'new',kind:'fix',progress:sha256('change')};
      if (!extra) {
        assert.throws(()=>reserve(w,update),/limit reached/);
        assert.equal(w.attempts.length,3);
      } else {
        reserve(w,update);
        settle(w,'new','completed');
        reserve(w,{...b,id:'fresh',kind:'fix',dependsOn:['new'],progress:sha256('new input')});
      }
    }
  }
});

test('予約時にも検査担当の重複と実装の兼任を防ぐ',()=>{
  for (const role of ['harness-reviewer','harness-qa']) {
    const w=newWork('independent',{reviews:2});
    const main={id:'main',role,agent:'core',targetId:sha256('t')};
    const part={...main,id:'part',task:'extra'};
    reserve(w,{id:'dev',role:'worker',agent:'dev'});
    settle(w,'dev','completed');
    reserve(w,main);
    assert.throws(()=>reserve(w,part),/independent/);
    settle(w,main.id,'completed');
    assert.throws(()=>reserve(w,part),/independent/);
    assert.throws(()=>reserve(w,{...part,agent:'dev'}),/independent/);
    assert.throws(()=>reserve(w,{...part,role:role==='harness-qa'?'harness-reviewer':'harness-qa'}),/independent/);
    assert.throws(()=>reserve(w,{id:'code',role:'parent',agent:'core'}),/independent/);
    reserve(w,{...part,agent:'other'});
  }
});

test('検査役をまたいだ依存でも更新前に両方の残り枠を照合する',()=>{
  for (const first of ['harness-reviewer','harness-qa']) {
    const next=first==='harness-qa'?'harness-reviewer':'harness-qa';
    const w=newWork('mixed',{reviews:first==='harness-qa'?1:2,fixes:first==='harness-qa'?1:0});
    const a={id:'a',agent:'one',role:first,targetId:sha256('same')};
    reserve(w,a);settle(w,'a','completed');
    reserve(w,{...a,id:'b',agent:'two',role:next,dependsOn:['a']});settle(w,'b','completed');
    assert.throws(()=>reserve(w,{...a,id:'changed',kind:'fix',progress:sha256('update')}),/limit reached/);
  }
});

test('調査の再予約でも失効する検査の残枠が必要、無関係な作業には不要',()=>{
  const w=newWork('refresh',{reviews:2});
  const source={id:'input',agent:'source',role:'explorer'};
  const review={role:'harness-reviewer',id:'main',agent:'full',targetId:sha256('t')};
  for (const item of [source,review,{...review,task:'detail',id:'detail',agent:'second',dependsOn:['input']}]) {
    reserve(w,item);settle(w,item.id,'completed');
  }
  const update={...source,id:'new',kind:'fix',progress:sha256('update')};
  assert.throws(()=>reserve(w,update),/review limit reached/);
  reserve(w,{...source,task:'other',id:'unrelated'});
});

test('同じ対象の障害再試行は追加担当と必須担当の通常枠を塞がない',()=>{
  for (const state of ['stopped','failed']) {
    const w=newWork('retry',{reviews:2,infraRetries:1});
    const extra={role:'harness-reviewer',id:'part',task:'part',agent:'extra',targetId:sha256('t')};
    reserve(w,extra);settle(w,'part',state);
    reserve(w,{role:'harness-qa',id:'qa',agent:'qa',targetId:extra.targetId});
    reserve(w,{role:extra.role,id:'main',agent:'review',targetId:extra.targetId});
    settle(w,'main','completed');
    reserve(w,{...extra,id:'retry',kind:'infra-retry',progress:sha256('recovered'),dependsOn:['main']});
  }
});

test('役をまたいで障害枠を二重に使わず、無関係な予約は妨げない',()=>{
  const targetId=sha256('same');
  const qa={role:'harness-qa',id:'qa',agent:'qa',targetId};
  const rev={role:'harness-reviewer',id:'review',agent:'review',targetId};
  const w=newWork('shared',{reviews:2,fixes:0,infraRetries:1});
  reserve(w,qa);settle(w,'qa','failed');
  reserve(w,rev);settle(w,'review','stopped');
  const extra={...rev,id:'extra',agent:'extra',task:'security'};
  assert.throws(()=>reserve(w,extra),/limit reached/);
  reserve(w,{...qa,id:'restored',kind:'infra-retry',progress:sha256('tool fixed')});
  settle(w,'restored','completed');
  reserve(w,{...rev,id:'updated',kind:'fix',progress:sha256('review again')});
  const other=newWork('unrelated',{reviews:1,infraRetries:0});
  reserve(other,rev);settle(other,'review','failed');
  reserve(other,qa);
});

test('異なる対象の検査には間接的にも依存できず、更新後に同じ予算で完了できる',()=>{
  for (const indirect of [false,true]) {
    const work=newWork('targets',{reviews:1,fixes:1});
    const targetId=sha256('latest');
    const old={id:'old',role:'harness-qa',task:'edge',agent:'extra',targetId:sha256('old')};
    const reader={id:'read',role:'explorer',agent:'reader',dependsOn:['old']};
    const full={id:'full',role:'harness-reviewer',agent:'review',targetId};
    const run=a=>{reserve(work,a);settle(work,a.id,'completed');};
    run(old);
    if (indirect) run(reader);
    assert.throws(()=>reserve(work,{...full,dependsOn:[indirect?'read':'old']}),/dependency/);
    run({...old,id:'new',kind:'fix',progress:targetId,targetId});
    if (indirect) run({...reader,id:'fresh',kind:'fix',progress:targetId,dependsOn:['new']});
    run({...full,dependsOn:[indirect?'fresh':'new']});
    run({id:'qa',role:'harness-qa',agent:'qa',targetId});
    const roles=work.attempts.filter(a=>a.targetId===targetId).map(a=>({
      attemptId:a.id,workId:work.workId,agent:a.agent,role:a.role,targetId,
      verified:true,readOk:true,incomplete:false,findings:[]
    }));
    const tests=[{source:'process',name:'daily',targetId,exit:0,count:1}];
    assert.equal(finish({work,targetId,roles,tests,requiredTests:['daily']}).problems.length,0);
  }
});

test('別対象を混ぜて追加すると完了できない予約は既存の対象を保護する',()=>{
  const e=evidence();
  e.work.budget.fixes=0;
  const extra={role:'harness-qa',agent:'extra',task:'part',id:'add',targetId:sha256('other')};
  assert.throws(()=>reserve(e.work,extra),/limit reached/);
  assert.equal(finish(e).problems.length,0);
  reserve(e.work,{...extra,targetId:e.targetId});
});

test('調査交代後に同じ対象で全レビューを揃える枠を数える',()=>{
  for (const reviews of [6,7]) {
    const w=newWork('mixed',{reviews});
    const input={id:'input',agent:'research',role:'explorer'};
    const run=a=>{reserve(w,a);settle(w,a.id,'completed');};
    run(input);
    for (const [i,task] of ['harness-reviewer','a','b','c'].entries()) {
      run({role:'harness-reviewer',id:task,agent:task,task,targetId:sha256(i<2?'A':'B'),
        dependsOn:i%2?['input']:[]});
    }
    const change={...input,id:'new',kind:'fix',progress:sha256('changed')};
    if (reviews===6) assert.throws(()=>reserve(w,change),/limit reached/);
    else run(change);
  }
});

test('調査から実装を経て失効する分担検査は実装の修正枠も必要',()=>{
  for (const fixes of [0,1]) {
    const w=newWork('implementation',{reviews:3,fixes});
    const run=a=>{reserve(w,a);settle(w,a.id,'completed');};
    const input={role:'explorer',id:'input',agent:'research'};
    const code={role:'worker',id:'code',agent:'dev',dependsOn:['input'],writes:['src']};
    const review={role:'harness-reviewer',id:'main',agent:'full',targetId:sha256('t')};
    const part={...review,task:'detail',id:'part',agent:'other',dependsOn:['code']};
    for (const a of [input,code,review,part]) run(a);
    const change={...input,id:'new',kind:'fix',progress:sha256('changed')};
    if (fixes===0) assert.throws(()=>reserve(w,change),/limit reached/);
    else {
      run(change);
      run({...code,id:'rebuild',kind:'fix',progress:sha256('rebuild'),dependsOn:['new']});
      run({...part,id:'again',kind:'fix',progress:sha256('again'),dependsOn:['rebuild']});
    }
  }
});

test('実装の初回予約でも別対象の検査を混ぜて修正枠を超えない',()=>{
  const w=newWork('mixedInputs',{reviews:3,fixes:0});
  const rev={id:'main',role:'harness-reviewer',agent:'core',targetId:sha256('A')};
  const run=a=>{reserve(w,a);settle(w,a.id,'completed');};
  run(rev);
  const part={...rev,id:'part',task:'extra',agent:'extra',targetId:sha256('B')};
  run(part);
  const worker={role:'worker',agent:'dev',id:'dev',dependsOn:['main','part']};
  assert.throws(()=>reserve(w,worker),/dependency target mismatch/);
  run({...part,id:'updated',targetId:rev.targetId,kind:'fix',progress:sha256('changed')});
  run({...worker,dependsOn:['main','updated']});
});

test('既定の上限なしでも別対象の検査を直接・間接に混ぜた依存は拒否する',()=>{
  const w=newWork('scope');
  const run=a=>{reserve(w,a);settle(w,a.id,'completed');};
  for (const id of ['a','b']) {
    run({id,role:'harness-qa',task:id,agent:id,targetId:sha256(id)});
    run({id:'via'+id,role:'explorer',task:id,agent:'reader'+id,dependsOn:[id]});
  }
  for (const role of ['worker','parent','explorer']) {
    for (const dependsOn of [['a','b'],['viaa','viab']])
      assert.throws(()=>reserve(w,{id:'mixed',role,agent:'actor',dependsOn}),/dependency/);
  }
  run({id:'ok',role:'worker',agent:'actor',dependsOn:['a','viaa']});
});

test('障害再試行は実装が直接・間接に依存した検査の対象を引き継ぐ',()=>{
  for (const indirect of [false,true]) for (const fixes of [0,1,undefined]) {
    const w=newWork('retry',fixes===undefined?{}:{fixes,infraRetries:1});
    const run=(a,state='completed')=>{reserve(w,a);settle(w,a.id,state);};
    const a={role:'harness-reviewer',agent:'review',id:'a',task:'part',targetId:sha256('A')};
    const b={...a,id:'b',kind:'fix',targetId:sha256('B'),progress:sha256('changed')};
    const reader={role:'explorer',agent:'reader',id:'input',dependsOn:['a']};
    const code={role:'worker',agent:'dev',id:'code',dependsOn:[indirect?'input':'a']};
    const retry={...code,id:'retry',kind:'infra-retry',progress:sha256('recovered')};
    run(a);
    if (indirect) run(reader);
    run(code,'failed');
    if (fixes===0) {
      assert.throws(()=>reserve(w,b),/limit reached/);
      run(retry);
    } else {
      run(b);
      assert.throws(()=>reserve(w,{...retry,dependsOn:['b']}),/same target/);
      assert.throws(()=>reserve(w,{...retry,dependsOn:[]}),/same target/);
      run({...retry,kind:'fix',dependsOn:['b']});
    }
  }
});

test('旧台帳の異なる検査対象に依存した実装は、検査と実装の修正で復旧できる',()=>{
  const w=newWork('legacy',{reviews:2,fixes:1});
  const qa={id:'qa',role:'harness-qa',agent:'tester',targetId:sha256('A')};
  const rev={id:'rev',role:'harness-reviewer',agent:'reviewer',targetId:sha256('B')};
  for (const a of [qa,rev]) {reserve(w,a);settle(w,a.id,'completed');}
  const dev={id:'dev',role:'worker',agent:'worker',task:'worker',dependsOn:['qa','rev']};
  // 旧版で受理された記録。新規の混在依存は拒否する。
  assert.throws(()=>reserve(w,dev),/dependency target mismatch/);
  w.attempts.push({...dev,state:'completed',kind:'initial',writes:[],checkout:'shared'});
  reserve(w,{...qa,id:'qa2',kind:'fix',targetId:rev.targetId,progress:sha256('fix')});
  settle(w,'qa2','completed');
  reserve(w,{...dev,id:'dev2',kind:'fix',dependsOn:['qa2','rev'],progress:sha256('fix')});
});

test('旧所見を修正の根拠として保存し、新しい対象の全検査で完了する',()=>{
  const e=evidence(), w=e.work;
  w.budget.reviews=2;
  const progress=sha256(JSON.stringify({id:'harness-qa',target:e.targetId,finding:'空行',fix:'空行を除外'}));
  reserve(w,{id:'fix',role:'worker',agent:'dev',kind:'fix',progress,writes:['src']});
  settle(w,'fix','completed');
  e.targetId=sha256('updated');
  for (const r of e.roles) {
    const id=r.role+'2';
    reserve(w,{id,role:r.role,agent:r.agent,kind:'fix',progress:e.targetId,targetId:e.targetId,dependsOn:['fix']});
    settle(w,id,'completed');
    Object.assign(r,{attemptId:id,targetId:e.targetId});
  }
  assert.ok(finish(e).problems.length);
  e.tests[0].targetId=e.targetId;
  assert.deepEqual(finish(e).problems,[]);
  assert.equal(w.attempts.find(a=>a.id==='fix').progress,progress);
});
