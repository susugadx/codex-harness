import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerDirectory } from './helpers/ledger-directory.mjs';
import { finish, newWork, readLedger, reserve, settle, updateLedger } from '../scripts/lib/work.mjs';
import { reviewObservation } from '../scripts/lib/review-observation.mjs';
import { observeWorkRecords, projectLedger } from '../scripts/lib/work-observation.mjs';
import { observeTeam } from '../scripts/lib/team-observation.mjs';
import { completedRole, externalReviews } from './helpers/review-input.mjs';

const targetId = '1'.repeat(64);
const head = '2'.repeat(40);
const blocked = '未完了・判断待ち';
const ready = '技術完了・受け入れ待ち';

function evidence(work = newWork('release', { reviewMode: 'two-source' }, 0),
  { target = targetId, localRef = 'local-report' } = {}) {
  return {
    work, targetId: target, requiredTests: ['suite'],
    tests: [{ name: 'suite', targetId: target, exit: 0, count: 7, source: 'process' }],
    reviews: externalReviews({ workId: work.workId, targetId: target, head, localRef, cloudRef: 'cloud-report',
      mappingEvidence: 'tree comparison', ciEvidence: 'CI' }),
    findingDispositions: []
  };
}

test('必須テストの最新記録が失敗・不正・不完全なら前回の成功で補わない', () => {
  const input = evidence();
  const [passed] = input.tests;
  const missingExit = { ...passed };
  delete missingExit.exit;
  assert.equal(finish(input).status, ready);
  for (const latest of [{ ...passed, exit: 2 }, { ...passed, count: 0.5 }, missingExit]) {
    const result = finish({ ...input, tests: [passed, latest] });
    assert.equal(result.status, blocked, JSON.stringify(latest));
    assert.deepEqual(result.problems, ['最新対象の必須テスト不足']);
  }
});

test('必須テスト名の空きは保存前も保存後も完了の証拠にならない', () => {
  const input = evidence();
  assert.equal(finish(input).status, ready);
  for (const requiredTests of [Array(1), ['suite', , 'suite']]) {
    for (const names of [requiredTests, JSON.parse(JSON.stringify(requiredTests))]) {
      assert.deepEqual(finish({ ...input, requiredTests: names }).problems, ['最新対象の必須テスト不足']);
    }
  }
});

test('明示した2経路は実施した検査だけを数え、台帳の再読込でも変わらない', t => {
  const dir = ledgerDirectory(t, 'review-mode-');
  updateLedger(dir, () => newWork('release', { reviewMode: 'two-source', fixes: 1 }, 0));
  updateLedger(dir, work => {
    reserve(work, { id: 'dev', role: 'parent', agent: 'lead', writes: ['src'] }, 1);
    settle(work, 'dev', 'completed', 2);
    return work;
  });
  const saved = readLedger(dir);
  assert.equal(saved.reviewMode, 'two-source');
  assert.deepEqual(saved.attempts.map(a => a.role), ['parent']);
  for (const role of ['harness-qa', 'harness-reviewer']) {
    assert.throws(() => reserve(saved, { id: 'other', role, agent: 'other', targetId }), /review mode/);
  }
  const result = finish(evidence(saved));
  assert.equal(result.status, ready);
  assert.equal(result.findingSummary.outcome, 'zero');
  assert.equal(result.findingSummary.reviewMode, 'two-source');
  assert.deepEqual(result.findingSummary.bySource, { 'local-review': 0, 'cloud-review': 0 });
  assert.deepEqual(result.findingSummary.sourceStatus, {
    'harness-qa': 'not-applicable', 'harness-reviewer': 'not-applicable',
    'local-review': 'complete', 'cloud-review': 'complete'
  });
  const original = readFileSync(join(dir, 'work.json'));
  assert.throws(() => updateLedger(dir, w => { delete w.reviewMode; return w; }), /review mode/);
  assert.deepEqual(readFileSync(join(dir, 'work.json')), original);
});

test('新規予約・保存後の終了と観測で4経路の実装担当を同じ役名で照合する', t => {
  const dir = ledgerDirectory(t, 'four-trials-');
  const input = evidence(newWork('release', { reviewMode: 'four-source' }, 0));
  reserve(input.work, { id: 'dev', role: 'worker', agent: 'builder' }, 1);
  settle(input.work, 'dev', 'completed', 2);
  input.roles = [
    completedRole(input, 'harness-qa', 'qa', 'qa-report'),
    completedRole(input, 'harness-reviewer', 'reviewer', 'reviewer-report')
  ];
  assert.throws(() => reserve(input.work, { id: 'typo', role: 'wroker', agent: 'someone' }, 3),
    /unknown role/);
  updateLedger(dir, () => input.work);
  const next = { id: 'next', role: 'explorer', agent: 'researcher', dependsOn: ['dev'] };
  const project = '5'.repeat(64);
  const window = { schemaVersion: 1, scopeId: project, period: { start: 0, end: 5 } };
  for (const marked of [true, false]) {
    for (const field of [{}, { role: 'wroker' }, { agent: 'qa' }, { agent: 'qa', role: 'wroker' }]) {
      const archived = structuredClone(input.work);
      if (!marked) delete archived.reviewMode;
      Object.assign(archived.attempts[0], field);
      writeFileSync(join(dir, 'work.json'), JSON.stringify(archived));
      const work = readLedger(dir);
      const result = finish({ ...input, work });
      const observeSaved = () => observeWorkRecords({ ...window, jobs: [{ project, workId: work.workId, ledger: work }] });
      const observeDirect = () => observeTeam({ ...window, records: [{ project, work }] });
      if (field.role) {
        assert.throws(() => reserve(work, next, 3), /invalid role/);
        assert.throws(observeSaved, /invalid ledger trial/);
        assert.throws(observeDirect, /invalid ledger role/);
        assert.ok(result.problems.includes('担当記録が不正'));
      } else {
        assert.equal(projectLedger(work).attempts[0].role, 'worker');
        assert.equal(observeSaved().works.length, 1);
        assert.equal(observeDirect().works.length, 1);
        if (field.agent) assert.match(result.problems.join(' '), /harness-qa の有効な独立証拠なし/);
        else {
          assert.equal(result.status, ready);
          reserve(work, next, 3);
        }
      }
    }
  }
});

