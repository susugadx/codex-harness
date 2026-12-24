import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../scripts/lib/target.mjs';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { type Turn, type Job, type Selection, type Version, storedJob, project, workId, targetId, prior, role, trial, saved, job,
  projectWork, batch, token, evidence, source, review } from './helpers/work-evidence-fixture.mts';

test('parent containment and conflicting exclusive claims stay with the existing meter', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [trial, { ...trial, id: 'lead', role: 'parent' }] },
    attempts: [{ id: 'qa', parent: 'lead' }] };
  const data = evidence();
  const receipt = { workId, targetId, session: saved.session, turn: 'lead-turn', attemptId: 'lead',
    records: [token('lead-turn')], scope: 'inclusive', complete: true };
  const observe = () => observeWorkRecords(batch(projectWork({ ...data, responses: [receipt] }, original).job));
  assert.equal(observe().usage.total, null);
  assert.equal(observe().usage.observed?.total, 24);
  receipt.scope = 'exclusive';
  assert.equal(observe().usage.observed, null);
  receipt.targetId = prior;
  assert.throws(observe, /conflicting/);
});

test('confirmed legacy target and equivalent saved events survive a JSON round trip', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, targetId: undefined }] },
    attempts: [{ id: trial.id, targetId }] };
  const data = evidence();
  data.versions[0].qa.attemptId = trial.id;
  data.versions[0].local = { ...saved, turn: 'local', exit: 0, started: 10, ended: 40 };
  data.turnUsage.records.push(token('local', 'other'));
  const stored = storedJob(projectWork(data, original).job);
  const rows = stored.attempts?.[0].usage?.rows;
  assert.ok(rows);
  assert.equal(rows.length, 1);
  const counts = rows[0]?.counts;
  assert.ok(counts && counts.input != null);
  delete counts.reasoning;
  const again = projectWork(data, stored).job;
  assert.equal(again.external?.length, 1);
  assert.ok(again.ledger);
  assert.equal(again.ledger.attempts[0].targetId, undefined);
  assert.equal(observeWorkRecords(batch(again)).usage.observed?.total, 48);
  counts.input++;
  const conflict = observeWorkRecords(batch(projectWork(data, stored).job));
  assert.ok(conflict.usage.reasons.includes('conflicting_id'));
  assert.equal(conflict.usage.total, null);
  assert.throws(() => projectWork(data, { ...job, attempts: [{ id: trial.id, targetId: prior }] }), /conflicting/);
});

test('explicit nulls can be filled and a verified model does not require a known effort', () => {
  const data = evidence();
  delete data.versions[0].qa.effort;
  const original = { ...job, acceptedAt: null, acceptedTarget: null, quality: { requiredChecks: null } };
  const entry = projectWork(data, original).job;
  const [work] = observeWorkRecords(batch(entry)).works;
  assert.equal(work.trials[0].model, saved.model);
  assert.equal(work.trials[0].effort, null);
  assert.equal(work.elapsedThroughAcceptanceMs, 87);
  assert.equal(work.evidence.requiredChecks, 'passed');
  assert.throws(() => projectWork(data, { ...original, acceptedTarget: prior }), /conflicting/);
});

test('legacy external id identifies one local turn and unverified settings stay unknown', () => {
  const local: Turn = { ...saved, turn: 'local', exit: 0, started: 10, ended: 40 };
  const entry = { id: 'manual', role: source, targetId, modelEvidence: sha256(local.turn),
    verified: true, model: local.model, speed: 'standard', started: 10, ended: 40, state: 'completed' };
  const old = { ...job, external: [entry], attempts: [{ id: 'qa', speed: 'fast', effort: 'high' }] };
  const selected = evidence();
  selected.versions[0].local = local;
  delete selected.versions[0].qa.effort;
  const { job: current } = projectWork(selected, old);
  assert.deepEqual(current.external?.map(a => a.id), ['manual']);
  const { trials } = observeWorkRecords(batch(current)).works[0];
  assert.equal(trials.find(t => t.role === role)?.speed, null);
  assert.equal(trials.find(t => t.role === role)?.effort, null);
  assert.equal(trials.find(t => t.role === source)?.speed, 'standard');
  assert.equal(old.attempts[0].speed, 'fast');
  assert.throws(() => projectWork(selected, { ...old, external: [entry, { ...entry, id: 'other' }] }), /conflicting/);
  const unknown = { ...old, external: [{ ...entry, modelEvidence: sha256('old') }] };
  assert.throws(() => projectWork(selected, unknown), /conflicting/);
  local.attemptId = 'manual';
  assert.equal(projectWork(selected, unknown).job.external?.length, 1);
  local.attemptId = 'different';
  assert.throws(() => projectWork(selected, old), /conflicting/);
});

