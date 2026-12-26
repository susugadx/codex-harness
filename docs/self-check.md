# ハーネス自身の検査

[規約](../AGENTS.md#codex-harness-自体の検査)と [CI](../.github/workflows/harness-checks.yml) のコマンドは従来どおり直接実行できる。Windows の親が [検査計画](../scripts/self-check.mts) を使うときは次のどちらかを選ぶ。

- **検査機能を変更するとき**は承認済みの基準から対象の固定、予約・実行・停止確認、証拠の判定を行う。候補には同じ原本を渡し、集約結果を比較する。候補の合格だけを正式な根拠にしない。
- 検証・採用済みの入口を使うときは、その固定版と依存先の一致を確認してから親の実行手順に組み込み、同じ検査を二度起動しない。不一致・障害時は元の原本と予約を保持し、[復旧手順](check-phase.md#中断した箇所を調べる)を経て直接実行の手順へ戻す。

## 対象と実行環境

親が [対象を固定](review-evidence.md#コミット前後の照合) し、検査中は編集しない。以下の例で `directory` は親だけが管理する仕事台帳、`root` は検査対象の作業先。いずれも確認済みの絶対パス。パス、実行ファイル、関数、保存先を外部から指定させない。公開用の例は架空の値に限る。権限と機密の制約は [SECURITY](../SECURITY.md) に従う。

```js
import { checkEditTarget, readLedger, reviewModeOf, sameReviewMode } from './scripts/lib/work.mjs';
import { reviewTarget } from './scripts/lib/integration-check.mjs';
import { sortedJsonHash } from './scripts/lib/target.mjs';

const work = readLedger(directory);
if (!work || work.workId !== expectedWorkId) throw new Error('対象の仕事台帳を確認できません');
const reviewMode = reviewModeOf(work);
if (!reviewMode) throw new Error('台帳のレビュー方式が不正です');
const edits = checkEditTarget(directory, work.workId, root, scope, base);
const fixed = reviewTarget(root, edits.base, tree, edits.targetId, scope);
const target = {
  workId: work.workId, start: work.start, reviewMode, targetId: edits.targetId,
  base: fixed.base, head, tree, changes: sortedJsonHash(fixed.changes),
  bytes: sortedJsonHash(verifiedFiles),
};
```

`expectedWorkId` は親が仕事記録で確認した仕事 ID。方式欄のない旧台帳は4経路に解決する。方式を省いた既存の検査原本は[従来の2経路として照合](check-proof.md#実行ごとに保存する)する。台帳や保存済みの原本は書き換えず、直接実行と予約実行のどちらも新たに固定する対象には方式を明示する。

対象の固定時に、`checkEditTarget` と `reviewTarget` に同じ全範囲のパス配列 `scope` を渡す。`head` と `tree` は検査時の HEAD と親が保存した Git ツリー ID。`edits.tree` は作業先の識別子。実バイト・削除・属性とツリーを照合してパス順にした `verifiedFiles` と、`scope`、`edits`、`fixed`、`target` を一緒に保存する。

Node.js 26 LTS、PowerShell 7.4 以上、Python 3.12、CI と同じ版の skills-ref、ロックファイル、実行する npm スクリプトとその依存先を確認する。CI では Windows と Ubuntu の両方で従来の手順を使い、Linux の並列試験前の準備も維持する。

## 直接実行の原本を使う

`selfCheckPlan` の順で依存導入、型と生成物の照合、Skills、実行試験を扱う。親の実行記録から、成功・失敗ともコマンド別に保存する。次の例で `executions` は実際の実行分、`current` は親が別途再照合した [検査 ID ごとの現世代と実行条件](check-proof.md) の Map。実行時の条件にはコマンドの SHA-256 を `definition`、検査内容・期待条件と入力のダイジェストを `inputs`、直前の工程の成果物を `predecessors` に記録する。依存導入だけは先行工程なし。

```js
import { captureSelfCheck, selfCheckProof, selfCommand } from './scripts/self-check.mjs';

for (const { id, command, context, result } of executions) {
  if (command !== selfCommand(id)) throw new Error('検査コマンド不一致');
  await store(captureSelfCheck(target, id, context, result));
}
const order = await readExecutionOrder(target);
const proof = selfCheckProof(target, attempt, current, await readRuns(target), order);
```

`order` は親が実行時に保存した `{ id, generation }` の配列。失敗と再試行を含め、同じ固定対象の全実行を古い順に読み戻す。原本の取得順は自由で、そこから実行順を推定しない。一つの予約世代で複数の検査を実行しても、検査 ID と世代の組が原本と一対一で対応すればよい。順序の欠測、重複、原本との過不足、各検査の最終実行と現世代の不一致があれば保留する。

各検査の最終実行が計画順に並ぶことを確かめる。例えば全検査後に型検査をやり直したら、成果物が同じでも Skills と実行試験を順に取り直す。実行試験だけが失敗し、他の条件が変わらなければ、その再試行で完了できる。下記の予約経路では継承分の順序を予約簿で照合し、今回の検査を計画順に実行する。

`result` は親が確認した `rawRef, stdout, stderr, exit, stopped, artifacts`。出力は両方ともバイト列で取り、失敗時の診断も保つ。`store` は検査記録の `record` と原本の `output` を非公開の専用領域へ別に保存して読み戻し、同じ形で返す。原本は標準出力、標準エラーの順に Base64 化した配列の UTF-8 JSON。生ログは台帳や公開先に転記しない。過去の失敗は上書きせず、`readRuns` では同じ固定対象の各世代の記録と原本を一度ずつ読み戻す。

## 工程ごとに予約して実行する

```js
import { runSelfChecks, runSelfCommand } from './scripts/self-check.mjs';
import { spaceRoot } from './scripts/lib/space-book.mjs';

const job = {
  target, options: { root: spaceRoot() }, directory, attempt, owner, runId,
  drive, previous, prepare, save, store,
  async execute(start) {
    const result = await runSelfCommand(start.id, root);
    const stopped = await confirmStopped(start, result);
    const artifacts = await inspectArtifacts(start, result);
    return { start, rawRef: start.generation, ...result, stopped, artifacts };
  },
};
const checked = await runSelfChecks(job);
```

親は [予約済み試行](space.md#仕事の開始と再開) と照合した `attempt`、担当 `owner`、対象ドライブ、確認済みの末尾世代 `previous`（初回は null）を指定する。上の関数は親の信頼済みの実行・保存手順に接続する。

- `prepare(id)` は毎工程の直前に対象・環境を確かめ、`inputs, dependencies, environment` の SHA-256 と見積もり `bytes, memoryBytes` を返す。導入工程で実物ができるまではロックと必要な依存の指定を確認する。検査対象や停止指示に変更があれば開始しない。
- `save` は [工程の開始記録・停止記録](check-phase.md) を世代ごとに保存して確認できたときだけ true を返す。`store` は直接実行と同じ。親は `confirmStopped` でその実行の子孫を含む停止を確認し、`inspectArtifacts` で導入物などの実物を照合してダイジェストを返す。出力なしは確認済みの空一覧を使う。実行応答の欠落・停止不明・保存中断で解放や再送をしない。
- [進捗の照会](check-status.md) は別の読み手から `readCheckStatus(directory, { workId: target.workId, attempt, owner, generation: runId, targetId: target.targetId })` を使う。`runId` は全工程共通の検査回。工程の予約世代は `checked.phases` で確認する。`statusMissing` は表示の欠測で、停止・合否・解放の根拠には使えない。

`results` で未実行・失敗、`phases` で保留箇所・不足理由を確認する。中断時は同世代の原本・停止・解放状況を確認し、必要なら `recoverCheckPhase` で停止記録と解放だけを補う。再開では上の初回実行の代わりに次を使う。

```js
const resumed = await runSelfChecks({ ...job, previous: verifiedLast }, {
  current, history, runs: await readRuns(target), fullRecheck, unstarted,
});
```

`history` は同じ試行の各予約世代の最終記録、`unstarted` は直前保留で未起動と解放を確認した世代。`current` は最新の世代・原本・条件・成果物と現物を照合して用意する。例えば Skills の失敗だけなら、導入と型検査の継承条件が揃えば Skills から再開する。基準・差分変更時は再固定し、新しい対象で全検査とレビューを取り直す。同じ対象でも全再検証が必要なら `fullRecheck: true`。既存予約や停止状況が不明なら再開しない。

## 終了判定と反映

直接集約の `proof` または実行結果の `checked.proof` を使う。`history` は各原本・終了値・件数と失敗原因を残す。依存導入は前提だけに使い、生成物の更新がゼロの型検査、Skills の成功数（上流の例外を別計上）、TAP の成功数の3件を終了判定へ渡す。Node.js の TAP は階層ごとの連番と `1..N` を調べる。集計の `tests` は子を含むので、最上位の結果件数とは区別する。明細の suite とスキップを分けて件数・内訳を照合し、失敗・中断・未実施（TODO）を合格にしない。途中出力や不一致で `input` がない場合は進めない。親が正規検査・原本・予約解放を独立に確認してから [ローカル専用レビューと最新 HEAD の Cloud 徹底レビュー](review-evidence.md#レビューの確認) を照合する。

commit 後は HEAD の変更に伴って対象 ID が変わる。検査時の ID で `reviewTarget` を再実行せず、固定時に保存した原本を読み戻す。`afterCommit` は再取得した `targetId, base, head, tree, changes, bytes` と [照合結果](check-proof.md#再集約する) の `parents, clean, headIndependent`。台帳を再読して仕事と方式を確かめ、`mapCheckTarget` で検査時の `target` と commit 後の `final`、最新 PR の対応を検証する。

```js
import { mapCheckTarget } from './scripts/lib/check-proof.mjs';
import { checkIntegration } from './scripts/lib/integration-check.mjs';

if (!proof.input) throw new Error('正規検査の根拠不足');
const latestWork = readLedger(directory);
if (!latestWork || !sameReviewMode(work, latestWork)) throw new Error('台帳のレビュー方式を確認できません');
const finalMode = reviewModeOf(latestWork);
if (!finalMode) throw new Error('台帳のレビュー方式が不正です');
const final = { ...afterCommit, workId: latestWork.workId, start: latestWork.start, reviewMode: finalMode };
const mapping = mapCheckTarget(target, final, latestPR);
const input = { work: latestWork, edits, ...proof.input, reviews: { ...reviews, mapping },
  ...(finalMode === 'four-source' && { roles }),
  findingDispositions, outstanding };
const evidence = {
  fixed, local: { targetId: localTarget, rawRef: localRef, retrieved },
  previous: previousCarryForward, expected: expectedPR, current: latestPR,
  requiredJobs: ['deterministic (windows-latest)', 'deterministic (ubuntu-latest)'],
  ci: pullRequestRun,
};
const before = checkIntegration(input, evidence);
if (before.problems.length) throw new Error('統合前の照合が済むまで統合を保留');
```

`retrieved` は担当が取得した全変更の前後の本文。取得漏れと影響先の未確認を解消し、[全所見の処置と必要な追補](review-evidence.md#処置と追補) を行う。4経路の `roles` には QA と独立レビューの最新の全応答を渡す。PR の最新基準・先端と検証済みの統合ツリー、`pull_request` の統合対象 SHA と両ジョブを照合する。`before.problems` が空でも、統括が `before.result` と [統合条件](review-evidence.md#統合前後の照合) を確認して統合の可否を決める。

統合後にマージ結果、反映先 main の SHA と `push` の両ジョブを取得し、保存した統合直前の入力に `reflected` を加えて照合する。手動実行や候補の試験では代替できない。正式配布は別途承認の範囲に限る。

```js
if (!reflected) throw new Error('反映版の原本がありません');
const after = checkIntegration(input, { ...evidence, reflected });
if (after.problems.length) throw new Error('反映版の照合が済むまで完了判定を保留');
```
