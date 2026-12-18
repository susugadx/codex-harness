import { isDeepStrictEqual } from 'node:util';
import { finish, reviewModeOf, sameReviewMode, validId } from './work.mjs';
import { digest } from './work-trials.mjs';
import { sha256 } from './target.mjs';
import { incompleteInventory, missingEdits, modelInput, normalizeRecord, observationTrialKey, observationWorkKey,
  projectLedger, usageInput, validateInventory } from './observation-input.mjs';
import { reviewObservation } from './review-observation.mjs';

const text = s => typeof s === 'string' && s.trim().length > 0;
const saved = row => JSON.parse(JSON.stringify(row));
const integer = n => Number.isSafeInteger(n) && n >= 0;
const check = ok => { if (!ok) throw new Error('conflicting work evidence'); };
const roles = { qa: 'harness-qa', review: 'harness-reviewer', local: 'local-review' };

// 同じキーの異なる保存記録は足し合わせない。任意列の省略は JSON 保存時の形で照合する。
function uniqueRecords(rows, keyOf) {
  check(Array.isArray(rows));
  const records = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (records.has(key)) check(isDeepStrictEqual(saved(records.get(key)), saved(row)));
    else records.set(key, row);
  }
  return records;
}

function counts(tokens) {
  check(tokens && typeof tokens === 'object' && !Array.isArray(tokens));
  const { input_tokens: input = null, output_tokens: output = null, cached_input_tokens: cachedInput = null,
    reasoning_output_tokens: reasoning = null, total_tokens: total } = tokens;
  check([input, output, total, cachedInput, reasoning].every(n => n == null || integer(n)) &&
    (input == null || cachedInput == null || cachedInput <= input) &&
    (output == null || reasoning == null || reasoning <= output) &&
    (total == null || (input ?? cachedInput ?? 0) + (output ?? reasoning ?? 0) <= total) &&
    (input == null || output == null || total == null || total === input + output));
  return { input, cachedInput, output, reasoning };
}

// 許可済みの応答単位の構造化データだけを扱う。台帳の時刻や累積終値からイベントを作らない。
function checkCoverage({ records, scope = 'unknown', complete = false, completeThrough }) {
  check(Array.isArray(records) && ['exclusive', 'inclusive', 'unknown'].includes(scope) &&
    typeof complete === 'boolean' && (completeThrough === undefined || integer(completeThrough)));
}

function responseUsage(usage, saved) {
  checkCoverage(usage);
  const { records, scope = 'unknown', complete = false, completeThrough } = usage;
  check(text(saved.session) && text(saved.turn));
  const rows = records.map(({ type, timestamp, payload }) => {
    check(type === 'token_usage_record' &&
      payload?.thread_id === saved.session && payload.turn_id === saved.turn);
    let at = timestamp;
    if (typeof timestamp === 'string') {
      check(/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp));
      const day = timestamp.slice(0, 10);
      at = Date.parse(timestamp);
      check(integer(at) && new Date(day).toISOString().startsWith(day));
    }
    check(integer(at) && text(payload?.response_id));
    return { id: sha256(payload.response_id), at, counts: counts(payload.usage) };
  });
  return { source: 'codex-turn', mode: 'events', scope, complete, completeThrough, rows };
}

// 同一の出典・被覆条件にある担当ターンの応答を振り分ける。選外の応答を捨てて完備扱いにしない。
function bindTurns(versions, usage) {
  if (usage != null) checkCoverage(usage);
  const groups = Map.groupBy(usage?.records ?? [], r => r.payload.turn_id);
  // 保留・帰属を決める前に、同じターンの写しから欠けている対応と実行窓を補う。
  const bindings = new Map();
  for (const v of versions) {
    for (const name of Object.keys(roles)) {
      const saved = v[name];
      if (saved == null) continue;
      const { session, turn, targetId, started, ended } = saved;
      const attemptId = saved.attemptId ?? saved.attempt;
      check(text(turn) && text(session) && (saved.attempt == null || saved.attempt === attemptId));
      check(!groups.has(turn) || saved.responses == null);
      const fields = bindings.get(turn) ?? {};
      attach(fields, { session, targetId, attemptId, started, ended, state: saved.state, exit: saved.exit,
        model: saved.model, effort: saved.effort, speed: saved.speed });
      bindings.set(turn, fields);
    }
  }
  const bound = versions.map(version => {
    const v = { ...version };
    for (const name of Object.keys(roles)) {
      const saved = v[name];
      if (saved == null) continue;
      const records = groups.get(saved.turn);
      v[name] = { ...saved, ...bindings.get(saved.turn) };
      if (records) v[name].responses = { ...usage, records };
      groups.delete(saved.turn);
    }
    return v;
  });
  check(!groups.size);
  return bound;
}

