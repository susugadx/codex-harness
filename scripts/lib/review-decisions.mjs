import { isDeepStrictEqual } from 'node:util';
import { validId } from './work-trials.mjs';
import { hasText, originalPosition, reviewKey } from './review-sources.mjs';

function findingKey(ref, workId, targetId) {
  if (ref?.workId === workId && ref.targetId === targetId && validId(ref?.attemptId) &&
      Number.isSafeInteger(ref.number) && ref.number > 0) return ref.attemptId + ':' + ref.number;
}

// ローカルの検証 ID だけが変わっても同じコミット上の Cloud 所見は直らない。
function changedSinceFinding(ref, targetId, head) {
  return ref.targetId !== targetId && (ref.source !== 'cloud-review' || ref.head !== head);
}

function sameFixTarget(a, b, targetId, head) {
  return changedSinceFinding(a, targetId, head) && a.targetId === b.targetId &&
    (!a.head || !b.head || a.head === b.head);
}

// 再確認する原文と、判断が相互に関係する重複を一緒に残す。
// 位置の一致は保存だけに使う。処置には参照全体の一致と直接の重複先が必要。
function carryRelated(items) {
  const links = new Map();
  const keep = new Set();
  function connect(a, b) {
    if (!links.has(a)) links.set(a, []);
    links.get(a).push(b);
  }
  for (const item of items) {
    const key = originalPosition(item.finding);
    if (!item.resolved || item.action === 'accept') keep.add(key);
    if (item.action === 'duplicate' && item.duplicateOf) {
      const other = originalPosition(item.duplicateOf);
      connect(key, other);
      connect(other, key);
    }
  }
  // Set の走査中に追加した位置も一度だけたどる。
  for (const key of keep) for (const other of links.get(key) ?? []) keep.add(other);
  return items.filter(item => keep.has(originalPosition(item.finding))).map(item => item.finding);
}

function reviewContinuation(items) {
  return { unresolved: items.filter(item => !item.resolved).map(item => item.finding),
    carryForward: carryRelated(items) };
}

function eligibleReviewer(agents) {
  return proof => agents.has(proof.attemptId) && agents.get(proof.attemptId) === proof.agent;
}

// 重大所見・受容を進める根拠。別経路の沈黙や所見ゼロを確認の代わりにしない。
function validConfirmation(d, targetId, inventory, independent) {
  const { confirmation: c, ...decision } = d;
  if (!isDeepStrictEqual(c?.decision, decision) || !hasText(c.evidence) ||
      inventory?.isOriginal(c.evidence.trim())) return false;
  if (inventory?.reviewMode === 'two-source') {
    return c.kind === 'parent' && c.targetId === targetId && c.head === inventory.head &&
      inventory.matchesReferences(c) &&
      [c.experiment, c.control, d.remainingImpact].every(hasText);
  }
  return c.confirmed === true && independent(c) && hasText(d.decidedBy) && c.agent !== d.decidedBy.trim();
}

// 修正や再確認を行った対象を、終了判定と保存済みの処置の両方で照合する。
function matchesReviewTarget(d, carried, targetId, head) {
  const earlier = carried && d.finding.targetId !== targetId;
  const earlierHead = carried && d.finding.source === 'cloud-review' && d.finding.head !== head;
  const checkTarget = earlier || earlierHead || Object.hasOwn(d, 'verifiedTargetId');
  const checkHead = earlierHead || Object.hasOwn(d, 'verifiedHead');
  return (!checkTarget || d.verifiedTargetId === targetId) && (!checkHead || d.verifiedHead === head);
}

// 前提未達なら全件保留。個別の所見だけが未解決になる理由を保存と読み取りで共有する。
const individual = {
  absent: 'の処置なし', target: 'の最新対象での再検証なし', evidence: 'の非ブロッカー判断または根拠が不足',
  decision: 'の成立・修正要否と処置が不一致', duplicate: 'の重複先に有効な処置なし',
  parent: 'の有効な親の検証記録なし', independent: 'の有効な独立確認なし',
  parentOriginal: 'の重複先の処置に親の検証なし', independentOriginal: 'の重複先の処置に独立確認なし'
};
const labelFor = ({ source, rawRef, number }) => source + ' ' + rawRef + ' #' + number;
const hold = (label, reason) => '所見 ' + label + ' ' + reason;

// 非重複の有効な処置に直接結ぶ。旧版の修正で新版の再発を解決済みにしない。
function validDuplicate(d, original, mode, targetId, head) {
  return original && original.action !== 'duplicate' &&
    (mode !== 'two-source' || original.established === d.established) &&
    (!mode || (original.finding.cause === d.finding.cause &&
      (original.action !== 'fix' || sameFixTarget(d.finding, original.finding, targetId, head))));
}

