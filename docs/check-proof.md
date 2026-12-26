# 検査原本から終了判定の入力を作る

親が実行時の記録と許可された原本を保存し、集約のたびに読み戻す。検査の定義、対象の取得、出力の解析と合格条件は案件が持つ。共通処理はコマンドを起動せず、パスを受け取らず、Git や PR を参照しない。既存の [対象の固定](review-evidence.md#コミット前後の照合)と[終了判定](work.md#親が使う記録と終了判定)の間で利用する。

## 実行ごとに保存する

次の例で `target` と `context` は親が実行時に固定した値。原本の一意な識別子 `rawRef` は親が付け、パスや機密を含めない。検査 ID、試行 ID と同じく英数字・下線・ハイフンの1〜80文字を使う。別の検査を一つのログにまとめる場合も、検査ごとの出力と参照を区別する。

```js
import { captureCheckRun } from './scripts/lib/check-proof.mjs';
import { reviewModeOf } from './scripts/lib/work.mjs';

const reviewMode = reviewModeOf(work);
if (!reviewMode) throw new Error('台帳のレビュー方式が不正です');
const target = { workId: work.workId, start: work.start, reviewMode, targetId, base, head, tree, changes, bytes };

// output は原本の Uint8Array。exit はプロセスの終了値、取得できなければ null。
const record = captureCheckRun({ target, id, context, rawRef, exit, stopped }, output);
```

- `target` には台帳の `workId, start`、検査時の `targetId`、基準 SHA の `base`、検査時の HEAD の `head`、ステージ済み Git ツリー ID の `tree`、基準からの全差分の `changes` と検査入力の実バイトの `bytes` を渡す。`targetId` と `base` は [checkEditTarget](work.md#編集前の予約と回収) の結果を使える。その戻り値の `tree` は作業先の識別子なので、Git ツリー ID には使わない。
- 親が元の台帳から `reviewModeOf(work)` で方式を取得し、検査時とコミット後の対象に明示する。方式欄のない旧台帳は4経路に解決する。台帳は書き換えない。`start` は安全な整数とし、`two-source` は0以上、`four-source` は負の値も扱える。
- 検査対象の `reviewMode` を省いた既存原本は従来どおり2経路として照合する。明示した2経路と照合できるが、保存済みの対象への追記やダイジェストの補作はしない。方式違い、未知の値、`null`、明示した `undefined` は受け付けない。`undefined` は JSON 保存で消えるため、親が保存前に方式を確認する。
- `context` は `attemptId, generation, definition, inputs, dependencies, environment, artifacts, predecessors`。順に試行、[工程の世代](space-phases.md)、検査定義、入力、依存、環境、自身の成果物、直接の先行検査の成果物。`predecessors` は計画の `needs` 順に `{ id, artifacts }` を並べる。依存がなければ空の配列。先行検査が正当に適用外ならその根拠のダイジェストを `artifacts` に使う。
- Git の SHA は小文字16進40桁。対象 ID、差分、実バイト、世代、定義、入力、依存、環境、成果物は小文字16進64桁の SHA-256。定義には実際の引数や期待条件も含める。出力なしを確認した場合は空の一覧を固定できる。未確認を空で補わない。
- `record` は原本の SHA-256 と、実行情報を含めたダイジェスト `evidence` を持つ。親が原本と記録を対応させて Git 外の非共有領域に保存する。集約を待たず失敗・停止未確認も残し、再試行は新しい世代と参照にする。台帳や公開先に生ログを載せない。ダイジェストでは原本と記録を同時に偽造した場合や、欠けた履歴の存在を検出できない。

## 再集約する

`plan` は信頼する案件定義と必須一覧から作った依存順の検査計画。原本が保存されたものだけから計画を作ると、未実行の検査を見落とす。親が同じ計画の実行結果 `results`、最新の実行条件を再確認した `contexts`、独立に確認した適用外の根拠 `reasons` を ID ごとの Map に用意する。過去の成功に合わせて世代を選ばない。

```js
import { assembleCheckProof, mapCheckTarget } from './scripts/lib/check-proof.mjs';
import { finish } from './scripts/lib/work.mjs';

const checks = plan.map(spec => ({
  ...spec,
  state: results.get(spec.id)?.state ?? 'unconfirmed',
  current: contexts.get(spec.id),
  notApplicable: reasons.get(spec.id),
}));
// runs は同じ対象の { record, output } の配列。output は保存した原本のバイト列。
const proof = assembleCheckProof(target, checks, runs, inspect);
if (!proof.input) throw new Error(proof.problems.join('\n'));

// コミット後に Git と PR の現物を再確認し、既存の終了判定へ渡す。
const mapping = mapCheckTarget(target, final, pr);
const result = finish({ work, edits, ...proof.input, reviews: { ...reviews, mapping },
  roles, findingDispositions, outstanding });
```

`inspect(id, output)` は案件の信頼済み同期関数。原本を解析し、末尾までの取得確認 `complete`、案件の期待条件を満たすかを示す `accepted`、総数 `total`、成功 `passed`、失敗 `failed`、スキップ `skipped` を返す。例えば別々に取得した総数と明細の件数を渡す。終了値だけから合否や件数を作らない。解析不能なら例外にできる。

同じ検査と世代の重複、参照の再使用、対象の混入は拒否する。原本の到着順は問わない。結果の `history` で各世代の参照・終了状態・解析結果と現世代かを追える。現世代の `passed` で、停止済み・終了値0・原本と条件の一致・総数と内訳の一致・成功1件以上・失敗0件・案件条件の充足を確認したものを `tests` に入れる。`count` は成功数。任意の検査の失敗も、それに依存する必須検査を無効にする。

停止確認は全実行に必要。旧世代、任意検査、今回の適用外も含めて、原本・記録のダイジェストが一致し `stopped: true` のときだけ `history` の `stopVerified` が true になる。一つでも確認できなければ終了入力を返さない。親が実際の停止と保存記録を[復帰手順](space-phases.md)に沿って照合し、未確認の履歴を消さずに根拠を回復する。停止を確認した過去の失敗や途中出力は、再試行の成功を妨げない。

親が未起動を確認したときは `current` を省き、`not-run`、`start-failed`、`target-unavailable` または根拠付きの `not-applicable` を渡す。それ以外は任意検査にも現世代の停止記録が必要。起動の有無が分からないときは `unconfirmed` とし、未起動と推定しない。

正当な `not-applicable` は `current` を省き、根拠の SHA-256 を `notApplicable` に渡す。終了判定の成功件数には数えない。必須の実行がゼロの場合や不足があれば `input` は null になり、`problems` に原因が残る。識別情報や計画が不正なら例外になる。いずれも原本と条件を確認してから再集約する。

`final` はコミット後に再取得した対象一式に、親 SHA の配列 `parents`、作業先の確認結果 `clean` と、検査が HEAD に依存しないことを確認した `headIndependent` を加える。`pr` は最新の `{ base, head }`。HEAD が変わったら単一の親が検査時 HEAD で、再計算した対象 ID が変わり、ツリー・差分・実バイトが同じことを確認する。HEAD 依存なら最終版で検査を取り直す。終了判定には検査時の ID を保ち、両時点と PR の照合記録を `mapping.evidence` と結んで保存する。レビュー・CI・解放確認などは引き続きそれぞれの原本を照合する。

[架空の検査を保存して再集約し、終了判定に渡すテスト](../tests/check-proof.test.mts)で、原本の破損、旧世代の混入、依存先の変更も確認できる。