test('保存後に依存が欠けた最新試行は完了に数えない', () => {
  const input = evidence();
  reserve(input.work, { id: 'dev', role: 'worker', agent: 'dev' }, 1);
  settle(input.work, 'dev', 'completed', 2);
  const trial = input.work.attempts[0];
  assert.equal(finish(input).status, ready);
  for (const dependsOn of [undefined, null, 'old', Array(1), ['missing']]) {
    trial.dependsOn = dependsOn;
    assert.ok(finish(input).problems.includes('未完了の担当または古い依存あり'));
    assert.throws(() => reserve(input.work,
      { id: 'follow', role: 'explorer', agent: 'reader', dependsOn: ['dev'] }, 3), /dependency not completed/);
    assert.ok(!Object.hasOwn(projectLedger(input.work).attempts[0], 'dependsOn'));
  }
});

test('新規の方式を省略した場合は担当の両方が揃って初めて4経路で完了する', () => {
  const work = newWork('release', {}, 0);
  assert.equal(work.reviewMode, 'four-source');
  const input = { ...evidence(work), roles: [] };
  assert.equal(finish(input).status, blocked);
  input.roles.push(completedRole(input, 'harness-qa', 'qa', 'qa-report'));
  assert.equal(finish(input).status, blocked);
  input.roles.push(completedRole(input, 'harness-reviewer', 'reviewer', 'reviewer-report'));
  const result = finish(input);
  assert.equal(result.status, ready);
  assert.deepEqual(result.findingSummary.bySource, {
    'harness-qa': 0, 'harness-reviewer': 0, 'local-review': 0, 'cloud-review': 0
  });
});

test('予算に null を渡した場合は従来どおり予算省略と同じ', () => {
  assert.deepEqual(newWork('release', null, 0), newWork('release', {}, 0));
  assert.deepEqual(newWork('release', null, 0).budget, { parallel: 2 });
});

test('作成・読込・更新から直接利用するときも途中の方式変更を拒否する', t => {
  const dir = ledgerDirectory(t, 'mode-at-use-');
  const created = newWork('release', { reviewMode: 'four-source' }, 0);
  const updated = updateLedger(dir, () => structuredClone(created));
  const legacy = { ...created };
  delete legacy.reviewMode;
  const archive = join(dir, 'old');
  updateLedger(archive, () => legacy);
  for (const work of [created, updated, readLedger(dir), readLedger(archive)]) {
    work.reviewMode = 'two-source';
    assert.equal(finish(evidence(work)).status, blocked);
    assert.throws(() => reserve(work, { id: 'write', role: 'parent', agent: 'lead' }, 1), /review mode/);
  }
  const current = newWork('release', { reviewMode: 'two-source' }, 0);
  assert.equal(finish(evidence(current)).status, ready);
  delete current.reviewMode;
  assert.throws(() => reserve(current, { id: 'qa', role: 'harness-qa', agent: 'qa', targetId }, 1), /review mode/);
});

test('旧台帳と4経路の担当欠落を救済せず、不明な方式や役の混在も止める', () => {
  const work = { ...newWork('release', { reviewMode: 'four-source' }, 0) };
  assert.equal(work.reviewMode, 'four-source');
  const input = { ...evidence(work), roles: [] };
  assert.equal(finish(input).status, blocked);
  delete work.reviewMode;
  assert.equal(finish(input).status, blocked);
  assert.ok(!Object.hasOwn(work, 'reviewMode'));
  for (const reviewMode of [null, '', 'two', undefined]) {
    assert.throws(() => newWork('release', { reviewMode }), /review mode/);
    assert.equal(finish({ ...input, work: { ...work, reviewMode } }).status, blocked);
  }
  const mixed = evidence();
  mixed.roles = [{ role: 'harness-qa' }];
  assert.equal(finish(mixed).status, blocked);
  reserve(work, { id: 'qa', role: 'harness-qa', agent: 'qa', targetId }, 1);
  settle(work, 'qa', 'completed', 2);
  mixed.work.attempts = work.attempts;
  assert.equal(finish(mixed).status, blocked);
});

test('2経路の台帳は予約時も再読込後の終了時も親・実装・調査だけを認める', t => {
  const dir = ledgerDirectory(t, 'allowed-roles-');
  const input = evidence();
  for (const role of ['parent', 'worker', 'explorer']) {
    reserve(input.work, { id: role, agent: role, role }, 1);
    settle(input.work, role, 'completed', 2);
  }
  updateLedger(dir, () => input.work);
  assert.equal(finish(evidence(readLedger(dir))).status, ready);
  const add = (work, role) => reserve(work, { id: 'other', role, task: 'other', agent: 'extra', targetId }, 3);
  for (const role of ['harness-qaa', 'harness-qa', 'harness-reviewer', 'local-review', 'cloud-review', null]) {
    // 既に破損した台帳を再現する。通常の保存では回収済みの役を変更できない。
    const damaged = structuredClone(input.work);
    damaged.attempts[0].role = role;
    writeFileSync(join(dir, 'work.json'), JSON.stringify(damaged));
    const saved = readLedger(dir);
    const result = finish(evidence(saved));
    assert.equal(result.status, blocked, role);
    assert.equal(result.findingSummary.outcome, 'blocked');
    assert.throws(() => add(saved, 'worker'), /review mode/);
    assert.throws(() => add(input.work, role), /review mode/);
  }
});