// 取得条件・原応答の集合が一致した写しだけを既存計測に渡す。内数の補完と競合判定は計測器が担う。
function attachUsage(entry, usage) {
  if (entry.usage != null) {
    const { rows: previous, complete: confirmed, ...old } = usageInput(entry.usage) ?? {};
    const { rows, complete, ...current } = usageInput(usage);
    const ids = list => new Set(list.map(r => r?.id));
    check(Array.isArray(previous) && isDeepStrictEqual(old, current) && isDeepStrictEqual(ids(previous), ids(rows)));
    // 同じ取得条件・原応答集合の全件確認は、部分取得の写しや入力順で失わない。
    usage = { ...current, complete: confirmed || complete, rows: [...previous, ...rows] };
  }
  entry.usage = usageInput(usage);
}

function attach(record, fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (value == null && record[key] != null) continue;
    check(record[key] == null || isDeepStrictEqual(record[key], value));
    record[key] = value;
  }
}

// 担当版・一括応答・直接追補の全経路で同じ一対一の対応を確認する。
const turnEvidence = saved => sha256(JSON.stringify([saved.session, saved.turn]));

function turnBindings() {
  const byTrial = new Map(), byTurn = new Map();
  function bind(saved, trial, usage) {
    check(text(saved.session) && text(saved.turn) && (saved.verified === undefined || saved.verified === true));
    const key = sha256(saved.turn);
    const origin = JSON.stringify([saved.session, trial]);
    check(!byTurn.has(key) || byTurn.get(key) === origin);
    byTurn.set(key, origin);
    const settings = byTrial.get(trial) ?? {};
    attach(settings, { key, turnEvidence: turnEvidence(saved), model: saved.model, effort: saved.effort, speed: saved.speed });
    if (usage != null) attachUsage(settings, responseUsage(usage, saved));
    byTrial.set(trial, settings);
  }
  // 全入口の確認済みの値が揃ってから、モデル・強度・速度を一度だけ出力用に正規化する。
  function applyEvidence(entry, original) {
    const settings = byTrial.get(entry.id);
    if (!settings) return;
    // 原応答のないターンでも JSON 往復後に照合する。任意の旧モデル証拠は別のまま保持する。
    attach(entry, { turnEvidence: settings.turnEvidence });
    // 稼働中に上限がない旧列は被覆未確認。新しい証拠との照合前に意味を揃える。
    if (original?.state === 'running' && (entry.ended != null || settings.usage) &&
      entry.usage?.mode === 'events' && entry.usage.completeThrough === undefined)
      entry.usage = { ...entry.usage, complete: false };
    if (settings.usage) attachUsage(entry, settings.usage);
    const verified = entry.verified === true && digest(entry.modelEvidence);
    if (verified) attach(settings, { model: entry.model, effort: entry.effort, speed: entry.speed });
    // 既存の利用量には別のターンも含まれ得る。原応答の対応なしに一試行全体の設定を変更しない。
    if (entry.usage != null && !settings.usage) return;
    const modelEvidence = verified && text(entry.model) ? entry.modelEvidence : settings.key;
    const model = modelInput({ ...settings, verified: true, modelEvidence });
    if (model.model || model.effort || model.speed) Object.assign(entry, model, { verified: true, modelEvidence });
    // Codex ターンがある CI はモデル不明でも非 AI の試行ではない。
    else if (entry.role === 'ci') entry.model ??= null;
  }
  return { bind, applyEvidence, settingsFor: id => byTrial.get(id) };
}

