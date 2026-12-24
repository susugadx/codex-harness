import test from 'node:test';
import assert from 'node:assert/strict';
import { observeWorkRecords } from '../scripts/lib/work-observation.mjs';
import { type Version, workId, targetId, prior, role, trial, saved, job, projectWork, batch, token, review } from './helpers/work-evidence-fixture.mts';

test('E1 durations and role totals do not create events or fabricate a local trial window', () => {
  const version = { version: 1, targetId, regular: { targetId, started: 11, ended: 18 },
    qa: saved, local: { ...saved, turn: 'local' } };
  const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 0.006, localOverlap: 0.005 }],
    roles: { qa1: { seconds: 0.06, tokens: token().payload.usage },
      local1: { seconds: 0.01, tokens: { input_tokens: 2, output_tokens: 1 } } } };
  const read = () => projectWork({ versions: [version], metrics });
  const { snapshot, job: entry } = read();
  assert.equal(projectWork({ versions: [version], metrics }, { ...job, inventoryComplete: true }).job.inventoryComplete, false);
  assert.equal(snapshot.checks[0].regularMs, 7);
  assert.equal(snapshot.checks[0].localOverlap, 0.005);
  assert.equal(snapshot.turns[0].measured?.uncachedInput, 8);
  assert.equal(snapshot.turns[1].measured?.uncachedInput, null);
  assert.equal(snapshot.turns[0].counterEnd, 1000);
  assert.equal(snapshot.inspections, null);
  assert.equal(entry.external, undefined);
  assert.equal(observeWorkRecords(batch(entry)).usage.observed, null);
  Object.assign(version.local, { exit: 0, started: 19, ended: 29 });
  const local = projectWork({ versions: [version], metrics,
    turnUsage: { records: [token('local')], scope: 'exclusive' } });
  const report = observeWorkRecords(batch(local.job));
  assert.equal(report.stages['local-review'].starts, 1);
  assert.equal(report.usage.observed?.total, 24);
  assert.equal(report.usage.total, null);
  metrics.checks[0].version = 2;
  assert.throws(read, /conflicting/);
});

test('regular checks and E1 metrics count copies once and distinguish actual executions', () => {
  const first = { targetId, version: 1, qa: saved, regular: { targetId, started: 10, ended: 20 } };
  const other = { targetId, version: 2, regular: { targetId, started: 20, ended: 30 } };
  const versions = [first, structuredClone(first), other];
  const metrics = { versions: 2, checks: [{ version: 1, nodeSeconds: 1 }, { version: 2, nodeSeconds: 2 }],
    roles: { qa1: { seconds: 3 } } };
  assert.equal(projectWork({ versions }).snapshot.checks.length, 2);
  const result = projectWork({ versions, metrics }).snapshot;
  assert.equal(result.formalVersions, 1);
  assert.deepEqual(result.checks.map(r => r.nodeSeconds), [1, 2]);
  assert.equal(result.turns.length, 1);
  versions[1].regular.started++;
  assert.throws(() => projectWork({ versions, metrics }), /conflicting/);
});

test('a regular test failure on a verified target is observable before the first handoff', () => {
  const original = { ...job, ledger: { ...job.ledger, attempts: [] } };
  const versions = [{ targetId, regular: { targetId, started: 10, ended: 20 } }];
  const quality = { workId, targetId, requiredChecks: 'failed' };
  const data = projectWork({ versions, quality }, original);
  assert.equal(data.job.quality?.requiredChecks, 'failed');
  assert.equal(data.job.acceptedAt, undefined);
  assert.throws(() => projectWork({ versions, quality: { ...quality, targetId: prior } }, original), /conflicting/);
});

test('partial E1 checks preserve old regular windows and new measured turns', () => {
  const regular = { targetId: prior, started: 1, ended: 8 };
  const versions: Version[] = [{ targetId: prior, version: 1, regular }, { targetId, version: 2, qa: saved }];
  const metrics = { versions: 1, checks: [{ version: 2, nodeSeconds: 2 }], roles: { qa2: { seconds: 4 } } };
  const read = () => projectWork({ versions, metrics }).snapshot;
  const result = read();
  assert.ok(result.issues.includes('e1-check-unavailable'));
  assert.deepEqual(result.checks.map(c => [c.regularMs, c.nodeSeconds]), [[7, null], [null, 2]]);
  assert.equal(result.turns[0].seconds, 4);
  delete versions[0].version;
  assert.deepEqual(read(), result);
  metrics.checks.push({ version: 3, nodeSeconds: 5 });
  assert.throws(read, /conflicting/);
});

test('an E1 number supplements a matching regular check in either order', () => {
  const old = { targetId, regular: { targetId, started: 10, ended: 30 } };
  const current = { ...old, version: 1 };
  const metrics = { versions: 1, checks: [{ version: 1, nodeSeconds: 0.01 }], roles: {} };
  const read = (...versions: Version[]) => projectWork({ versions, metrics }).snapshot;
  assert.deepEqual(read(old, current), read(current));
  assert.deepEqual(read(current, old), read(current));
  assert.equal(read({ targetId, regular: { ...old.regular, started: 9 } }, current).checks.length, 2);
  assert.throws(() => read(current, { ...old, version: 2 }), /conflicting/);
});

test('an E1 measurement row repeated for the same version is one observation', () => {
  const row = { version: 1, nodeSeconds: 1, localOverlap: 0 };
  const versions = [{ targetId, version: 1 }];
  const read = (...extra: (typeof row)[]) => projectWork({ versions,
    metrics: { versions: 1, checks: [row, ...extra], roles: {} } }).snapshot;
  assert.deepEqual(read({ ...row }), read());
  for (const changed of [{ nodeSeconds: 0 }, { localOverlap: 1 }, { version: 2 }])
    assert.throws(() => read({ ...row, ...changed }), /conflicting/);
});