test('complementary subcounts reach the meter and conflicting copies are quarantined', () => {
  const data = evidence();
  const stored = projectWork(data).job;
  const rows = stored.attempts?.[0].usage?.rows;
  assert.ok(rows);
  for (const row of rows) {
    assert.ok(row?.counts);
    row.counts.cachedInput = null;
  }
  const report = () => observeWorkRecords(batch(projectWork(data, stored).job)).usage;
  assert.equal(report().observed?.cachedInput, 12);
  assert.equal(report().observed?.total, 24);
  assert.ok(rows[0]?.counts);
  rows[0].counts.cachedInput = 1;
  assert.ok(report().reasons.includes('conflicting_id'));
  assert.equal(report().observed, null);
});

test('mixed batch coverage only counts explicitly confirmed empty turns as zero', () => {
  const data = evidence();
  const local: Turn = { ...saved, turn: 'local', exit: 0, started: 10, ended: 40 };
  data.versions[0].local = local;
  const actual = () => observeWorkRecords(batch(projectWork(data).job)).works[0].trials.find(t => t.role === source);
  assert.equal(actual()?.source, null);
  local.responses = { scope: 'exclusive', complete: true, records: [] };
  assert.equal(actual()?.usage.total?.total, 0);
});

test('old verified model references remain valid for the same trial', () => {
  const old = { ...job, attempts: [{ id: 'qa', verified: true, modelEvidence: sha256('receipt'),
    model: saved.model, speed: 'standard' }] };
  const projected = projectWork(evidence(), old);
  assert.equal(projected.job.attempts?.[0].modelEvidence, sha256('receipt'));
  assert.equal(projected.snapshot.turns[0].key, sha256(saved.turn));
  assert.equal(projected.job.attempts?.[0].speed, 'standard');
  old.attempts[0].model = 'gpt-6.3-astra';
  assert.throws(() => projectWork(evidence(), old), /conflicting/);
});

test('a missing local endpoint does not mask an existing external id conflict', () => {
  const local = { ...saved, attemptId: 'manual', started: 10 };
  const external = [{ id: 'manual', role: 'cloud-review', state: 'running', targetId, started: 10 }];
  assert.throws(() => projectWork({ versions: [{ targetId, local }] }, { ...job, external }), /conflicting/);
});

test('unknown execution settings are not copied into the projected input', () => {
  const data = evidence();
  data.versions[0].qa.effort = 'private-setting';
  data.versions[0].local = { ...saved, turn: 'local', exit: 0, started: 10, ended: 20, model: 'private-model' };
  const projected = projectWork(data);
  assert.doesNotMatch(JSON.stringify(projected), /private-/);
  const { trials } = observeWorkRecords(batch(projected.job)).works[0];
  assert.equal(trials.find(t => t.role === role)?.effort, null);
  assert.equal(trials.find(t => t.role === source)?.model, null);
});

