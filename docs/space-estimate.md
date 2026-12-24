# 工程別のメモリ推奨量を比較する

`estimatePhaseMemory` は終了した世代から、次に同じ条件で行う工程の予約量をバイト単位で提案する。現在の空き、待ち時間、他の予約によって提案を小さくしない。表示と比較に限り、[現在の予約と直前判定](space.md#windows-のメモリと順番待ち)はそのまま使う。

## 観測の選び方

本人管理下の仕事記録から `summarizePhase(...).observation` を世代ごとに一件ずつ渡す。失敗・中断・不足・欠測や他の作業の影響も含め、成功した回だけを選ばない。予約簿に観測履歴を追記しない。

- 工程 `phase`、OS・WSL・アーキテクチャ等の環境 `environment`、並列度 `parallelism`、キャッシュ `cache`、ビルド条件 `build`、依存構成 `dependencies` がすべて一致した世代を使う。文字列は大文字小文字を区別する。別条件の件数は `unmatched` に出る。
- 案件や対象、入力規模が違うときは履歴を分けるか、工程やビルドの識別子を分ける。無関係な環境や依存の版に同じ識別子を使わない。識別子に実パスや機密を入れず、対応が確認できない回は同条件として扱わない。追加のキーは比較に使われない。
- 世代の重複や不正な数値、列挙値などは別条件の行を含めて例外になる。元記録と照合してから比較する。

## 表示例

次は架空の例。リポジトリのルートで Node.js の ES モジュールから呼び出す。単位は 1 MiB = 1,048,576 バイト。例では高頻度の観測とのピーク差を 8 MiB、同時に生じ得る別の追加需要への余裕を 24 MiB と仮定した。両方とも呼び出し側で根拠に合わせて指定する。

```js
import { estimatePhaseMemory } from './scripts/lib/space-estimate.mjs';

const MiB = 1024 ** 2;
const conditions = { phase: 'compile', environment: 'win-x64', parallelism: 2,
  cache: 'cold', build: 'debug', dependencies: 'set1' };
const first = { generation: 'a'.repeat(64), conditions, plannedBytes: 256 * MiB,
  outcome: 'success', interference: 'clear', complete: true,
  physicalBytes: 160 * MiB, commitBytes: 192 * MiB };
const second = { ...first, generation: 'b'.repeat(64), physicalBytes: 208 * MiB };
const result = estimatePhaseMemory(conditions, [first, second],
  { measurementErrorBytes: 8 * MiB, marginBytes: 24 * MiB });
console.log(result);
```

この例では観測ピーク 208 MiB、変動幅 16 MiB、誤差 8 MiB、余裕 24 MiB から `recommendedBytes` は 268435456（256 MiB）、`confidence` は `low` になる。

1. 同条件の全世代で、物理空きの減少とコミット量の増加の最大値を別々に求める。測れなかった側は `null`。ホスト全体の変動を含むため、その工程だけの消費量とは限らない。
2. 計測が完全で両方の値があり、成功・干渉なしで大きい側の増分が正の回を `reliable` に数える。その増分の最大と最小の差を `spreadBytes` とする。それ以外の世代では、その時点までの増分に加え、当初の予定の最大値 `uncertainPlanBytes` も残す。
3. 両側の最大観測値と `uncertainPlanBytes` のうち最大のものが比較上の下限 `floorBytes`。これに変動幅、測定誤差（非負）、余裕（正）を加える。各値はバイト単位の安全整数。不足した回の予定を上回る提案でも、完走に必要な量は未確認。結果別件数 `outcomes`、干渉別件数 `interference`、計測不足件数 `incomplete` も確認する。
4. 同条件なし（`no-match`）、有効な成功ピークなし（`no-reliable-peak`）、合計が安全整数を超える（`overflow`）場合は `recommendedBytes: null`、信頼度 `none`。下限が表示されても予約量の代用にはできない。少数や問題の混在は `low`、同条件の全件が有効な成功ピークで 3 件以上なら `moderate`。3 件は表示上の目安に限る。確率や実行・適用の条件を表さない。

## 現行判定と実績を照合する

次の実行前に、それ以前の履歴だけで提案を固定する。現行の予定と実際の `start`・`before` の測定、他の予約、判定を残す。同じ測定値と他の予約を固定して提案を差し引いた場合の物理・コミット両方の残量を別に計算し、いずれかが 0 以下なら不足、測定や予約が不明なら未確認とする。ディスクや他の開始条件も維持する。比較のために二重予約や追加起動はしない。

現行判定で実行した回の結果、観測ピーク、終了時の回復と提案を照合する。不足・異常終了、ピーク超過、見積もり過大による待機を分ける。保留された回の完走可否や待機短縮は推測に留め、実績に数えない。新しい同条件の回で繰り返し比較し、負荷の急増や競合時を含む安全性と過大見積もりの改善、切り戻し方法を確認できた条件だけを将来の適用検討に回す。条件が変われば改めて照合する。