test('同じ仕事の保存では未記録と明示した4経路を相互変換しない', t => {
  const dir = ledgerDirectory(t, 'archived-work-');
  for (const recorded of [false, true]) {
    const location = join(dir, recorded ? 'explicit' : 'old');
    const initial = { ...newWork('release', { reviewMode: 'four-source' }, 0) };
    if (!recorded) delete initial.reviewMode;
    updateLedger(location, () => initial);
    for (const invalid of [false, { ...initial, toJSON: () => 1 }]) {
      assert.throws(() => updateLedger(location, () => invalid));
      assert.deepEqual(readLedger(location), initial);
    }
    assert.throws(() => updateLedger(location, work => {
      if (recorded) delete work.reviewMode;
      else work.reviewMode = 'four-source';
      return work;
    }), /review mode/);
    assert.deepEqual(readLedger(location), initial);
    updateLedger(location, work => {
      reserve(work, { id: 'dev', role: 'parent', agent: 'lead' }, 1);
      return work;
    });
    assert.equal(Object.hasOwn(readLedger(location), 'reviewMode'), recorded);
  }
});

function fourSourceEvidence() {
  // 旧形式や不整合も含め、保管された入力を再現する。
  const work = { ...newWork('release', { reviewMode: 'four-source' }, 0) };
  const input = evidence(work);
  input.roles = ['harness-qa', 'harness-reviewer'].map(role => completedRole(input, role, role, role));
  return input;
}

test('0件でも2経路の原本の参照を当時の仕事と対象に結び、4経路の保存形式を保つ', () => {
  const input = evidence(newWork('release', { reviewMode: 'two-source' }, 7));
  const saved = finish(input);
  input.reviews.local.rawRef = 'later';
  assert.equal(saved.findingSummary.outcome, 'zero');
  assert.deepEqual(saved.findingSummary.sourceRefs, {
    workId: 'release', start: 7, targetId, head, local: 'local-report', cloud: 'cloud-report'
  });
  const earlier = fourSourceEvidence();
  for (const work of [earlier.work, { ...earlier.work }]) {
    if (work !== earlier.work) delete work.reviewMode;
    const result = finish({ ...earlier, work });
    assert.equal(result.status, ready);
    assert.equal(Object.hasOwn(result.findingSummary, 'sourceRefs'), false);
  }
});

test('同じ参照でも二つの原文を読んだ重複と、読めなかった報告を区別する', () => {
  const input = evidence();
  const { local, cloud } = input.reviews;
  cloud.rawRef = local.rawRef;
  const shared = finish(input);
  assert.equal(shared.status, blocked);
  assert.equal(shared.findingSummary.sourceRefs.duplicate, true);
  assert.deepEqual(shared.findingSummary.bySource, { 'local-review': null, 'cloud-review': null });
  cloud.readOk = false;
  input.outstanding = shared.problems;
  const unread = finish(input);
  assert.equal(unread.status, blocked);
  assert.equal(unread.findingSummary.sourceRefs.duplicate, false);
  assert.equal(unread.findingSummary.bySource['local-review'], 0);
  assert.equal(unread.findingSummary.sourceStatus['cloud-review'], 'unavailable');
  delete input.reviews.cloud;
  const absent = finish(input).findingSummary;
  assert.equal(absent.sourceRefs.cloud, null);
  assert.equal(Object.hasOwn(absent.sourceRefs, 'duplicate'), false);
  assert.equal(absent.sourceStatus['cloud-review'], 'not-run');
});

test('未確定の報告先は原入力に残し、確定した原文の対応には使わない', () => {
  for (const value of [undefined, null, '', head.slice(0, 7), 'g'.repeat(40)]) {
    const input = evidence();
    input.reviews.head = value;
    const { status, findingSummary } = finish(input);
    assert.equal(status, blocked);
    assert.equal(findingSummary.head, value);
    assert.equal(findingSummary.sourceRefs.head, null);
    assert.equal(findingSummary.bySource['cloud-review'], null);
    assert.equal(findingSummary.bySource['local-review'], 0);
  }
});