function bindTrial(saved, role, targetId, ledger, supplements, external, original) {
  check((saved.targetId === targetId || role !== 'local-review' && saved.targetId == null && text(saved.attemptId)) &&
    (saved.role == null || saved.role === role) && (saved.workId == null || saved.workId === ledger.workId) && text(saved.turn));
  const key = sha256(saved.turn);
  const id = saved.attemptId;
  let entry;
  if (role !== 'local-review') {
    const matches = ledger.attempts.filter(a => a.role === role &&
      (id == null ? a.targetId === targetId : a.id === id));
    check(matches.length === 1);
    const [attempt] = matches;
    const trial = attempt.id;
    entry = supplements.get(trial) ?? { id: trial };
    if (attempt.targetId == null) {
      check(saved.targetId === targetId);
      attach(entry, { targetId });
    }
    attach(attempt, { targetId });
    supplements.set(trial, entry);
  } else {
    // 旧試行との照合には入力時の一覧だけを使う。今回の別ターンは時刻で結び付けない。
    const prior = [...original.values()].filter(a => a.role === role);
    const receipt = turnEvidence(saved);
    const matches = prior.filter(a => a.turnEvidence === receipt || a.id === key ||
      a.verified === true && a.modelEvidence === key);
    check(matches.length <= 1 && (!matches.length || id == null || matches[0].id === id));
    // 旧 ID をターンで照合できず同じ対象・時刻の候補がある場合は、親による ID 指定を求める。
    if (id == null && !matches.length)
      check(!prior.some(a => a.turnEvidence == null && a.targetId === targetId &&
        (a.modelEvidence === key || (a.started === saved.started && (a.ended == null || a.ended === saved.ended)))));
    const trial = id ?? matches[0]?.id ?? key;
    check(!ledger.attempts.some(a => a.id === trial));
    const existing = external.get(trial);
    entry = { ...existing, id: trial };
    check(validId(trial) && (saved.state == null || ['completed', 'failed', 'stopped'].includes(saved.state)));
    attach(entry, { role, targetId, started: saved.started, ended: saved.ended });
    const terminal = existing?.state != null && existing.state !== 'running';
    if (terminal) check(saved.state == null || saved.state === existing.state);
    // 終了時刻は結果を証明しない。確認した終端状態かローカル実行原本の終了値を使う。
    const { exit } = saved;
    check(exit == null || Number.isSafeInteger(exit));
    let state = terminal ? existing.state : saved.state;
    if (exit != null) {
      state ??= exit === 0 ? 'completed' : 'failed';
      check(state === 'stopped' || (state === 'completed') === (exit === 0));
    }
    const { started, ended } = entry;
    check([started, ended].every(t => t == null || integer(t) && t >= ledger.start));
    // 窓が確定するまで作業中の対応だけを持つ。欠測の判定は直接追補の後で共通に行う。
    if (started != null && ended != null) {
      check(started <= ended);
      check(entry.observedThrough == null || entry.observedThrough <= ended);
      if (state) entry.state = state;
    }
    external.set(trial, entry);
    if (state && (started == null || ended == null)) return { key, trial, outcomeWithoutWindow: state };
  }
  return { key, trial: entry.id };
}