test('direct receipts and version turns share a single trial binding', () => {
  const parent = { ...trial, id: 'lead', role: 'parent' };
  const original = { ...job, ledger: { ...job.ledger, attempts: [trial, parent] } };
  const receipt = (attemptId: string, turn: string, id: string) => ({ attemptId, turn, session: saved.session, targetId, workId,
    records: [token(turn, id)], scope: 'exclusive', complete: true });
  const lead = receipt('lead', 'parent-turn', 'a');
  const qa = receipt('qa', saved.turn, 'b');
  const direct = (responses: Selection['checked']['responses']) => projectWork({ responses }, original);
  assert.equal(observeWorkRecords(batch(direct([lead, qa, lead]).job)).usage.observed?.total, 48);
  assert.throws(() => direct([lead, receipt('qa', lead.turn, 'b')]), /conflicting/);
  assert.throws(() => direct([qa, receipt('qa', 'different', 'b')]), /conflicting/);
  assert.throws(() => projectWork({ ...evidence(), responses: [receipt('lead', saved.turn, 'a')] }, original));
  assert.throws(() => direct([{ ...lead, verified: false }]), /conflicting/);
});

test('an explicit saved attempt can supply a missing target without overriding a known one', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [{ ...trial, targetId: undefined }] } };
  const data = evidence();
  assert.throws(() => projectWork(data, original), /conflicting/);
  data.versions[0].qa.attemptId = 'qa';
  const projected = projectWork(data, original).job;
  assert.equal(projected.attempts?.[0].targetId, targetId);
  assert.equal(original.ledger.attempts[0].targetId, undefined);
  assert.throws(() => projectWork(data, { ...original, attempts: [{ id: 'qa', targetId: prior }] }));
});

test('running external trials require a verified binding and consistent completion', () => {
  const old = { id: 'manual', role: source, targetId, state: 'running', started: 10,
    observedThrough: 20, ended: null, modelEvidence: sha256(saved.turn), verified: false };
  const local: Turn = { ...saved };
  const read = () => projectWork({ versions: [{ targetId, local }] }, { ...job, external: [old] });
  assert.throws(read, /conflicting/);
  local.attemptId = old.id;
  assert.ok(!read().snapshot.issues.includes('external-window-unavailable'));
  assert.equal(read().job.external?.[0].observedThrough, 20);
  local.exit = 0;
  local.ended = 19;
  assert.throws(read);
  local.ended = 30;
  const finished = read().job.external?.[0];
  assert.ok(finished);
  assert.equal(finished.state, 'completed');
  assert.equal(finished.ended, 30);
  assert.equal(old.state, 'running');
  local.started = 11;
  assert.throws(read, /conflicting/);
});

test('incomplete inspection preserves verified usage and repeated copies of the same turn', () => {
  const data = evidence();
  data.versions[0].qa.incomplete = true;
  data.versions.push(structuredClone(data.versions[0]));
  const result = projectWork(data);
  assert.ok(result.snapshot.issues.includes('inspection-incomplete'));
  assert.equal(result.snapshot.formalVersions, 1);
  assert.equal(result.snapshot.turns.length, 1);
  assert.equal(observeWorkRecords(batch(result.job)).usage.observed?.total, 24);
  assert.equal(result.snapshot.review.last, null);
});

test('withholding one origin does not extend the confirmed coverage of unrelated rows', () => {
  const data = evidence();
  data.turnUsage.completeThrough = 25;
  data.versions[0].local = { ...saved, turn: 'local' };
  data.turnUsage.records.push(token('local'), { ...token(saved.turn, 'later'), timestamp: 25 });
  const { job: entry } = projectWork(data);
  assert.equal(entry.attempts?.[0].usage?.completeThrough, 25);
  const report = observeWorkRecords(batch(entry));
  assert.ok(report.usage.reasons.includes('outside_coverage'));
  assert.equal(report.usage.observed, null);
});

test('an unknown local window still binds its known attempt and start', () => {
  const local = { ...saved, attemptId: 'manual', started: 10 };
  const project = (override: Partial<Turn>) => projectWork({ versions: [
    { targetId, local }, { targetId, local: { ...local, ...override } },
  ] });
  assert.equal(project({}).snapshot.turns.length, 1);
  for (const conflict of [{ attemptId: 'other' }, { turn: 'other' }, { started: 11 }, { session: 'other' }, { model: 'gpt-6.2-astra' }])
    assert.throws(() => project(conflict), /conflicting/);
});

