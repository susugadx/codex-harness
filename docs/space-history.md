# 工程ごとのメモリ観測

[容量管理](space.md)の予約と直前判定を通った工程について、同じ条件の次回の見積もりに使う。処理中にだけ Windows ホストを計測する。予約量や実行可否を自動で変えない。予約簿の形式も変えず、要約は既存の非公開の仕事記録で扱う。

## 計測する

1. 親が `start` の世代と `before` の成功を照合し、予定した工程を開始する。`start` で保留されたら世代はない。待機理由と再判定の結果を仕事記録に残す。`before` の保留や起動失敗などで実行していない場合も、実行中の不足と分ける。
2. Windows の PowerShell 7.4 以上で、親が今開始したローカルの子を表す `[System.Diagnostics.Process]` を直ちに渡す。下の `$harness` は照合済みの固定版、`$lease` は当該予約、`$child` はその子のオブジェクト。呼び出しは同期的なので、標準出力やエラーをリダイレクトする場合は先に並行して読み取れる状態にする。

```powershell
$measurement = $null
try {
    $measurement = & "$harness\scripts\Measure-SpacePhase.ps1" -Child $child -Generation $lease.generation
} catch {
    $measurement = $null
}
```

3. 計測の終了・失敗から処理の停止を判断しない。親が子の終了値、関連する子孫・WSL の処理を含む全体の停止、予約の所有を確認し、通常どおり `end` を実行する。中断して稼働が不明なら解放・再起動しない。停止を照合し解放できたら、同じ仕事・試行の `status` から当該世代の行を取得する。
4. 次の例の `row` はその行、`generation` は開始時の世代、`measurement` は上の計測結果を JSON にして読み込んだ値。測定していない、途中で中断し結果を回収できない場合は明示的に `null` を渡す。

```js
import { summarizePhase } from './scripts/lib/space-history.mjs';

const summary = summarizePhase(row, {
  generation, measurement, outcome: 'success', interference: 'unknown',
  conditions: { phase: 'rust', environment: 'windows-x64', parallelism: 2,
    cache: 'cold', build: 'release', dependencies: 'lock1' },
});
```

`summary` を世代ごとに一件、非公開の仕事記録で元の実行結果と結び付ける。見積もりに渡すのは `summary.observation`。再読込で同じ世代を重複計上しない。実行の有無や子と予約の対応は親が照合する。解放済み、直前の許可、世代・予定量の一致を確かめられない行や、予定量のない旧予約からは要約を作れない。生成時の例外は原本と照合し、別の世代やゼロで補わない。

## 条件と結果

- `phaseConditions` は条件の文字列に既存の ID 規則（半角英数字・ハイフン・下線の 1～80 文字）、`parallelism` に正の安全整数を使う。工程には Rust、DB、Web、Node、Python、ローカルレビューなどを区別する ID を使う。OS・WSL とアーキテクチャ、並列度、キャッシュ、初回か差分かを含むビルド条件、依存版が違えば条件を分ける。例えば Rust の差分ビルドは `cache: 'warm', build: 'incremental'`、WSL なら `environment: 'wsl-x64'` とする。依存更新で同じ ID を使い回さない。氏名、実パスやコマンドは入れない。
- `outcome` は実行結果の成功、失敗、中断、実行中のメモリ不足、不明に対応する `success`、`failure`、`interrupted`、`shortage`、`unknown`。不足は診断などで確認する。失敗・中断も残す。他の作業の影響は、影響なしを確認できたら `clear`、影響ありなら `present`、不明なら `unknown` として `interference` に渡す。他の予約がゼロでも他のアプリの影響はあり得る。

## 観測値の意味

- `before` と `after` は実行直前と解放時の `memory.sample`。予約時点の古い空きや予約差引後の値は使わない。`during` は物理空きの最小値、コミット量の最大値、各観測時点でのコミット上限と現在量の差の最小値をバイト単位で持つ。ページファイルの増減は再加算しない。
- `physicalBytes` は開始時の物理空きから実行中の最小値を引いた量、`commitBytes` は実行中のコミット最大量から開始時の量を引いた値。負ならゼロにする。開始または実行中の値がなければ `null`。ホスト全体で観測できた変化であり、特定工程の消費量を証明しない。WSL の共有分や他アプリの変化量を差し引かない。
- `during: null` は結果なし。`samples` は有効な観測数、`missing` は測定エラー数。両方ゼロなら観測前に子が終了した場合などに該当する。`maxGapMs` は計測中の最大空白で、初回までと最後の観測後の空白も含む。観測後に最大 1 秒待つ。前後の欠測、観測なし、測定エラー、または観測が一回以上抜け得る 2 秒超の空白があれば `complete: false`。これは観測の粗さに関する目安であり、処理の時間制限には使わない。`complete: true` でも観測間の急増は見逃し得る。