// E1 の計測は版ごとの実測値。親の累積・セッション終値と合算せず、期間集計とは別に保持する。
function versionEvidence(versions, metrics, ledger, supplements, external, work, bind, original, issues) {
  const targets = new Set();
  const inspections = new Map();
  const turns = new Map();
  const checks = new Map();
  const roleRows = new Map();
  const measured = new Set();
  const numbered = new Set();
  const observedRuns = new Set();
  const checkRows = uniqueRecords(metrics?.checks ?? [], row => row.version);
  // 版番号が片方にしかない写しでも、照合済みの同一検査窓は一度だけ扱う。
  const windowId = v => v.regular && JSON.stringify([v.targetId, v.regular.started, v.regular.ended]);
  const labels = new Map();
  if (metrics) for (const v of versions) {
    if (v.version == null || !v.regular) continue;
    const key = windowId(v);
    check(!labels.has(key) || labels.get(key) === v.version);
    labels.set(key, v.version);
  }
  for (const v of versions) {
    check(digest(v.targetId) && (v.workId == null || v.workId === ledger.workId));
    targets.add(v.targetId);
    const target = sha256(JSON.stringify([v.targetId]));
    // 正規検査原本の時刻と、担当が明示した追加検査のみ。所見の重複から推定しない。
    const timing = { target, regularMs: null, nodeSeconds: null, localOverlap: null };
    if (v.regular) {
      const { started, ended, targetId } = v.regular;
      check(targetId === v.targetId && integer(started) && integer(ended) && started <= ended);
      timing.regularMs = ended - started;
    }
    for (const { id, kind } of v.inspections ?? []) {
      check(digest(id) && ['repeat', 'independent'].includes(kind));
      const item = { id, target, kind };
      check(!inspections.has(id) || isDeepStrictEqual(inspections.get(id), item));
      inspections.set(id, item);
    }
    const version = v.version ?? labels.get(windowId(v));
    const numberedRun = metrics && version != null;
    if (numberedRun) {
      check(integer(version) && version > 0);
      numbered.add(version);
    }
    const measurement = numberedRun && checkRows.get(version);
    if (measurement) {
      measured.add(version);
      observedRuns.add(version);
      const { nodeSeconds, localOverlap } = measurement;
      check([nodeSeconds, localOverlap].every(t => t == null || Number.isFinite(t) && t >= 0));
      timing.nodeSeconds = nodeSeconds ?? null;
      timing.localOverlap = localOverlap ?? null;
    } else if (metrics) issues.add('e1-check-unavailable');
    if (numberedRun || v.regular) {
      const id = numberedRun ? version : windowId(v);
      const run = checks.get(id) ?? {};
      attach(run, { ...timing, started: v.regular?.started, ended: v.regular?.ended });
      checks.set(id, run);
    }
    for (const [name, role] of Object.entries(roles)) {
      const saved = v[name];
      if (saved == null) continue;
      const { key, trial, outcomeWithoutWindow } = bindTrial(saved, role, v.targetId, ledger, supplements, external, original);
      bind(saved, trial, saved.responses);
      const trialKey = observationTrialKey(work, trial);
      const row = { target, role, key, trial: trialKey,
        ...(outcomeWithoutWindow && { outcomeWithoutWindow }),
        counterEnd: saved.tokens ?? null, seconds: null, measured: null };
      check(row.counterEnd === null || integer(row.counterEnd));
      const metricKey = name + version;
      const metric = numberedRun && metrics.roles?.[metricKey];
      if (metric) {
        check(!roleRows.has(metricKey) || roleRows.get(metricKey) === key);
        roleRows.set(metricKey, key);
        observedRuns.add(version);
        check(metric.seconds == null || Number.isFinite(metric.seconds) && metric.seconds >= 0);
        row.seconds = metric.seconds ?? null;
        if (metric.tokens != null) {
          const c = counts(metric.tokens);
          row.measured = { ...c, uncachedInput: c.cachedInput === null || c.input === null ? null : c.input - c.cachedInput };
        }
      }
      if (!turns.has(key)) turns.set(key, row);
      else attach(turns.get(key), row);
    }
  }
  if (metrics) check(integer(metrics.versions) && metrics.versions >= observedRuns.size &&
    metrics.versions <= numbered.size && checkRows.size === measured.size &&
    Object.keys(metrics.roles ?? {}).length === roleRows.size);
  return {
    formalVersions: targets.size || null,
    infraRetries: ledger.attempts.filter(a => a.kind === 'infra-retry').length,
    unknownKinds: ledger.attempts.filter(a => a.kind == null).length,
    inspections: inspections.size ? [...inspections.values()] : null,
    checks: [...checks.values()].map(({ started, ended, ...timing }) => timing),
    turns: [...turns.values()],
  };
}

// Cloud だけの再取得で同じローカルターンが再掲されても、既知の実行条件を落とさない。
function checkLocalReview(versions, external, settingsFor, reviews, { outcome, items }) {
  const report = reviews?.local;
  if (!report) return;
  // 今回の実行と同じ原文を指す既知のターンは一意。Cloud だけ再取得した回では前者がない。
  const locals = versions.map(v => v.local).filter(Boolean);
  if (outcome !== 'blocked') {
    for (const { rawRef, targetId } of locals) {
      if (!text(rawRef)) continue;
      check(rawRef !== reviews.cloud.rawRef);
      for (const { finding } of items) {
        if (finding.rawRef === rawRef) check(finding.source === 'local-review' && finding.targetId === targetId);
      }
    }
  }
  const references = locals.filter(row => text(report.rawRef) && row.rawRef === report.rawRef);
  const local = versions.at(-1).local ?? references[0];
  if (!local) return;
  check(references.every(row => row.turn === local.turn));
  const known = {};
  for (const copy of [...locals.filter(v => v.turn === local.turn), report]) {
    const { targetId, exit, model, effort, complete, readOk, fullInput, rawRef, incomplete, state } = copy;
    attach(known, { targetId, exit, model, effort, complete, readOk, fullInput, rawRef, incomplete, state });
  }
  const trial = [...external.values()].find(a => a.turnEvidence === turnEvidence(local));
  const settings = settingsFor(trial?.id);
  if (settings) attach(known, { model: settings.model, effort: settings.effort });
  // 期間計測用の running は、実行窓が欠けた後の終端証拠を取り消さない。
  if (trial && trial.state !== 'running') attach(known, { state: trial.state });
  if (outcome !== 'blocked') check((known.state == null || known.state === 'completed') && known.incomplete !== true);
}