test('partial execution settings and open windows still participate in binding checks', () => {
  const local = { ...saved, turn: 'local', attemptId: 'manual', started: 10 };
  const oldModel = { verified: true, model: saved.model, effort: 'high', speed: 'standard' };
  const old = { ...job, attempts: [{ id: 'qa', ...oldModel, modelEvidence: sha256(saved.turn) }],
    external: [{ id: 'manual', role: source, targetId, state: 'running', started: 10,
      ...oldModel, modelEvidence: sha256(local.turn) }] };
  for (const field of [{ model: 'gpt-6.2-astra' }, { model: null, speed: 'fast' }, { model: null, effort: 'medium' }]) {
    for (const version of [{ local: { ...local, ...field } }, { qa: { ...saved, ...field } }])
      assert.throws(() => projectWork({ versions: [{ targetId, ...version }] }, old), /conflicting/);
  }
  const data = evidence();
  data.versions[0].local = local;
  data.responses = [{ ...local, workId, scope: 'exclusive', complete: true, records: [token('local')] }];
  const projected = projectWork(data, old);
  assert.equal(projected.job.external?.[0].state, 'running');
  assert.equal(projected.job.inventoryComplete, false);
  assert.ok(projected.job.external);
  assert.equal(projected.job.external[0].usage, undefined);
  assert.equal(observeWorkRecords(batch(projected.job)).usage.observed, null);
  assert.equal(old.external[0].state, 'running');
});

test('a newly observed unsupported execution setting cannot inherit verified attribution', () => {
  const old = { ...job, attempts: [{ id: 'qa', verified: true, modelEvidence: sha256('receipt'),
    model: saved.model, effort: 'high', speed: 'standard' }] };
  for (const field of ['model', 'effort', 'speed'] as const) {
    const data = evidence();
    data.versions[0].qa[field] = 'private-future-value';
    assert.throws(() => projectWork(data, old), /conflicting/);
    const receipt = { ...data.versions[0].qa, ...data.turnUsage, workId, attemptId: 'qa' };
    assert.throws(() => projectWork({ responses: [receipt] }, old), /conflicting/);
    assert.doesNotMatch(JSON.stringify(projectWork({ responses: [receipt] })), /private-/);
  }
  const [trial] = old.attempts;
  trial.model = 'private-future-value';
  assert.throws(() => projectWork(evidence(), old), /conflicting/);
});

test('usage cutoffs cannot replace a missing execution window, including other copies', () => {
  const response = token('local');
  const usage = { scope: 'exclusive', complete: true, completeThrough: 30, records: [response] };
  const local = { ...saved, turn: 'local', attemptId: 'manual', started: 10 };
  const external = { id: 'manual', role: source, state: 'running', targetId, started: 10 };
  for (const original of [external, { ...external, usage: { scope: 'exclusive', complete: true, completeThrough: 30, mode: 'events', source: 'codex-turn',
    rows: [{ id: sha256(response.payload.response_id), at: 20, counts: { input: 20, output: 4 } }] } }]) {
    const data = evidence();
    data.versions[0].local = { ...local, responses: usage };
    const projected = projectWork(data, { ...job, external: [original] });
    assert.ok(projected.snapshot.issues.includes('external-window-unavailable'));
    assert.ok(projected.job.external);
    assert.equal(projected.job.external[0].usage, undefined);
    assert.equal(observeWorkRecords(batch(projected.job)).usage.observed, null);
    const known = projectWork(data, { ...job, external: [{ ...original, observedThrough: 30 }] });
    assert.ok(!known.snapshot.issues.includes('external-window-unavailable'));
    assert.equal(known.job.external?.[0].usage?.completeThrough, 30);
  }
});

