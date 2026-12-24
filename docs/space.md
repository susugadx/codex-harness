# 並行作業の空き容量と一時生成物

Codex と Orca の親は、同じ Windows ユーザー、同じホーム、同じ固定版の `scripts/space.mjs` を使う。コマンドが容量を測り、予約を排他し、保留を終了値に反映する。組み込みの試料生成も直前に判定する。端末で直接実行した処理や別ユーザーの作業は制限できない。常駐監視・アプリ起動時のフックはない。実際の開始と終了、見積もり、正しいドライブと証拠を確認するのは親。キャッシュの共有範囲や検証環境の分離を変えない。

## 仕事の開始と再開

Windows の Node.js 26 と PowerShell 7.4 以上を使う。Program Files 配下の信頼できる `pwsh.exe` を PATH から使用する。非共有のローカルホームで、一度だけ `node scripts/space.mjs init` を実行する。既存領域を上書きしない。引数に指定する台帳は [createLedger の保存先](work.md#編集前の予約と回収)の絶対パス。作業先のルートと実ドライブの対応を確認する。例えば別ボリュームをマウントしたフォルダーでは、格納先に対応するドライブ文字を使う。判別不能なら重い処理を始めない。

現行の実行ポリシーで `scripts/SpaceScratch.ps1` を実行できることが必要。`init` は予約簿を作る前にホームの固定ドライブで計測を試す。`measurement-unavailable` の場合はドライブ、PATH、PowerShell の版と実行ポリシーを確認する。例えば Restricted ではスクリプトを実行できない。設定を変更したり制限を迂回したりせず、未確認の間は重い処理を保留する。既に初期化済みなら `check` で対象ドライブを確認する。

一括の見積もりで待つ前に、必要な検証を維持したまま [工程ごとの予約と検査の引き継ぎ](space-phases.md) が使えるか確かめる。各工程で `start` と `before` を通し、実際の停止と解放を確認してから次を予約する。再開時は最新の対象、入力、依存、環境、成果物と検証原本を照合する。全再検証が必要な場合は成功を引き継がない。

次はどちらのアプリの Windows 端末でも使える例。既存の試行 `build` に、作業先と一時出力を合わせて 2 GiB の追加書き込みと、余裕を含めて 3 GiB の追加メモリを見込む。仕事の開始時は `check` から使える。重い処理は一つずつ `start` し、同じ試行で重ねない。別ボリュームも使う場合は対象ごとに別試行で予約をそろえる。

```powershell
$cli = 'C:\tools\harness\scripts\space.mjs'
$dir = 'C:\private\sample-ledger'
$volume = @{ drive = 'C'; system = 'windows' }
$volume | ConvertTo-Json -Compress | node $cli check
# 以下は仕事と試行を予約した後に使う。
$key = @{ workId = 'Sample'; attempt = 'build' }
$start = $key + $volume + @{ bytes = 2GB; memoryBytes = 3GB }
$json = $start | ConvertTo-Json -Compress | node $cli start $dir
if ($LASTEXITCODE -ne 0) { throw $json }
$lease = $key + @{ drive = 'C'; generation = ($json | ConvertFrom-Json).generation }
$json = $lease | ConvertTo-Json -Compress | node $cli before $dir
if ($LASTEXITCODE -ne 0) { throw $json }
# ここで予定した処理を実行する。中断や終了不明では解放しない。
```

- `start` の成功結果を仕事記録に残す。編集回収後の正式検査にも完了済み試行から別の予約を取れる。再開時は `$key` だけを同様に `status $dir` に渡し、稼働・所有と `active` な世代を照合する。既存の `$lease` で `resume $dir`、実行直前には `before $dir` を呼ぶ。値を再計測し、自分の予約を一度だけ差し引く。再開に成功しても元の処理を二重起動しない。
- 終了値 0 のときだけ該当操作が成功。2 は容量判定での保留、1 は排他競合や記録・証拠の不備などで未確認。標準出力の JSON を確認し、不明、失敗、応答の欠落で重い処理に進まない。`check` は予約を取らず、`status` は実測しない。これらは開始許可にならない。
- 予定を超えそうなら追加作業を止め、停止確認後に終了し、新しい見積もりで予約し直す。全工程が止まったら成功・失敗にかかわらず次で解放する。中断や所有不明を時間経過で解放しない。

```powershell
($lease + @{ stopped = $true }) | ConvertTo-Json -Compress | node $cli end $dir
if ($LASTEXITCODE -ne 0) { throw '解放未確認。status と原本を照合する' }
```

`end` と `status` では開始時の `start`、最後の復帰判定 `resume`、最後の直前判定 `before`（試料生成時を含む）、解放後の `after` を区別する。復帰・直前の判定がなければ null。各時点の実測、予定量、他の予約、判定、候補の有無を記録する。仕事終了時にも `check` と各試行の `status` を確認し、解放漏れ、結果不明の処理は [終了判定](review-evidence.md#使い方)の `outstanding` に残す。意図して残した試料は用途と保管理由を記録する。予約の解放、検査の合格、統合後の受入、整理は独立した操作。

### 仕事台帳が上限に近いとき

仕事台帳を更新する側も同じ Windows ホームと同じ版を使う。試行の追記や回収で保存後の台帳が 8 MiB を超え、同じ台帳の容量予約が有効なら、更新は `SPACE_RESERVATIONS_ACTIVE` で保留される。原本を残したまま各処理の停止を確認し、すべての予約に `end` を行う。`status` の結果を保存してから保留された更新を再試行する。停止を確認できない場合は回収も保留する。

上限を超えた後は、新規の容量予約・履歴照会・試料整理を含め、この台帳を容量コマンドで扱えない。証拠を削って縮めず、試料は残す。予約簿が破損している場合も上限を超える更新を保留する。

## 判断と WSL

ボリュームを識別できなければ `check` の `active` と `windows.reservedBytes` は null。識別できれば空きの計測に失敗しても件数と予約量を返し、予約がないときは 0 になる。同じボリューム・仕事・試行・有効世代と停止を確認した `end` は空きが不明でも予約簿の保存成功で解放する。その場合は `after.windows.freeBytes` が null、判定は unknown。欠測中は重い処理と試料の生成・整理を保留する。

`windows` と、該当時の `wsl` に、空きの実測値 `freeBytes`、他の予約 `reservedBytes`、当該予定 `plannedBytes`、両方を引いた `remainingBytes` を返す。既存の予約は一部を書き込み済みでも全量を差し引く。空きの変化や見積もり誤差まで防ぐ保証はない。

| 差引後 | level | 親の対応 |
| --- | --- | --- |
| 50 GiB 以上 | normal | 通常 |
| 30 以上 50 未満 | suggest | 整理候補を確認 |
| 20 以上 30 未満 | warn | 警告を報告し整理を優先 |
| 10 以上 20 未満 | limit | 同時に重い処理は一つまで。二つ目は parallel で保留 |
| 5 以上 10 未満 | hold | 新規の大容量処理を保留 |
| 5 未満 | recover | 回復を最優先 |
| 未計測・計算不能 | unknown | 重い処理を保留 |

軽量な調査・回復は続けられる。重い処理の `bytes` は正の整数で、見積もり不明を 0 にしない。例えば 26 GiB に 9 GiB ずつの二件を出すと、最初は 17 GiB で許可、二件目は 8 GiB で保留。

WSL 内部に書く場合だけ、**既に起動中の対象の WSL 端末で**、書き込み先のファイルシステム上から `node /path/to/scripts/space.mjs observe-wsl` を実行する。出力の JSON オブジェクトを Windows 側の `observation` に渡す。`check` と `start` は `system = 'wsl'`、`drive` は仮想ディスクを置く Windows ドライブ。以後も `resume`、`before`、`end` ごとに取り直す。30 秒を超えた値、未来の値、欠測は不明。ゲスト側では全 WSL 予約を保守的に合算し、ホスト側では同じボリュームの Windows と WSL の予約を合算する。どちらかが保留なら進めない。WSL の起動、仮想ディスク操作、観測値の出所の自動認証は行わない。Windows に直接書くマウント先では Windows の判定を使う。

## Windows のメモリと順番待ち

重い処理では `start` に `memoryBytes` を付ける。物理メモリとコミットの両方をまかなえる追加ピークに、ほかの作業と見積もり誤差の余裕を含め、バイト単位の正の安全整数で渡す。ディスクの `bytes` とは別に見積もる。見積もれない間は軽量作業を進める。同じ世代では変更できない。

同じ排他中に信頼済みの PowerShell からローカルの CIM を読み、毎回 `memory.sample` に物理空き `availableBytes`、現在のコミット量 `committedBytes` と上限 `commitLimitBytes`、ページファイル全体の割当 `pageFileBytes` と使用量 `pageFileUsedBytes` をバイト単位で返す。ページファイルは MiB 単位の観測を換算する。ファイル名やプロセス情報は保存しない。ページファイルが増減しても、新しいディスク空きとコミット上限を使い、変化量は二重に差し引かない。将来の拡張は当てにしない。各測定や処理開始の間の変化は防げない。

Windows の全ドライブ・全 WSL にまたがる他の有効予約の合計 `memory.reservedBytes` と、今回の `memory.plannedBytes` を以下からそれぞれ差し引く。再開時も自分の予定は一度だけ数える。既に一部を使用中でも予定は全量を見込む。

| 判定対象 | 差引後 | 0 以下で保留する理由 |
| --- | --- | --- |
| 物理空き | `physicalRemainingBytes` | `physical-memory` |
| コミット上限から現在量を引いた余力 | `commitRemainingBytes` | `commit-limit` |

欠測、計算不能、見積もりのない他の有効予約があれば `memory-unknown` で保留する。ディスク側も保留なら全体の `reason` はディスクを優先し、メモリは `memory.reason` で確認できる。`check` と解放後の `after` は追加予定ゼロで観測する。全体の判定は従来どおりディスクについて返すため、メモリの不足・不明は `memory.reason` を見る。

メモリとディスクの同時計測がタイムアウトした場合や、有効なディスク空きが返らなかった場合は、ディスクだけを一度取り直す。取り直せてもメモリは不明のままとし、メモリ付きの処理は保留する。ディスクも測れなければ全体の判定は `unknown` になる。

`start` が保留なら予約は増えない。他の処理が終わるなど状況が変わったら取り直す。`resume`、`before`、`generate` の保留では既存の世代を維持する。軽量作業を進め、回復後に同じ予約で再判定する。自動起動や先着順の保証はない。`status` は実測せず保存記録を返す。メモリが測れないときも所有・ボリューム・世代と停止を照合して `end` できる。検査自体を省略しない。

旧形式の `memoryBytes` 省略は互換用。旧形式同士はディスクだけを判定し、メモリ不足を防げない。新旧混在はどちらを先に予約しても後続を保留する。同じ版のコマンドで旧処理の終了と解放を確認してから切り替える。旧版のスクリプトとの同時使用は避ける。予約簿は更新中の旧行に従来どおり 4 KiB、新行に 6 KiB 以上の保存余地を確保する。

## 試料の生成と整理

実行できるのは、実行中の試行に対して `generate` が専用領域に新規作成した使い捨ての試験入力だけ。Windows の予約と専用領域が同じボリュームであること。1 世代 1 件、1 バイトから予約量以内、最大 16 MiB。内容は世代と改行を繰り返した再生成可能なデータ。任意のファイルを後から登録する入口は設けない。

生成前に、整理に必要な検査・レビュー済みの先端・統合と受入の証拠を用意できるか確認する。旧4経路の台帳に `editBase` がなくても使える。旧形式の技術完了だけでは整理できない。`reviews` を含む正式な終了判定と、同じ先端への個別確認が必要になる。

```powershell
($lease + @{ size = 4096 }) | ConvertTo-Json -Compress | node $cli generate $dir
```

`status` で作成元の試行に結び付いた種別、ファイル名、サイズ、実体、ハッシュ、状態を確認する。候補表示までを基本とする。`end` の `candidate` は記録上の候補で、実行可否は改めて確認する。次の入力は本人管理下の原本から用意し、Git や外部サービスへ送らない。

1. `$lease` に `evidence` と `confirmation` を加える。`evidence` は [finish の入力](review-evidence.md#使い方)を使い、必須検査と `reviews`、所見の処置 `findingDispositions`（ゼロ件なら `[]`）を含める。終了時の `work` は全文で渡すか、下記の `workDigest` に置き換える。
2. `confirmation` に同じ `generation` とレビュー済みの `head`、その世代と先端に対応する次の各原本の SHA-256（小文字 64 桁）を入れる。`merged` は統合、`accepted` は受入、`checked` は試料を使った検査の完了、`unused` は利用終了、`disposable` は再現・証跡や未保存成果を含まず廃棄できること。親が原本と現状を照合する。スクリプトは参照の形式と対応、技術完了を確認し、本人の意思や各原本の真偽までは証明しない。
3. JSON を標準入力から `node $cli plan $dir` に渡す。内容と実体、排他取得を検査し、ファイル名・用途・サイズと計画のダイジェスト `plan` を返す。削除しない。
4. 本人が専用領域・種別・その一件の計画を明示承認し、全条件がなお有効な場合だけ、同じ入力に `approval` として承認済みダイジェストを加え `node $cli apply $dir` に渡す。自動で結果を承認に流し込まない。実行直前まで再照合し、排他ハンドルで検査した一件だけを処理する。回収結果は `freeBefore`、`freeAfter` と実測差 `deltaBytes`。差には他の書き込みも含まれ、負値や欠測もあり得る。

### 終了時の台帳を参照で渡す

終了判定時に保存した入力を `saved` として、Node.js で次のように作る。現在の台帳から参照を作り直さない。

```js
import { createHash } from 'node:crypto';
const { work, ...rest } = saved;
const workDigest = createHash('sha256').update(JSON.stringify(work), 'utf8').digest('hex');
const evidence = { ...rest, workDigest };
```

`plan` と `apply` はどちらもロック中の台帳と照合し、その台帳で終了判定を取り直す。全文と参照の併記・欠落、台帳変更、先端の不一致、検査・処置の不足は `evidence-required` で保留。承認後に入力が変わったら計画と個別承認も取り直す。

標準入力は改行を含めて UTF-8 で 2 MiB 以内。`plan` は空白を省いた JSON に `approval` を加えても収まるか確認する。上限超過は `input-limit` で保留し、参照形式でも収まらなければ証拠を削らず試料を保持する。

## 保存失敗と中断

試料の生成が `creating` のまま中断した世代では `resume` と `before` を未確認として保留する。`status` で状態を照合でき、停止確認後は `end` で予約だけを解放できる。未確認の試料は保持する。

競合・通信断時は同じ実行を繰り返さず `status` と原本を確認する。`creating`、`deleting`、残留ロック、記録破損・欠落は処理中か中断かを自動判断しない。先行プロセスと書き込み終了、実体と原本を確認できるまで保持し、初期化・手編集や削除で解消しない。[安全条件](../SECURITY.md#容量管理)に従う。

予約簿を更新できなかった場合、今回作成した保存途中のファイルを安全に回収できなければ `pending-save` で保留する。`space.pending` が残る間は重い処理も予約簿の更新も止め、読み取れる場合は `status` に `pendingSave: true` と原本の状態を返す。親が原本と作業の停止を再確認し、個別に復旧を判断する。保存の失敗を解放成功として扱わない。
