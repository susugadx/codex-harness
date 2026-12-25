# 予約とメモリ使用量の重複を比較する

[容量管理](space.md)の実行条件は変わらない。まず各工程の停止を確認して `end` し、次の工程は改めて見積もって予約する。中断・競合・世代不明の予約を解放しない。以下の比較は開始、再開、解放の許可に使わない。

## 既存の操作で比較する

Windows の信頼済みの Node.js 呼出元で、既に行うメモリ付きの `start`、`resume`、`before` に通知先を付ける。次は既存の `before` で使う例。台帳、世代、ドライブ、該当時の WSL 観測を従来どおり用意する。比較のために予約操作を重ねない。

```js
import { spaceRoot } from './scripts/lib/space-book.mjs';
import { spaceCommand } from './scripts/lib/space.mjs';

const counts = { observed: 0, unknownMemory: 0, candidateOnly: 0 };
function observeComparison(row) {
  if (row.simulated) return;
  counts.observed++;
  if (row.physicalRemainingBytes === null || row.commitRemainingBytes === null) counts.unknownMemory++;
  if (row.candidateOnly) counts.candidateOnly++;
}

function before(directory, lease) {
  return spaceCommand({ root: spaceRoot(), observeComparison }, 'before', directory, lease);
}
```

- 同じ排他中に確定した測定値・自分の予定・自分以外の有効予約とディスクを含む判定を使う。メモリは別ドライブ・WSL も含む。保存と解錠に成功してから比較し、通知する。例外、競合、保存失敗で操作が確定しない場合は通知しない。通知先は集計に限り、操作を再実行しない。通知先の例外や非同期の失敗で操作の成否は変えず、通知の完了は待たない。通知の欠落は未確認とする。
- CLI の引数・応答・終了値や予約簿の形式は変わらない。通知は件数、判定理由、バイト数、比較の区分だけ。入力、識別子、プロセス情報、生ログを保存しない。通知を省けば比較しない。
- `unused`、`running`、`unknown` は他の有効予約のうち未使用、実行中、状態未確認の件数。実機では現在の計測から各予約の実行状態・帰属は分からず、全件 `unknown` で補正はゼロ。直前判定の成功だけで起動済みとしない。差引後の余力が欠測なら候補も null。

## 架空の同時観測を再生する

[試験例](../tests/space-comparison.test.mts)では`simulateReservations(observation, evidence)` に一回分の架空の観測と証拠を渡す。観測には `observationId`、測定値 `sample`、自分の予定 `plannedBytes`、他の有効予約 `others`、ディスクや並列制限による優先理由 `blocker`（なければ `null`）を含める。現行判定と補正候補を同じ内訳から計算する。結果は `simulated: true`。予約操作から証拠を渡す入口はない。

1. 測定ごとに一意な `observationId` を使う。各予約の `owner`、`generation`、工程 `stage`、予約量 `memoryBytes` と同一観測の証拠を照合する。証拠は未使用なら `state: 'unused'`、実行中なら `state: 'running'`。未確認分は証拠を省く。
2. Windows の予約だけに帰属する排他的な割当 `allocation` が明らかな場合に限り `source: 'exclusive-windows'` を使う。物理 `physical` とコミット `commit` ごとに、既に空きに反映された下限 A を `reflectedMinBytes`、今後さらに必要な上限 D を `additionalMaxBytes` とする。いずれもバイト単位の非負の安全整数。合計使用量の増減、他アプリ、WSL 共有分からは推定しない。
3. 予約量 R のうち `min(A, max(0, R - D))` だけを各余力に戻す候補を計算する。未使用・帰属外・証拠不足の行は全額を差し引く。排他的な割当を申告したのに割当 ID がない、未使用や WSL の予約に申告した場合は、その観測全体の補正を見送る。時点や所有の矛盾、重複割当、予約超過 D > R などでは、その観測全体の補正を見送る。
4. 現行の全体判定が物理またはコミット不足であり、候補で両方の余力が正のときだけ `candidateOnly` を数える。ディスク不足・並列制限・不明は覆さない。例えば R が 500、物理の A が 350、D が 250 なら候補は 250。コミットの A が 320、D が 100 なら候補は 320。元の余力がそれぞれ −200、−300 なら 50、20 になり、短縮の可能性がある観測は 1 件となる。

同じ工程で繰り返した観測も各 1 件で、工程数や短縮時間には換算しない。模擬と実機を分けて集計し、実際の待ち時間・開始・終了・不足は別に工程記録で確認する。実機での帰属と追加需要の保証、隔離した同時実行での急増・中断復旧・過剰許可の検証、従来判定への切戻しを確認するまで自動補正は行わない。