function decisionIndex(dispositions, keyFor, label, problems) {
  const records = new Map();
  if (!Array.isArray(dispositions)) {
    problems.push('所見の処置一覧が不正');
    return records;
  }
  for (const d of dispositions) {
    const key = keyFor(d?.finding);
    if (key === undefined) {
      problems.push('処置に別対象または不明な所見の参照あり');
      continue;
    }
    if (records.has(key)) {
      problems.push('所見 ' + label(key) + ' の処置が重複');
      records.set(key, null);
    } else records.set(key, d);
  }
  return records;
}

function decisionProblem(d, carried, targetId, head, twoSources) {
  const fixed = carried && changedSinceFinding(d.finding, targetId, head) &&
    d.action === 'fix' && d.status === 'fixed';
  const nonBlocking = d.status === 'non-blocking' && ['refute', 'duplicate', 'defer', 'accept'].includes(d.action);
  const valid = key => hasText(d[key]);
  if ((!fixed && !nonBlocking) || !['requirement', 'condition', 'impact', 'evidence', 'decidedBy'].every(valid) ||
      (d.action === 'accept' && !valid('remainingImpact'))) return individual.evidence;
  if (twoSources && (typeof d.established !== 'boolean' || typeof d.requiresFix !== 'boolean' ||
      (d.requiresFix && !fixed) ||
      (d.action !== 'duplicate' && d.established !== (d.action !== 'refute')))) return individual.decision;
}

export function checkDispositions(dispositions, workId, targetId, findings, independentAgents, problems, inventory) {
  const twoSources = inventory?.reviewMode === 'two-source';
  const summary = { total: findings.size, nonBlocking: 0, deferred: 0, accepted: 0 };
  const label = key => inventory ? labelFor(findings.get(key)) : key;
  function keyFor(ref) {
    if (!inventory) {
      const key = findingKey(ref, workId, targetId);
      return findings.has(key) ? key : undefined;
    }
    if (!ref) return;
    const key = reviewKey(ref);
    if (isDeepStrictEqual(findings.get(key), ref)) return key;
  }
  const records = decisionIndex(dispositions, keyFor, label, problems);
  if (!inventory && !Array.isArray(dispositions)) return summary;

  // 原文・対象・検査・処置一覧の整合性が揃った時点を境にする。
  // 個別判断の不足は他の所見の処置を無効にしない。
  const canResolve = !inventory || problems.length === 0;
  const valid = new Map();
  for (const [key, { severity }] of findings) {
    if (!records.has(key)) {
      problems.push(hold(label(key), individual.absent));
      continue;
    }
    const d = records.get(key);
    if (!d || !canResolve) continue;
    if (inventory && !matchesReviewTarget(d, inventory.carried.has(key), targetId, inventory.head)) {
      problems.push(hold(label(key), individual.target));
      continue;
    }
    const issue = decisionProblem(d, inventory?.carried.has(key), targetId, inventory?.head, twoSources);
    if (issue) {
      problems.push(hold(label(key), issue));
      continue;
    }
    const fixed = d.action === 'fix';
    const major = ['major', 'P0', 'P1', 'P2'].includes(severity);
    if ((major && (twoSources || !fixed)) || d.action === 'accept' || d.confirmation !== undefined) {
      if (!validConfirmation(d, targetId, inventory, eligibleReviewer(independentAgents))) {
        problems.push(hold(label(key), twoSources ? individual.parent : individual.independent));
        continue;
      }
    }
    valid.set(key, d);
  }

  const resolved = new Set();
  for (const [key, d] of valid) {
    if (d.action === 'duplicate') {
      const original = valid.get(keyFor(d.duplicateOf));
      if (!validDuplicate(d, original, inventory?.reviewMode, targetId, inventory?.head)) {
        problems.push(hold(label(key), individual.duplicate));
        continue;
      }
      if (d.confirmation) {
        const { confirmation, ...originalDecision } = original;
        if (!isDeepStrictEqual(d.confirmation.originalDecision, originalDecision)) {
          problems.push(hold(label(key), twoSources ? individual.parentOriginal : individual.independentOriginal));
          continue;
        }
      }
    }
    resolved.add(key);
    if (d.action !== 'fix') summary.nonBlocking++;
    if (d.action === 'defer') summary.deferred++;
    if (d.action === 'accept') summary.accepted++;
  }
  if (!inventory) return summary;
  const items = Array.from(findings, ([key, finding]) => {
    const d = records.get(key);
    return { finding, carried:inventory.carried.has(key), resolved:resolved.has(key),
      status:d?.status ?? null, action:d?.action ?? null, decidedBy:d?.decidedBy ?? null,
      ...(twoSources && { established:d?.established ?? null, requiresFix:d?.requiresFix ?? null }),
      ...(d?.action === 'accept' && { remainingImpact:d.remainingImpact }),
      ...(d?.action === 'duplicate' && { duplicateOf:d.duplicateOf }) };
  });
  return { ...summary, head:inventory.head, ...inventory.metadata, bySource:inventory.bySource, items,
    fixed:resolved.size - summary.nonBlocking, ...reviewContinuation(items),
    outcome:problems.length ? 'blocked' : items.length ? 'justified' : 'zero' };
}