test('開始時刻を欠く台帳を再読込しても2経路の0件を確定しない', t => {
  const dir = ledgerDirectory(t, 'review-mode-');
  const input = evidence();
  delete input.work.start;
  updateLedger(dir, () => input.work);
  const work = readLedger(dir);
  for (const start of [undefined, null, -1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    const result = finish(evidence(start === undefined ? work : { ...work, start }));
    assert.equal(result.status, blocked);
    assert.equal(result.findingSummary.outcome, 'blocked');
    assert.equal(JSON.parse(JSON.stringify(result)).findingSummary.sourceRefs.start, null);
  }
  const zero = finish(evidence({ ...work, start: 0 }));
  assert.equal(zero.status, ready);
  assert.equal(zero.findingSummary.sourceRefs.start, 0);
});

test('2経路は負の開始時刻を作成・予約・投影で拒否し、旧4経路の扱いを保つ', () => {
  const make = start => newWork('release', { reviewMode: 'two-source' }, start);
  const startTrial = work => reserve(work, { id: 'edit', agent: 'lead', role: 'parent' }, 0);
  assert.throws(() => make(-1), /invalid/);
  const work = make(0);
  work.start = -1;
  assert.throws(() => startTrial(work), /invalid/);
  assert.throws(() => projectLedger(work), /invalid/);
  assert.deepEqual(work.attempts, []);
  work.start = 0;
  startTrial(work);
  assert.equal(projectLedger(work).start, 0);
  const old = newWork('release', { reviewMode: 'four-source' }, -1);
  startTrial(old);
  assert.equal(projectLedger(old).start, -1);
});

test('4経路では試行・応答の有無と帰属を両側から照合する', () => {
  for (const [description, change, expected] of [
    ['全体検査', () => {}, 'complete'],
    ['試行も応答もない', e => { e.work.attempts.shift(); e.roles.shift(); }, 'not-run'],
    ['試行だけ', e => e.roles.shift(), 'unavailable'],
    ['応答だけ', e => e.work.attempts.shift(), 'unavailable'],
    ['担当違い', e => { e.roles[0].agent = 'other'; }, 'unavailable'],
    ['別の応答も届いた', e => e.roles.push({ ...e.roles[0], attemptId: 'unknown' }), 'unavailable'],
    ['別の応答を先に受信', e => e.roles.unshift({ ...e.roles[0], workId: 'other' }), 'unavailable'],
    ['同じ応答を二重提出', e => e.roles.push(e.roles[0]), 'incomplete']
  ]) {
    const input = fourSourceEvidence();
    change(input);
    const { status, findingSummary: summary } = finish(input);
    assert.equal(status, expected === 'complete' ? ready : blocked, description);
    assert.equal(summary.sourceStatus['harness-qa'], expected, description);
    assert.equal(summary.bySource['harness-qa'], expected === 'complete' ? 0 : null, description);
    assert.equal(summary.sourceStatus['harness-reviewer'], 'complete', description);
  }
});

test('全体検査と追加検査の取得失敗・転記不足は予約順にも応答順にもよらない', () => {
  const input = fourSourceEvidence();
  const role = 'harness-qa';
  reserve(input.work, { id: 'extra', agent: 'extra', task: 'csv', role, targetId }, 3);
  settle(input.work, 'extra', 'completed', 4);
  const extra = { ...input.roles[0], agent: 'extra', attemptId: 'extra', rawRef: 'extra' };
  input.roles.push(extra);
  assert.equal(finish(input).status, ready);
  extra.count = 1;
  assert.equal(finish(input).findingSummary.sourceStatus[role], 'incomplete');
  input.roles[0].readOk = false;
  for (const attempts of [input.work.attempts, input.work.attempts.toReversed()]) {
    for (const roles of [input.roles, input.roles.toReversed()]) {
      const result = finish({ ...input, work: { ...input.work, attempts }, roles });
      assert.equal(result.status, blocked);
      assert.equal(result.findingSummary.sourceStatus[role], 'unavailable');
      assert.equal(result.findingSummary.bySource[role], null);
    }
  }
});

test('取得失敗は試行か応答のどちらかで判明する経路に残し、実施済みで上書きしない', () => {
  const input = fourSourceEvidence();
  const [qa, reviewer] = input.roles;
  for (const [attemptId, role, failed] of [
    [qa.attemptId, undefined, [qa.role]], [undefined, reviewer.role, [reviewer.role]],
    [qa.attemptId, qa.role, [qa.role]], [reviewer.attemptId, qa.role, [qa.role, reviewer.role]],
    [undefined, undefined, []]
  ]) {
    const missing = { attemptId, role, readOk: false };
    for (const roles of [[missing, qa, reviewer], [reviewer, qa, missing]]) {
      const { status, findingSummary: summary } = finish({ ...input, roles });
      assert.equal(status, blocked);
      for (const reply of input.roles) {
        const unavailable = failed.includes(reply.role);
        assert.equal(summary.sourceStatus[reply.role], unavailable ? 'unavailable' : 'complete');
        assert.equal(summary.bySource[reply.role], unavailable ? null : 0);
      }
    }
  }
});

test('試行IDが重複した台帳は保留し、帰属できる両方の所見を元の参照で持ち越す', () => {
  const input = fourSourceEvidence();
  for (const attempt of input.work.attempts) attempt.id = 'collision';
  for (const reply of input.roles) {
    reply.attemptId = 'collision';
    reply.count = 1;
    reply.findings = [{ severity: 'major', cause: reply.role, location: reply.role, condition: 'import' }];
  }
  for (const recorded of [true, false]) {
    if (!recorded) delete input.work.reviewMode;
    for (const attempts of [input.work.attempts, input.work.attempts.toReversed()]) {
      for (const roles of [input.roles, input.roles.toReversed()]) {
        const result = finish({ ...input, work: { ...input.work, attempts }, roles });
        assert.equal(result.status, blocked);
        assert.ok(result.problems.includes('担当記録が不正'));
        const refs = result.findingSummary.carryForward;
        assert.deepEqual(refs.map(f => [f.source, f.attemptId, f.rawRef, f.number]).sort(), [
          ['harness-qa', 'collision', 'harness-qa', 1],
          ['harness-reviewer', 'collision', 'harness-reviewer', 1]
        ]);
      }
    }
  }
});

test('2経路への誤混入では原所見を持ち越すが、対象外の検査実績にはしない', () => {
  for (const [id, target] of [['qa', targetId], ['qa.1', targetId], ['qa', 'broken'], ['', null]]) {
    const input = fourSourceEvidence();
    input.work.reviewMode = 'two-source';
    Object.assign(input.work.attempts[0], { id, targetId: target });
    Object.assign(input.roles[0], { attemptId: id, targetId: target });
    for (const reply of input.roles) {
      reply.count = 1;
      reply.findings = [{ severity: 'major', cause: 'import', location: reply.role, condition: 'replay' }];
    }
    const expected = input.roles.map(r => ({ source: r.role, workId: 'release', targetId: r.targetId,
      attemptId: r.attemptId, rawRef: r.rawRef, number: 1, ...r.findings[0] }));
    let current = input;
    for (let i = 0; i < 3; i++) {
      const { status, findingSummary } = finish(current);
      assert.equal(status, blocked);
      const { bySource, sourceStatus, unresolved, carryForward } = findingSummary;
      assert.deepEqual(bySource, { 'local-review': 0, 'cloud-review': 0 });
      for (const r of input.roles) assert.equal(sourceStatus[r.role], 'not-applicable');
      assert.deepEqual(unresolved, expected);
      assert.deepEqual(carryForward, expected);
      current = evidence();
      current.reviews.previous = JSON.parse(JSON.stringify(carryForward));
      if (i === 1) current.findingDispositions = expected.map(finding => {
        const d = { ...rationale, finding, status: 'non-blocking', action: 'refute',
          established: false, requiresFix: false, verifiedTargetId: targetId };
        return { ...d, confirmation: parentRecord(d) };
      });
    }
    input.roles[0].workId = 'unrelated';
    assert.deepEqual(finish(input).findingSummary.carryForward.map(f => f.source), ['harness-reviewer']);
  }
  assert.equal(finish(evidence()).status, ready);
});

test('台帳の方式の書き換えを検出したときも、復旧まで元の方式で原文と実績範囲を保つ', t => {
  const dir = ledgerDirectory(t, 'original-mode-');
  const mixed = fourSourceEvidence();
  mixed.work.reviewMode = 'two-source';
  const qa = mixed.roles[0];
  qa.count = 1;
  qa.findings = [{ severity: 'major', cause: 'import', location: 'column', condition: 'replay' }];
  const prior = finish(mixed).findingSummary.carryForward;
  assert.deepEqual(prior, [{ source: qa.role, workId: 'release', targetId, attemptId: qa.attemptId,
    rawRef: qa.rawRef, number: 1, ...qa.findings[0] }]);
  const created = evidence().work;
  const saved = updateLedger(dir, () => structuredClone(created));
  const unknown = evidence({ ...created, reviewMode: 'unsupported' });
  unknown.reviews.previous = prior;
  const mismatch = finish(unknown);
  assert.equal(mismatch.status, blocked);
  assert.equal(mismatch.findingSummary.reviewMode, null);
  assert.deepEqual(mismatch.findingSummary.carryForward, prior);
  for (const work of [created, saved, readLedger(dir)]) {
    const current = evidence(work);
    current.reviews.previous = prior;
    for (const value of ['four-source', null, undefined]) {
      if (value === undefined) delete work.reviewMode;
      else work.reviewMode = value;
      const pending = finish(current);
      assert.ok(pending.problems.includes('仕事のレビュー方式が不正'));
      assert.equal(pending.status, blocked);
      assert.equal(finish(evidence(work)).status, blocked);
      assert.deepEqual(pending.findingSummary.carryForward, prior);
      assert.equal(pending.findingSummary.reviewMode, 'two-source');
      assert.deepEqual(pending.findingSummary.bySource, { 'local-review': 0, 'cloud-review': 0 });
      current.reviews.previous = JSON.parse(JSON.stringify(pending.findingSummary.carryForward));
      work.reviewMode = 'two-source';
      assert.deepEqual(finish(current).findingSummary.unresolved, prior);
    }
    assert.equal(finish(evidence(work)).status, ready);
  }
  for (const marked of [true, false]) {
    const old = fourSourceEvidence();
    if (!marked) delete old.work.reviewMode;
    const copy = join(dir, String(marked));
    updateLedger(copy, () => old.work);
    old.work = readLedger(copy);
    const clean = finish(old);
    assert.equal(clean.status, ready);
    old.work.reviewMode = 'two-source';
    const pending = finish(old);
    assert.equal(pending.status, blocked);
    assert.deepEqual(pending.findingSummary, { ...clean.findingSummary, outcome: 'blocked' });
    if (marked) old.work.reviewMode = 'four-source';
    else delete old.work.reviewMode;
    assert.deepEqual(finish(old), clean);
  }
});

test('最新試行が正常でも過去の応答を混ぜれば保留し、古い所見を失わない', () => {
  const input = fourSourceEvidence();
  const qa = input.roles[0];
  const old = { ...input.work.attempts[0], id: 'previous', agent: 'past' };
  input.work.attempts.unshift(old);
  assert.equal(finish(input).status, ready);
  input.roles.push({ ...qa, attemptId: old.id, agent: old.agent, rawRef: 'earlier', count: 1,
    findings: [{ severity: 'major', cause: 'stale', location: 'column', condition: 'import' }] });
  for (const recorded of [true, false]) {
    if (!recorded) delete input.work.reviewMode;
    const result = finish(input);
    assert.equal(result.status, blocked);
    assert.deepEqual(result.findingSummary.carryForward.map(f => [f.attemptId, f.rawRef]), [['previous', 'earlier']]);
  }
});

test('方式未記録の旧結果は再照合しても再掲のまま。後続の保留が残る', () => {
  const input = fourSourceEvidence();
  const { work } = input;
  delete work.reviewMode;
  const archived = {
    total: 0, nonBlocking: 0, deferred: 0, accepted: 0, head,
    bySource: { 'harness-qa': 0, 'harness-reviewer': 0, 'local-review': 0, 'cloud-review': 0 },
    items: [], fixed: 0, unresolved: [], carryForward: [], outcome: 'zero'
  };
  const oldInput = structuredClone(input);
  oldInput.reviews.local.effort = 'high';
  const oldRecord = { input: oldInput, result: { findingSummary: archived } };
  assert.equal(reviewObservation('release', work, [oldRecord]).last.outcome, 'zero');
  const saved = { targetId, findingSummary: archived };
  const later = { targetId, findingSummary: { ...archived, outcome: 'blocked' } };
  const replay = { targetId, findingSummary: finish(input).findingSummary };
  assert.deepEqual(replay, saved);
  assert.equal(reviewObservation('release', work, [saved, later, replay]).last.outcome, 'blocked');
});

test('現行の終了判定には全方式で Sol 6.2 Low が必要', () => {
  const legacy = fourSourceEvidence();
  delete legacy.work.reviewMode;
  for (const input of [legacy, fourSourceEvidence(), evidence()]) {
    assert.equal(input.reviews.local.effort, 'low');
    assert.equal(finish(input).status, ready);
    for (const change of [{ effort: 'high' }, { effort: undefined }, { model: 'gpt-6.1-terra' }]) {
      const other = structuredClone(input);
      Object.assign(other.reviews.local, change);
      const result = finish(other);
      assert.equal(result.status, blocked);
      if (other.work.reviewMode === 'two-source') {
        assert.equal(result.findingSummary.sourceStatus['local-review'], 'incomplete');
      }
    }
  }
});

test('未実施、原文の取得失敗、不完全な検査、実施済み0件を区別する', () => {
  const input = evidence();
  delete input.reviews.cloud;
  input.reviews.local.readOk = false;
  const { findingSummary: pending, status } = finish(input);
  assert.equal(status, blocked);
  assert.equal(pending.sourceStatus['cloud-review'], 'not-run');
  assert.equal(pending.sourceStatus['local-review'], 'unavailable');
  assert.deepEqual(pending.bySource, { 'local-review': null, 'cloud-review': null });
  input.reviews.local.readOk = true;
  input.reviews.local.fullInput = false;
  assert.equal(finish(input).findingSummary.sourceStatus['local-review'], 'incomplete');
});

test('2経路でも検査、最新対象、処置、未回収を省略できない', () => {
  const cases = [
    e => { delete e.reviews; }, e => { delete e.reviews.local; }, e => { delete e.reviews.cloud; },
    e => { delete e.reviews.previous; }, e => { delete e.findingDispositions; },
    e => { e.tests[0].exit = 1; }, e => { e.reviews.local.count = 1; },
    e => { e.reviews.local.exit = 1; },
    e => { e.reviews.local.targetId = '3'.repeat(64); }, e => { e.reviews.cloud.thorough = false; },
    e => { e.reviews.cloud.head = 'a'.repeat(40); }, e => { e.reviews.ci.passed = false; },
    e => { e.reviews.mapping.targetId = 'c'.repeat(64); }, e => { e.outstanding = ['unverified']; },
    e => reserve(e.work, { id: 'investigation', role: 'explorer', agent: 'helper' }, 1)
  ];
  for (const change of cases) {
    const input = evidence();
    change(input);
    const result = finish(input);
    assert.equal(result.status, blocked, String(change));
    assert.equal(result.findingSummary.outcome, 'blocked', String(change));
  }
});

function reportedPair(severity) {
  const input = evidence();
  for (const report of [input.reviews.local, input.reviews.cloud]) {
    report.findings.push({ cause: 'optional-column', severity });
    report.count = 1;
  }
  return input;
}

function pairRefs(severity) {
  const common = { workId: 'release', targetId, number: 1, severity, cause: 'optional-column' };
  const local = { ...common, source: 'local-review', rawRef: 'local-report' };
  const cloud = { ...common, source: 'cloud-review', rawRef: 'cloud-report', head };
  return { local, cloud };
}

function assertPair(result, local, cloud, localAction, cloudAction) {
  const { items } = result.findingSummary;
  assert.equal(items.length, 2);
  for (const [ref, action] of [[local, localAction], [cloud, cloudAction]]) {
    const item = items.find(row => row.finding.source === ref.source);
    assert.deepEqual(item?.finding, ref);
    assert.equal(item.action, action);
    assert.equal(item.resolved, action !== null);
    assert.equal(item.carried, false);
  }
}

function parentRecord(decision, originalDecision) {
  return {
    kind: 'parent', decision: structuredClone(decision), targetId, head,
    localRef: 'local-report', cloudRef: 'cloud-report', evidence: 'case-results',
    experiment: 'one required column succeeds', control: 'no required column fails',
    ...(originalDecision && { originalDecision: structuredClone(originalDecision) })
  };
}

const rationale = {
  requirement: 'Only the name column is required', condition: 'Import with no note column',
  impact: 'No loss of required data', remainingImpact: 'No note to display',
  decidedBy: 'lead', evidence: 'import-contract'
};

test('重大所見を退けるときは親の実験・正常対照と両原文、重複先まで同じ判断を照合する', () => {
  const input = reportedPair('P2');
  const { local, cloud } = pairRefs('P2');
  const pending = finish(input);
  assert.equal(pending.status, blocked);
  assertPair(pending, local, cloud, null, null);
  const first = { ...rationale, finding: local, status: 'non-blocking', action: 'refute',
    established: false, requiresFix: false };
  const second = { ...first, finding: cloud, action: 'duplicate', duplicateOf: local };
  input.findingDispositions = [
    { ...first, confirmation: parentRecord(first) },
    { ...second, confirmation: parentRecord(second, first) }
  ];
  const result = finish(input);
  assert.equal(result.status, ready);
  assert.equal(result.findingSummary.outcome, 'justified');
  assert.equal(result.findingSummary.nonBlocking, 2);
  assertPair(result, local, cloud, 'refute', 'duplicate');
  assert.deepEqual(result.findingSummary.items.find(item => item.finding.source === 'cloud-review').duplicateOf, local);
  for (const change of [
    c => { delete c.experiment; }, c => { c.control = ' '; }, c => { c.evidence = 'local-report'; },
    c => { c.targetId = '0'.repeat(64); }, c => { c.head = '0'.repeat(40); },
    c => { c.localRef = 'other'; }, c => { c.cloudRef = 'other'; },
    c => { c.decision.condition = 'other'; }, c => { c.originalDecision.impact = 'other'; }
  ]) {
    const copy = structuredClone(input);
    change(copy.findingDispositions[1].confirmation);
    assert.equal(finish(copy).status, blocked, String(change));
  }
  delete input.findingDispositions[0].confirmation;
  assert.equal(finish(input).status, blocked);
});

test('重大所見を修正したときは両原文と別対象での修正証拠を必須とする', () => {
  const input = evidence();
  const old = { source: 'local-review', workId: input.work.workId, targetId: '5'.repeat(64),
    rawRef: 'old-local', number: 1, severity: 'P2', cause: 'lost-column' };
  input.reviews.previous = [old];
  const decision = { finding: old, action: 'fix', status: 'fixed', established: true,
    requiresFix: true, requirement: 'Name must be saved', condition: 'Valid input',
    impact: 'Name was lost', evidence: 'Regression now preserves name', verifiedTargetId: targetId,
    remainingImpact: 'No known loss on import', decidedBy: 'lead' };
  const confirmation = { ...parentRecord(decision), experiment: 'Name survives save and reload',
    control: 'Empty name is still rejected' };
  input.findingDispositions = [{ ...decision, confirmation }];
  assert.equal(finish(input).status, ready);
  input.findingDispositions = [decision];
  assert.equal(finish(input).status, blocked);
  input.findingDispositions = [{ ...decision, confirmation }];
  for (const change of [
    e => { delete e.reviews.cloud; }, e => { delete e.reviews.local.rawRef; },
    e => { e.reviews.cloud.rawRef = 'unseen-cloud'; }, e => { e.reviews.local.rawRef = 'unseen-local'; },
    e => { delete e.findingDispositions[0].evidence; },
    e => { e.findingDispositions[0].verifiedTargetId = old.targetId; },
    e => { e.reviews.previous[0].targetId = targetId; }
  ]) {
    const copy = structuredClone(input);
    change(copy);
    // Keep the follow-up consistent with the decision to exercise the other validation checks.
    const { confirmation: followUp, ...changedDecision } = copy.findingDispositions[0];
    followUp.decision = structuredClone(changedDecision);
    const result = finish(copy);
    assert.equal(result.status, blocked, String(change));
    assert.equal(result.findingSummary.carryForward.length, 1, String(change));
  }
});

test('同じ第1所見でも持ち越しの修正と今回の見送りを原文ごとに照合する', () => {
  const input = evidence();
  const old = { ...pairRefs('P2').local, targetId: '5'.repeat(64), rawRef: 'old-local', cause: 'lost-name' };
  input.reviews.previous = [old];
  const current = pairRefs('P2').local;
  Object.assign(input.reviews.local, { count: 1, findings: [{ severity: 'P2', cause: current.cause }] });
  const fix = { ...rationale, finding: old, action: 'fix', status: 'fixed', established: true,
    requiresFix: true, verifiedTargetId: targetId, condition: 'Valid name', impact: 'Name lost',
    remainingImpact: 'Name retained', evidence: 'Import and reload' };
  const defer = { ...rationale, finding: current, action: 'defer', status: 'non-blocking',
    established: true, requiresFix: false };
  const saved = [
    { ...fix, confirmation: { ...parentRecord(fix), experiment: 'Name retained after reload' } },
    { ...defer, confirmation: parentRecord(defer) }
  ];
  for (const findingDispositions of [saved, saved.toReversed()]) {
    const result = finish({ ...input, findingDispositions });
    assert.equal(result.status, ready);
    const { items } = result.findingSummary;
    assert.equal(items.length, 2);
    for (const [ref, action] of [[old, 'fix'], [current, 'defer']]) {
      const item = items.find(row => row.finding.rawRef === ref.rawRef);
      assert.deepEqual(item.finding, ref);
      assert.equal(item.action, action);
    }
  }
  const swapped = structuredClone(saved);
  [swapped[0].condition, swapped[1].condition] = [swapped[1].condition, swapped[0].condition];
  assert.equal(finish({ ...input, findingDispositions: swapped }).status, blocked);
});

test('軽微な受容にも根拠が必要。見送りと分けて保存し、別版で修正を確認する', () => {
  const input = reportedPair('P3');
  const { local, cloud } = pairRefs('P3');
  const pending = finish(input);
  assert.equal(pending.status, blocked);
  assertPair(pending, local, cloud, null, null);
  const accept = { ...rationale, finding: local, status: 'non-blocking', action: 'accept',
    established: true, requiresFix: false };
  const defer = { ...accept, finding: cloud, action: 'defer' };
  input.findingDispositions = [accept, defer];
  assert.equal(finish(input).status, blocked);
  accept.confirmation = parentRecord(accept);
  const result = finish(input);
  assert.equal(result.status, ready);
  assert.equal(result.findingSummary.accepted, 1);
  assert.equal(result.findingSummary.deferred, 1);
  assertPair(result, local, cloud, 'accept', 'defer');
  assert.deepEqual(result.findingSummary.carryForward, [local]);
  defer.requiresFix = true;
  assert.equal(finish(input).status, blocked);

  const nextId = '3'.repeat(64);
  const next = evidence(input.work, { target: nextId, localRef: 'new-local' });
  next.reviews.previous = result.findingSummary.carryForward;
  assert.equal(finish(next).status, blocked);
  const repair = { ...rationale, finding: local, verifiedTargetId: nextId,
    action: 'fix', status: 'fixed', established: true };
  for (const requiresFix of [false, true]) {
    next.findingDispositions = [{ ...repair, requiresFix }];
    const { status, findingSummary } = finish(next);
    assert.equal(status, ready);
    assert.equal(findingSummary.fixed, 1);
    assert.equal(findingSummary.items.length, 1);
    assert.deepEqual(findingSummary.items[0].finding, local);
    assert.equal(findingSummary.items[0].carried, true);
    assert.equal(findingSummary.items[0].action, 'fix');
    assert.equal(findingSummary.items[0].resolved, true);
    assert.equal(findingSummary.items[0].requiresFix, requiresFix);
    assert.deepEqual(findingSummary.carryForward, []);
  }
  for (const invalid of [repair, { ...repair, requiresFix: 0 },
    { ...repair, established: undefined, requiresFix: true },
    { ...repair, established: false, requiresFix: false },
    { ...repair, verifiedTargetId: targetId, requiresFix: false }]) {
    assert.equal(finish({ ...next, findingDispositions: [invalid] }).status, blocked);
  }
});

test('別作業の失敗を保存時の作業名欠落や文字列への変換で消さない', () => {
  for (const input of [evidence(), fourSourceEvidence()]) {
    const { work } = input;
    function survey(id, task, state, retry = {}) {
      reserve(work, { id, task, role: 'explorer', agent: id, ...retry }, 3);
      settle(work, id, state, 4);
    }
    survey('first', 'one', 'failed');
    survey('other', 'undefined', 'completed');
    assert.equal(finish(input).status, blocked);
    for (const tasks of [[undefined, undefined], [undefined, 'undefined'], ['', ''], [null, null],
      [['undefined'], 'undefined'], [{ toString: 0 }, 'undefined']]) {
      const copy = structuredClone(work);
      copy.attempts.at(-2).task = tasks[0];
      copy.attempts.at(-1).task = tasks[1];
      const saved = JSON.parse(JSON.stringify(copy));
      const result = finish({ ...input, work: saved });
      assert.equal(result.status, blocked);
      assert.ok(result.problems.includes('担当記録が不正'));
      assert.equal(result.findingSummary.outcome, 'blocked');
      assert.throws(() => reserve(saved, { id: 'next', role: 'explorer', agent: 'next' }, 5));
    }
    survey('retry', 'one', 'completed', { kind: 'fix', progress: '3'.repeat(64) });
    assert.equal(finish(input).status, ready);
    assert.ok(projectLedger(work).attempts.every(a => !Object.hasOwn(a, 'task')));
  }
});

test('作業名が壊れた検査も応答を照合して重大所見を残す', () => {
  const input = fourSourceEvidence();
  const [qa] = input.roles;
  qa.count = 1;
  qa.findings = [{ severity: 'major', cause: 'import', location: 'field', condition: 'empty' }];
  input.work.attempts[0].task = { toString: 0 };
  const result = finish(input);
  assert.ok(result.problems.includes('担当記録が不正'));
  assert.equal(result.findingSummary.carryForward[0].rawRef, qa.rawRef);
  delete input.work.reviewMode;
  delete input.reviews;
  delete input.findingDispositions;
  assert.ok(finish(input).problems.includes('重大所見 1 件'));
  // 同一担当の兼任は独立検査にならないが、先着順で所見が消えてはならない。
  delete input.work.attempts[0].task;
  input.work.attempts[1].agent = input.roles[1].agent = qa.agent;
  for (const attempts of [input.work.attempts, [...input.work.attempts].reverse()]) {
    const { problems } = finish({ ...input, work: { ...input.work, attempts } });
    assert.ok(problems.includes('重大所見 1 件'));
    assert.ok(problems.includes('harness-reviewer の有効な独立証拠なし'));
  }
  qa.incomplete = true;
  assert.ok(!finish(input).problems.includes('重大所見 1 件'));
});

test('作業名が残る旧形式では兼任の検査を従来どおり予約順に集計する', () => {
  const input = fourSourceEvidence();
  delete input.work.reviewMode;
  delete input.reviews;
  delete input.findingDispositions;
  const [qa, reviewer] = input.roles;
  qa.count = 1;
  qa.findings = [{ severity: 'major', cause: 'import', location: 'field', condition: 'empty' }];
  input.work.attempts[1].agent = reviewer.agent = qa.agent;
  assert.ok(finish(input).problems.includes('重大所見 1 件'));
  input.work.attempts.reverse();
  const { problems } = finish(input);
  assert.ok(problems.includes('harness-qa の有効な独立証拠なし'));
  assert.ok(!problems.includes('重大所見 1 件'));
});