test('confirmed settings from all inputs agree before attribution, even if the model is missing', () => {
  const known = { ...saved, speed: 'standard', ...evidence().turnUsage, workId, attemptId: 'qa' };
  const partial = { ...known, model: null, effort: 'medium', speed: 'fast' };
  for (const [a, b] of [[known, partial], [partial, known]]) {
    assert.throws(() => projectWork({ responses: [a, b] }), /conflicting/);
    assert.throws(() => projectWork({ versions: [{ targetId, qa: a }], responses: [b] }), /conflicting/);
    const same = { ...known, model: null };
    const read = (responses: Selection['checked']['responses']) => projectWork({ responses }).job;
    assert.deepEqual(read([known, same]), read([same, known]));
  }
});

test('one turn cannot relabel an existing counter without evidence for the full trial', () => {
  const usage = { source: 'codex-counter', mode: 'cumulative', scope: 'exclusive', complete: true,
    rows: [{ id: sha256('counter'), from: 10, to: 80, sameGeneration: true,
      before: { input: 0, output: 0 }, after: { input: 10, output: 2 } }] };
  const original = { ...job, attempts: [{ id: trial.id, usage }] };
  const read = () => observeWorkRecords(batch(projectWork({ versions: [{ targetId, qa: saved }] }, original).job));
  assert.equal(read().usage.byModel.unknown.observed?.total, 12);
  Object.assign(original.attempts[0], { verified: true, modelEvidence: sha256('full'), model: saved.model });
  assert.equal(read().usage.byModel[saved.model].observed?.total, 12);
  assert.equal(read().works[0].trials[0].effort, null);
});

test('one confirmed copy suffices for the same set in either order, not for different sets', () => {
  const full = { ...saved, attemptId: trial.id, workId, ...evidence().turnUsage };
  const partial = { ...full, complete: false };
  const read = (responses: Selection['checked']['responses'], initial: Job = job) => projectWork({ responses }, initial).job;
  const expected = read([full]);
  for (const rows of [[partial, full], [full, partial]]) {
    assert.deepEqual(read(rows), expected);
    assert.deepEqual(read([rows[1]], read([rows[0]])), expected);
  }
  assert.throws(() => read([{ ...partial, records: [] }], expected), /conflicting/);
});

test('an empty Codex turn on CI is never a confirmed non-AI check', () => {
  const ci = { id: 'build', role: 'ci', state: 'completed', started: 10, ended: 30, targetId };
  const original = { ...job, ledger: { ...job.ledger, attempts: [] }, external: [ci] };
  for (const model of [undefined, 'private-model', saved.model]) {
    const receipt = { ...saved, model, workId, attemptId: ci.id, records: [], complete: true, scope: 'exclusive' };
    const projected = projectWork({ responses: [receipt] }, original);
    const result = observeWorkRecords(batch(storedJob(projected.job)));
    assert.equal(result.usage.byModel['non-ai-ci'], undefined);
    assert.equal(result.usage.byModel[model === saved.model ? model : 'unknown'].observed?.total, 0);
  }
});

test('projected turn bindings survive JSON independently of legacy model evidence, even for empty turns', () => {
  const responses = { records: [], scope: 'exclusive', complete: true };
  const data = (turn: string, direct: boolean) => {
    const qa = { ...saved, attemptId: trial.id, turn };
    return direct ? { responses: [{ ...qa, workId, ...responses }] } : { versions: [{ targetId, qa: { ...qa, responses } }] };
  };
  const old = { ...job, attempts: [{ id: 'qa', verified: true, modelEvidence: sha256('other'), model: saved.model }] };
  for (const direct of [false, true]) {
    const stored = storedJob(projectWork(data('first', direct), old).job);
    assert.equal(stored.attempts?.[0].modelEvidence, sha256('other'));
    for (const via of [false, true]) {
      const again = projectWork(data('first', via), stored);
      assert.deepEqual(observeWorkRecords(batch(again.job)), observeWorkRecords(batch(stored)));
      assert.throws(() => projectWork(data('second', via), stored), /conflicting/);
    }
    const change = data('first', true);
    assert.ok(change.responses);
    change.responses[0].session = 'other-session';
    assert.throws(() => projectWork(change, stored), /conflicting/);
  }
  const local = { ...saved, started: 10, ended: 30, attemptId: 'manual', exit: 0, responses };
  const read = (original?: Job) => projectWork({ versions: [{ targetId, local }] }, original);
  const stored = storedJob(read().job);
  assert.equal(read(stored).job.external?.length, 1);
  local.turn = 'second';
  assert.throws(() => read(stored), /conflicting/);
});

