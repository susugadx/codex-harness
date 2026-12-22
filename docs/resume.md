# Codex と Orca で同じ仕事の再開を照合する

本人から明示的に統括を任された親が使う。仕事ごとに追跡する編集試行を一つ選ぶ。どちらの端末でも同じ非共有の仕事記録・作業先・試行台帳を開く。台帳のない相談、別の仕事、他案件の権限は対象外。

## 起動・通知・復帰の順序

1. [仕事記録](../templates/work-item.md)の本人指示・出典、変更と停止、統括・指示担当・実担当、対象と禁止事項を原本と照合する。通知は確認のきっかけに限る。過去の通知の入力やトークンを新しい値に差し替えて再送しない。
2. 追跡中なら `show` を行う。本人停止・撤回・許可不足は該当部分を保留。技術判断は現統括が[設計再評価](work.md#設計への介入と受入の例)・必要な新規顧問への相談・所見の採否を行い、反例と正常対照、決定・理由・撤回条件を仕事記録に残す。許可内ならその場で次の操作に進む。担当は判断を代行しない。
3. [起動停止条件](work.md#親が使う記録と終了判定)、担当の実際の稼働、未回収の指示・書き込み、依存、実物の差分、[容量](space.md)を確認する。不明なら照合を続ける。全体に及ぶ制限がなければ、本人判断待ちに依存しない別の仕事を進める。
4. 現統括だけが `claim` を行う。終了値 0 かつ今回の応答で `claimed: true` のときだけ、最新の本人指示と対象を再確認して同じ担当・試行の作業を続ける。委任先の再開には既存の[送達確認](work.md#指示と実行の照合)も行う。実行中・送達不明なら重ねない。

コマンドは担当やアプリを起動せず、指示も送らない。自動なのは呼び出した時点の照合と一回の確保。担当が終わったら親が実際の結果を回収する。通知の配送、長時間の無人起床、実際の停止と本人性の確認は含まない。

再開確保は編集予約の代わりにはならない。編集前には実際の予定パスを使って通常の `checkEdit` を行う。

## 共通コマンド

Node.js 26 で `node scripts/resume.mjs 操作 台帳の絶対パス Gitルートの絶対パス` に UTF-8 JSON を一件渡す。例は PowerShell。参照は非公開の仕事記録の該当箇所を一意に引ける英数字・ハイフン・下線の 1〜80 文字。作業先の実体・仕事 ID・開始値は変更しない。

```powershell
$cli = 'C:\tools\harness\scripts\resume.mjs'
$ledger = 'C:\private\sample-ledger'
$root = 'C:\projects\sample'
# createLedger と reserveEdit の保存結果から、親が照合した値
$job = @{ workId = 'sample'; start = 1000 }
$key = $job + @{ attempt = 'first'; agent = 'writer' }
function Invoke-WorkContinuation($operation, $data) {
  $result = $data | ConvertTo-Json -Compress | node $cli $operation $ledger $root
  if ($LASTEXITCODE -ne 0) { throw '未確認。原本と現況を照合する' }
  $result | ConvertFrom-Json
}
# 新しい追跡を始めるとき一度だけ。既存仕事への復帰では実行しない。
$authority = @{ actor = 'owner'; lead = 'owner'; order = 1; instruction = 'request1'
  scope = 'scope1'; limits = 'limits1'; explicit = $true }
Invoke-WorkContinuation init ($key + $authority + @{ next = 'inspect'; stallMs = 900000 })
```

`show` は `$job` だけでも保存された割当を確認する。試行と担当を指定するなら両方が一致する必要がある。台帳の `state` は実行中・完了・失敗・停止。実行中に試行開始または最後の進捗から `stallMs` 以上経過したときや、保存した更新時刻より時計が戻ったときは `stalled: true` になる。停滞の疑いだけでは再開しない。

担当の回答だけでは台帳は更新されない。親が実際の進捗を確認して `progress` に新しい根拠を渡す。`record.progress` は現在の試行の直近の進捗時刻と根拠で、未記録なら `null`。統括の交代や保留、確保、回収では進捗時刻を変えない。直近の進捗と同じ根拠の再投入や時計の逆行中の進捗登録は拒否する。過去の根拠を使い回さない。

```powershell
$seen = Invoke-WorkContinuation show $job
$seen.record   # lead, order, instruction, scope, limits, attempt, agent, next, blocks, claim
# 現担当が停止し、許可・依存・設計判断と再開条件を実際に確認した場合のみ
$request = $key + @{ actor = 'owner'; token = $seen.token; order = 1
  proof = 'idle1'; next = 'fix'; authorized = $true; idle = $true
  decision = '1'; assessment = 'design1' }
$answer = Invoke-WorkContinuation claim $request
if ($answer.claimed -ne $true) { throw '再開は未確保' }
```

## 更新の使い分け

表示ファイルは任意。ある場合は正の安全整数の `reviewRound`、小文字16進64桁の `targetId`、`null` または小文字16進40桁の `head` が必要。形式の照合だけでは実際の最新 HEAD や承認を証明できない。

追跡先の変更中に表示の競合を検出したときは、旧割当と保留を維持して失敗を返す。保存後の競合では排他中に旧割当を新しい版として記録し直す。保存の中断や応答の欠落では新旧どちらの割当かを決めつけず、仕事キーだけで `show` を行い、原本と照合する。古い入力を再送しない。

表示を読み取れないときも `show` は再開記録を返し、`dashboard` は `unknown` になる。表示の確認が済むまで `claim` と `follow` は保留する。停止を記録する `hold` では、入力の `token` に `show` が返した `holdToken` を使えば、表示だけが変化しても記録できる。この値は現在の再開記録と仕事台帳に結び付いている。他の更新には使えない。

追跡中は、保留を先に `hold` で仕事の排他下に記録してから表示にも反映する。競合時は実行を止め、原本と最新状態を照合し直す。表示だけを元に戻しても保留は消えない。確保の保存中に表示の変更や破損を検出したら、成功を返さず確保を残す。未送信を原本で確認できた場合に限り `resolve` で未送信として回収する。

表示は手動更新。表示の `hold` で扱えるのは `user`、`approval`、`design`。撤回と割込みを含む全件は正本の `blocks` を確認する。表示の保留が別件なら、その根拠も正本に記録し、解消するまで消さない。

表示にも設計保留を記録した場合は、再評価後に次の順で進む。

1. 現統括が `assess` に通常の更新項目と現在の `order`、`design` に `blocks.design` の全参照の配列、`assessment` に全件を再評価した根拠を渡す。回収済みの試行でも使える。正本の設計保留だけが解除され、実行は確保されない。
2. 他の保留を残し、解消済みの内容だけを表示に反映する。もう一度 `show` で確認し、必要なら `follow` で新しい試行に切り替える。
3. 未解消の設計保留が増えたら再評価する。表示の保留がなく、現在の条件を満たせば `claim` に進む。表示を使わない場合は `claim` で再評価を記録して同時に確保することもできる。

保留理由が増えたら、順序を問わずその都度記録する。例えば本人停止中に設計の反例を見つけたら、設計保留も追加する。本人が停止を解除しても設計再評価が済むまでは再開できない。

初期化後の更新は `$key` に、現統括の `actor`、今回照合した `token`、根拠 `proof`、次の確認・操作 `next` を加える。トークンは仕事台帳や再開記録が変わると失効する。操作の前後を同じ仕事記録に残す。

再開の判断は仕事原本で一件ずつ採番する。`decision` は仕事全体で最初が文字列 `"1"`、次が `"2"` の連番。先頭ゼロや欠番は使わない。確保の保存で番号を使用済みとし、未送信の確認、統括交代、試行変更でも戻さない。応答が途切れたら `show` の `record.decision` と確保を照合する。古い指示や判断に新しい番号を振り直さない。番号だけで判断内容の新しさは証明できない。

- `progress` は新しい進捗の参照を記録する。`hold` は追加の `hold` に割込み `interrupted`、設計再評価 `design`、本人承認待ち `approval`、本人停止 `user`、撤回 `revoked` を指定。本人保留は技術判断で消せない。`blocks` は理由別の参照配列。同じ理由でも別件は別の `proof` で加える。同じ組を再登録しても増えない。`hold` と `holdRef` は優先する理由とその先頭一件の表示に限る。保留一覧は JSON で 4 KiB まで。超過や競合で更新に失敗した場合、未反映の保留を仕事記録で照合し、反映できるまで再開しない。
- `instruct` は新たな本人指示を確認したときだけ使う。新しい `$authority` の `order` を進めて出典を更新し、旧統括 `previous`、旧指示権と担当作業の引き継ぎ確認 `released: true`、受領した現統括 `accepted` を加える。`actor`、`lead`、`accepted` は受領側で一致させる。交代がなくても使える。移管だけなら保留は残す。本人が明示解除した保留だけ、`lift` に解除操作と `blocks` にある根拠の配列を指定する。撤回後の再授権は `reauthorize`、停止解除は `resume`、承認は `approve`。表示順に関係なく、例えば `"lift":{"approve":["approval1"]}` は停止を維持する。同じ指示で複数解除なら `"lift":{"approve":["approval1","approval2"],"resume":["stop1"]}` のように並べ、空配列・重複・不一致があれば全件保留。未回収の確保はそのまま残る。
- `claim` は現在の指示順 `order`、承認範囲内 `authorized: true`、未処理の送信や稼働なし `idle: true`、新しい判断の参照 `decision` を指定する。割込みをすべて解消し、設計保留には全件を再評価した参照 `assessment` も付ける。未解消があれば申請しない。[表示側](../README.md#orca-の-run-と共通台帳を一緒に表示する)の `dashboard-current.json` にも保留があれば、原本と照合して解消するまで進めない。
- `resolve` は確保後の経過を確認したときに `claim` に保存済みの `record.claim.id`、`idle: true`、`outcome` に未送信確認 `not-sent` または作業終了確認 `finished` を指定する。停止や設計保留は解除しない。
- `follow` は旧試行を回収し、[通常手順](work.md#編集前の予約と回収)で同じ作業先・役・task に新しい編集試行を予約してから、旧割当のキーと `newAttempt`、`newAgent`、`idle: true` を使う。予約順に後続をたどり、停止・失敗した worker を親が台帳の `takeover` で引き取った場合は以後その親の役を追う。名前や依存だけでは役を移さない。設計保留・割込みは次の担当にも引き継ぐ。追跡先を変えても再開は確保されない。検証だけなら新しい編集予約は不要。

開始印 `continuation.started` と `continuation.json` は原本と一緒に非共有で保持する。片方だけなら操作は失敗する。両方失うと初回と区別できないので、必ず仕事記録で初回か確認する。応答が途切れたら `show` と指示原本を照合する。`parent.lock` や `continuation.pending` が残るとき、保存先の欠落、破損、本人指示や実行結果の不明時は手動確認。無条件の再送、削除、初期化で復旧しない。