// 2経路では親が最新の検査回と持ち越しを照合した保存一組だけを使う。
// 過去の写しや部分取得から新しい終了判定を組み立てない。
function currentReview(ledger, versions, records, external, settingsFor) {
  const record = records[0];
  check(record && versions.length);
  const { reviewRound, input, result } = record;
  const canonical = saved({ reviewRound, input, result });
  for (const copy of records) {
    check(sameReviewMode(copy?.input?.work, ledger) && sameReviewMode(copy?.result?.findingSummary, ledger));
    check((copy.input.workId == null || copy.input.workId === ledger.workId) &&
      isDeepStrictEqual(saved(copy), canonical));
    // 欄の有無が判定に影響するため、各入力をそのまま照合する。
    check(isDeepStrictEqual(saved(finish(copy.input)), canonical.result));
  }

  let previous;
  for (const v of versions) {
    check(integer(v.reviewRound) && v.reviewRound > 0);
    if (previous) check(v.reviewRound > previous.reviewRound ||
      isDeepStrictEqual(saved(v), saved(previous)));
    previous = v;
  }
  check(reviewRound === previous.reviewRound && input?.targetId === previous.targetId);
  check(isDeepStrictEqual(canonical.input.work, saved(ledger)));
  const { outcome, bySource, items, sourceStatus } = canonical.result.findingSummary;
  checkLocalReview(versions, external, settingsFor, input.reviews, canonical.result.findingSummary);
  if (outcome === 'blocked') {
    const issues = ['review-blocked'];
    if (Object.values(sourceStatus).includes('unavailable')) issues.push('review-unavailable');
    return { last: null, observed: null, issues };
  }
  const carried = items.filter(item => item.carried).length;
  const last = { format: 'two-source', target: sha256(JSON.stringify([input.targetId])),
    outcome, bySource, latest: items.length - carried, carried };
  return { last, observed: null, issues: [] };
}

