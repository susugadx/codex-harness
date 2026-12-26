# 検査計画の作成と実行

案件の検査定義から依存順の計画を作り、同じ入口で一度ずつ実行する。検査を追加・更新しても、組み立てや起動順の処理を書き直さない。入口は `scripts/lib/check-plan.mjs` の `planChecks` と `executeChecks` の2つ。専用の CLI はない。

## 案件と共通処理の分担

| 案件が管理する | 共通処理が担う |
| --- | --- |
| 検査 ID、必須・任意の区別、依存 | 定義の検証、依存順の決定 |
| 必須検査の ID 一覧 | 定義との完全一致の確認 |
| コマンド、引数、必要条件、期待する結果、環境ごとの違い | 一度ずつの呼び出しと、下流の見送り |
| 対象の取得、起動・停止の確認、原本の保存、成否の判定 | 検査ごとの状態を定義と同じ ID で返す |

定義と実行関数は、親が確認した信頼できる案件のコードから渡す。Issue 本文、取得データ、検査の出力から ID・コマンド・引数・関数を選ばない。必須検査の一覧は検査定義とは別に管理し、定義の `required` から作らない。同じ値から作ると、定義から消えた必須検査を検出できない。

## 使い方

次は架空の案件の例。`checks` と `requiredIds` は案件が管理し、`runCommand` は案件の信頼済みの関数、`target` は案件が決めた `local` か `ci` とする。

```js
import { executeChecks, planChecks } from './scripts/lib/check-plan.mjs';

const requiredIds = ['build', 'browser'];
const checks = [
  { id: 'build', required: true, needs: [], args: () => ['run', 'build'] },
  { id: 'browser', required: true, needs: ['build'],
    // ローカルに対象がない理由は案件の定義と検証記録に残す。
    args: target => target === 'ci' ? ['run', 'test:browser'] : null },
];
const definitions = new Map(checks.map(check => [check.id, check]));

const plan = planChecks(checks, requiredIds);
console.log(plan); // 実行前に順序・必須・依存を確認する。

const results = await executeChecks(plan, async ({ id }) => {
  const args = definitions.get(id).args(target);
  if (args === null) return { id, state: 'not-applicable' };
  return { id, state: await runCommand(id, args) };
});
```

ローカルと CI は同じ定義と一覧を渡す。計画の内容と順序は環境によらず同じで、違いは案件側の引数と結果の状態に表れる。環境ごとに定義を間引かない。

## 計画

`planChecks(specs, requiredIds)` は `{ id, required, needs }` だけを写した変更不可の計画を返す。依存の解けた検査のうち、定義順で最初のものから並べる。次の場合は例外にし、計画を返さない。

- ID が英数字・`_`・`-` の1〜80文字でない、`required` が真偽値でない、`needs` が配列でない
- 検査定義、必須検査の一覧、一つの検査の依存のいずれかに重複がある
- 必須検査の一覧と `required: true` の検査が完全に一致しない
- 依存先の定義がない、または依存が循環している
- 必須検査が0件

必須0件は、一覧の取得漏れと区別できないため常に拒否する。変更内容によって対象がない場合は、必須検査を定義に残し、実行時に `not-applicable` を返す。

## 実行と結果

`executeChecks(plan, run)` は、同じプロセスで `planChecks` が返した計画だけを受け付ける。複製や一部を抜いた計画は、何も起動せず拒否する。別のプロセスでは同じ定義から計画を作り直す。

結果は計画と同じ順・件数の `{ id, required, state, blockedBy }`。`run` は `{ id, state }` を返す。

| `state` | 意味 | 下流 |
| --- | --- | --- |
| `passed` | 期待する結果を確認した | 進む |
| `not-applicable` | 正当に対象がないと確認した | 進む |
| `failed` | 検査が失敗した | 見送る |
| `target-unavailable` | 対象を取得できなかった | 見送る |
| `start-failed` | 起動できなかった | 見送る |
| `not-run` | 起動していない。依存が原因なら `blockedBy` に直接の依存先が入る | 見送る |
| `unconfirmed` | 結果または停止を確認できない | 見送る |

- 終了コード0でも、実行件数が0件など期待する結果を確認できなければ `passed` を返さない。対象を取得できないことを `not-applicable` にしない。
- `run` の例外、異なる ID、未知の状態は `unconfirmed` にする。例外なら `error` に元の値が入る。私的情報を含み得るので、そのまま公開しない。
- 失敗しても、影響を受けない検査は続ける。並列には実行しない。続行できない事情があれば、`run` が残りに `not-run` を返す。
- 時間制限と子プロセスの停止は `run` が扱う。応答が返るまで次に進まない。

全体の合否は返さない。受け取る側は必須検査の全 ID と結果を照合する。`not-applicable` は合格に読み替えず、対象がない根拠を確かめる。それ以外の `passed` でない必須検査が残れば完了にしない。

## 中断後の再開と容量予約

進捗と原本は `run` が検査ごとに保存する。再開時は同じ定義から計画を作り直す。`run` は保存済みの結果を対象・入力・環境・依存先の成果物と照合し、引き継げる場合だけ起動せずに返す。共通処理は、返された結果が今回の実行か先行結果かを判別しない。照合には[工程の引き継ぎ](space-phases.md#待機再開時に引き継げる成功を調べる)を使える。

容量の予約が必要なら、`run` の中で[一工程の実行](space-phases.md#一工程を実行する)を呼ぶ。`held` は `not-run`、`unconfirmed` は `unconfirmed`、`released` は `success` と原本に応じた状態に対応付ける。

予約、再開の可否、レビューと終了の判定は[仕事の台帳](work.md#親が使う記録と終了判定)などの既存の手順で行う。検査がすべて `passed` でも、それらを代替しない。