test('unavailable times for distinct local turns never make them candidates for one another', () => {
  const base = evidence();
  const versions: Version[] = [...base.versions];
  const data = { ...base, versions };
  for (const turn of ['first', 'second']) {
    data.versions.push({ targetId, local: { ...saved, turn } });
    data.turnUsage.records.push(token(turn, turn));
  }
  const result = projectWork(data);
  assert.equal(result.snapshot.turns.length, 3);
  assert.equal(result.snapshot.turns.filter(row => row.trial === null).length, 2);
  assert.equal(result.snapshot.formalVersions, 1);
  assert.equal(observeWorkRecords(batch(result.job)).usage.observed?.total, 24);
  for (const { local } of data.versions.slice(1)) {
    assert.ok(local);
    Object.assign(local, { started: 10, ended: 30, exit: 0 });
  }
  const done = projectWork(data);
  assert.equal(done.job.external?.length, 2);
  assert.deepEqual(projectWork(data, done.job), done);
});

test('invalid local identifiers and saved bindings are checked before excluding unlocated turns', () => {
  const from = projectWork(evidence()).job;
  for (const local of [
    { ...saved, turn: 'other', attemptId: 'invalid/id' },
    { ...saved, attemptId: 'another' },
  ]) {
    for (const window of [{ started: 10 }, { started: 10, ended: 30, exit: 0 }])
      assert.throws(() => projectWork({ versions: [{ targetId, local: { ...local, ...window } }] }, from), /conflicting/);
  }
  const other = { ...saved, turn: 'other', attemptId: 'another' };
  assert.ok(projectWork({ versions: [{ targetId, local: other }] }, from).snapshot.issues.includes('external-window-unavailable'));
});

test('partial token components cannot exceed the recorded total, including E1 metrics', () => {
  for (const usage of [{ input_tokens: 7 }, { output_tokens: 7 },
    { cached_input_tokens: 3, reasoning_output_tokens: 4 }]) {
    const data = evidence();
    data.versions[0].version = 1;
    const tokens = { ...usage, total_tokens: 6 };
    const row = token();
    const turnUsage = { ...data.turnUsage, records: [{ ...row, payload: { ...row.payload, usage: tokens } }] };
    const partial = { ...data, turnUsage };
    const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 1 }],
      roles: { qa1: { seconds: 1, tokens } } };
    const measured = () => projectWork({ versions: data.versions, metrics }).snapshot.turns[0].measured;
    assert.throws(() => projectWork(partial), /conflicting/);
    assert.throws(measured, /conflicting/);
    tokens.total_tokens = 9;
    assert.equal(measured()?.output, usage.output_tokens ?? null);
    assert.equal(observeWorkRecords(batch(projectWork(partial).job)).usage.total, null);
  }
});

test('confirmed partial execution settings survive projection without premature attribution', () => {
  const data = evidence();
  Object.assign(data.versions[0].qa, { model: null, effort: 'medium', speed: 'fast' });
  const original = storedJob(projectWork(data).job);
  const trial = observeWorkRecords(batch(original)).works[0].trials[0];
  assert.equal(trial.model, null);
  assert.equal(trial.effort, null);
  assert.equal(trial.speed, null);
  for (const mismatch of [{ effort: 'high' }, { effort: 'medium', speed: 'standard' }]) {
    data.versions[0].qa = { ...saved, ...mismatch };
    assert.throws(() => projectWork(data, original), /conflicting/);
  }
  data.versions[0].qa = { ...saved, effort: null };
  const updated = observeWorkRecords(batch(projectWork(data, original).job)).works[0].trials[0];
  assert.equal(updated.effort, 'medium');
  assert.equal(updated.speed, 'fast');
});