// 親の手元で、選択・照合済みの原本から一仕事分だけ投影する。CLI に渡すのは job のみ。
function project(job, evidence, withheld) {
  const { project, workId } = job;
  const work = observationWorkKey(project, workId);
  const ledger = projectLedger(job.ledger);
  check(evidence.workId === workId && evidence.project === project && evidence.verified === true);
  if (ledger === null) {
    check(Object.keys(job).every(k => ['workId', 'project', 'ledger'].includes(k)));
    check(Object.keys(evidence).every(k => ['workId', 'project', 'verified'].includes(k)));
    return { job, snapshot: { work, issues: ['ledger-unavailable'] } };
  }
  check(ledger.workId === workId);
  // 別台帳は追加しない。投影済みの旧試行が全件同じ形で残ることだけを確認する。
  const trials = new Map(ledger.attempts.map(a => [a.id, { ...a }]));
  check(trials.size === ledger.attempts.length);
  if (evidence.previousLedger !== undefined) {
    const prior = projectLedger(evidence.previousLedger);
    check(prior?.workId === workId && prior.start === ledger.start && sameReviewMode(ledger, prior) &&
      new Set(prior.attempts.map(a => a.id)).size === prior.attempts.length &&
      prior.attempts.every(a => isDeepStrictEqual(a, trials.get(a.id))));
  }

  const result = { ...job, ledger };
  const supplements = new Map((job.attempts ?? []).map(a => [a.id, { ...a }]));
  check(supplements.size === (job.attempts ?? []).length);
  const original = new Map((job.external ?? []).map(a => [a.id, a]));
  for (const a of original.values()) check(a.state !== 'running' || a.ended == null);
  const external = new Map((job.external ?? []).map(a => [a.id, { ...a }]));
  check(external.size === (job.external ?? []).length);
  // 元台帳の再開照合が済んだ後で、従来の確認済み追補を含む対象対応を作る。
  for (const [id, meta] of supplements) {
    check(trials.has(id));
    if (meta.targetId != null) {
      check(digest(meta.targetId));
      attach(trials.get(id), { targetId: meta.targetId });
    }
  }
  const bound = { ...ledger, attempts: [...trials.values()] };
  const versions = bindTurns(evidence.versions ?? [], evidence.turnUsage);
  const { bind, applyEvidence, settingsFor } = turnBindings();
  const issues = new Set();
  if (missingEdits(ledger, result)) {
    result.inventoryComplete = false;
    issues.add('edit-reservation-unavailable');
  }
  const snapshot = versionEvidence(versions, evidence.metrics, bound, supplements, external, work, bind, original, issues);
  if (!snapshot.formalVersions) issues.add('formal-targets-unavailable');
  if (versions.some(v => Object.keys(roles).some(k => v[k]?.incomplete === true || v[k]?.readOk === false || v[k]?.complete === false)))
    issues.add('inspection-incomplete');
  for (const a of external.values()) {
    check(!trials.has(a.id));
    trials.set(a.id, a);
  }
  for (const receipt of evidence.responses ?? []) {
    const { attemptId: id, targetId } = receipt;
    const trial = trials.get(id);
    check(trial && receipt.workId === workId && digest(targetId) &&
      (trial.targetId == null || targetId === trial.targetId));
    bind(receipt, id, receipt);
    check(receipt.role == null || receipt.role === trial.role);
    const entry = external.has(id) ? trial : supplements.get(id) ?? { id };
    attach(entry, { targetId });
    if (entry !== trial) {
      attach(trial, { targetId });
      supplements.set(id, entry);
    }
  }
  for (const entry of supplements.values()) applyEvidence(entry);
  // 実行の確認区間と利用量の被覆は独立。終了の追補だけで旧イベント列の欠測を解消しない。
  for (const [id, entry] of external) applyEvidence(entry, original.get(id));

  // 計測窓が欠けた試行を除く前に、照合済みの実行条件を使う。
  // 元の担当名と確認済みの対象を親の照合だけに使う。出力の ledger は許可列のまま。
  const attempts = job.ledger.attempts.map(({ id, agent }) => ({ ...trials.get(id), agent }));
  const records = evidence.reviews ?? [];
  check(Array.isArray(records));
  const review = ledger.reviewMode === 'two-source' && records.length
    ? currentReview(job.ledger, evidence.versions ?? [], records, external, settingsFor)
    : reviewObservation(work, { ...bound, attempts }, records, versions);


  // 窓が欠けて集計対象から外す試行も、保存済みのターンとの照合には含める。
  const keys = [...supplements.values(), ...external.values()].map(a => a.turnEvidence).filter(k => k != null);
  check(keys.every(digest) && new Set(keys).size === keys.length);
  for (const [id, entry] of external) {
    if (entry.role !== 'local-review') continue;
    const { usage, started, ended, state } = entry;
    if (started != null && ended != null && state != null && state !== 'running') continue;
    const key = observationTrialKey(work, id);
    const turn = snapshot.turns.find(t => t.trial === key);
    if (!turn && !evidence.responses?.some(r => r.attemptId === id)) continue;
    // 片側だけでも取得済みの境界と照合する。累積の片端観測も欠けた側を復元しない。
    const rows = usageInput(usage)?.rows ?? [];
    for (const row of rows) {
      const event = usage.mode === 'events';
      for (const at of event ? [row?.at] : [row?.from, row?.to]) {
        if (at == null) continue;
        check(started == null || at >= started);
        check(ended == null || at <= ended && (!event || at < ended || started == null || started === ended));
      }
    }
    if (ended != null && !turn?.outcomeWithoutWindow) {
      issues.add('external-outcome-unavailable');
      entry.ended = null;
    }
    // 稼働の確認時刻は終端時刻には使わない。部分期間は保持しても、未配置の終端があれば網羅を保留。
    const partial = state === 'running' && integer(entry.observedThrough);
    if (!partial || ended != null || turn?.outcomeWithoutWindow) {
      result.inventoryComplete = false;
      issues.add('external-window-unavailable');
    }
    if (partial) continue;
    // 既存の累積記録は独自の実測区間を持つ。原区間を消すと他の試行との重複を見落とす。
    if (entry.usage?.mode === 'cumulative') continue;
    if (turn) turn.trial = null;
    for (const event of rows) if (typeof event?.id === 'string') withheld.add(event.id.toLowerCase());
    delete entry.usage;
    if (!entry.state) external.delete(id);
  }
  result.attempts = [...supplements.values()];
  if (external.size || job.external) result.external = [...external.values()];

  const { acceptance, quality } = evidence;
  if (acceptance != null) {
    const { acceptedAt, acceptedTarget } = acceptance;
    check(integer(acceptedAt) && digest(acceptedTarget) && acceptance.workId === workId);
    attach(result, { acceptedAt, acceptedTarget });
  }
  if (result.acceptedAt == null) issues.add('acceptance-unavailable');
  // 既存 job の品質には単独の対象 ID が残らない。別対象の受入に旧値を持ち込まない。
  if ((!integer(job.acceptedAt) || !digest(job.acceptedTarget)) && (acceptance != null || quality != null))
    check(Object.entries(job.quality ?? {}).every(([field, value]) => value == null || quality?.[field] != null));
  if (quality != null) {
    check(quality.workId === workId && digest(quality.targetId) &&
      (result.acceptedTarget != null ? result.acceptedTarget === quality.targetId :
        versions.some(v => v.targetId === quality.targetId) ||
        [...trials.values()].some(a => a.targetId === quality.targetId)));
    result.quality = { ...job.quality };
    for (const field of ['requiredChecks', 'followupMs', 'regressions', 'reopened',
      'incorrectDecisions', 'severity', 'unresolvedMajor']) {
      if (Object.hasOwn(quality, field)) attach(result.quality, { [field]: quality[field] });
    }
  }
  if (!result.quality?.requiredChecks) issues.add('checks-unavailable');
  if (result.quality?.followupMs == null) issues.add('followup-unavailable');
  // CLI と同じ構造・列挙値・試行窓の検証を投影の返却前に行う。計測は行わない。
  normalizeRecord({ project, work: ledger, measurement: result });
  return { job: result, snapshot: { work, reviewMode: reviewModeOf(ledger), ...snapshot, review, issues: [...issues] } };
}

// 窓のない試行に帰属する原応答は、他の仕事を含めて別の写しだけを計上しない。
function holdCopies({ job, snapshot }, withheld) {
  for (const entry of [...(job.attempts ?? []), ...(job.external ?? [])]) {
    const usage = entry.usage;
    if (!Array.isArray(usage?.rows)) continue;
    const rows = usage.rows.filter(r => typeof r?.id !== 'string' || !withheld.has(r.id.toLowerCase()));
    if (rows.length === usage.rows.length) continue;
    // 同じ原 ID を別種の出典に再利用した矛盾を、累積区間の削除で隠さない。
    check(usage.mode !== 'cumulative');
    entry.usage = { ...usage, rows, complete: false };
    job.inventoryComplete = false;
    if (!snapshot.issues.includes('usage-origin-unavailable')) snapshot.issues.push('usage-origin-unavailable');
  }
}

// 仕事単位で窓が欠ければ、役別の時間と比較も期間全体で未確定にする。
export function projectWorkBatch(batch, selected) {
  check(Array.isArray(selected) && selected.length > 0);
  validateInventory(batch.inventoryComplete, batch.comparison);
  // 保存時に消える方式や試行もすべて検査する。保存内容・投影結果・保留する原観測が一致した写しだけをまとめる。
  const entries = selected.map(source => {
    validateInventory(source.job.inventoryComplete);
    const withheld = new Set();
    const value = project(source.job, source.checked, withheld);
    return { source, value, withheld: [...withheld].sort() };
  });
  const unique = [...uniqueRecords(entries, entry => entry.value.snapshot.work).values()];
  const projected = unique.map(entry => entry.value);
  const withheld = new Set(unique.flatMap(entry => entry.withheld));
  if (withheld.size) for (const entry of projected) holdCopies(entry, withheld);
  const input = { ...batch, jobs: projected.map(p => p.job) };
  const snapshots = projected.map(p => p.snapshot);
  // 編集予約の欠測は仕事に残し、期間が確定する observeTeam で集計範囲に照合する。
  if (snapshots.some(s => s.issues.includes('external-window-unavailable'))) {
    Object.assign(input, incompleteInventory(batch.comparison));
  }
  return { input, snapshots };
}
