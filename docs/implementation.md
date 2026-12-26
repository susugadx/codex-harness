# Windows・Orca で実装を任せる

本人が選んだ統括（基本は Astra 6.3）が設計の採否、分担、介入、全体受入、統合判断と報告を担う。Windows ネイティブで担当が編集・検証する場合の手順。ツールなしで[コード案を受け取る](gemini.md#実装コードを受け取る)場合は親が予約して適用する。

## 経路を決める

本人の指定を優先し、選択を任されたら仕様の明確さ、影響、通常枠、検証と交代の負担から選ぶ。候補は例。別経路の同名モデルは別の割り当てになる。

| 実行先 | 候補 | 起動前の確認 |
| --- | --- | --- |
| Codex | Sol、Terra など | [難度別の役と強度](../AGENTS.md#サブエージェントのモデル選択)と[保存ターン](work.md#担当の起動と照合) |
| Windows 版 Claude Code（claude） | Sonnet 5.6、Opus 5.6 | 本人の既存ログイン、モデル選択画面の版・強度、使用量と追加利用の設定 |
| Antigravity（antigravity） | Gemini Helium・Neon・Carbon、Sonnet 5.5、Opus 5.5 | [Windows での一覧と共有枠](gemini.md#windows-で試す)。直接の agy models では claude-opus-5-5-medium のような完全 ID を使う。Orca では Orca の一覧から例えば claude-opus-5-5 と medium を別指定する |

1. 経路ごとに実行ホスト、CLI の実体・版、認証先、提供 ID と強度、通常枠と他作業への影響を確認する。Fable、追加クレジット、有料への自動移行は使わない。設定変更や別アカウントに頼らず、枠不足や課金条件不明なら該当経路を保留する。指定を守れる Codex 単独や Gemini のみでも進められる。
2. [共有先と自動添付](../SECURITY.md)を確認する。本人が信頼し承認した案件の実装担当は、Windows 版 Claude Code も初回から承認内のフルアクセスを基本とする。通常の編集と検査はまとめて許可範囲を渡す。組織・端末・親の実効権限を超えず、実現できなければ経路と失う操作を記す。専用 Worktree と指示では OS 上の隔離はできない。
3. 既存の[仕事記録](../templates/work-item.md)に選択根拠を残す。独立部分は担当ごとの専用 Worktree に分け、共有箇所は一人が書く。親は[台帳](work.md#編集前の予約と回収)で実際の編集者を worker として `reserveEdit`・`checkEdit` してから起動する。試行と実行履歴の対応を残し、外部の会話 ID を Codex の証拠に流用しない。

## 一度に渡す依頼

[規約](../AGENTS.md)と[実装役](../agents/harness-worker.toml)の同じ版を渡し、読み込めなければ必要箇所を共有許可内で補う。原依頼と合意、試行、対象版、所有範囲、依存、裁量、禁止、検査、証拠、停止条件を一度に伝える。例えば次のように頼む。

> stock / edit1、指定した基準 SHA と専用作業先を照合。注文画面で残数ちょうどの注文を受け付け、超過なら在庫を維持する。確定済みの比較条件に沿い src/reserve.js と test/reserve.test.js だけを編集。外部送信・Git 更新・再委任禁止。旧版で失敗例と正常例を確認し、原因調査、修正、node --test test/reserve.test.js、同じ画面操作の再確認まで進める。実行結果・原本と未確認点を返す。契約や期待結果に疑問があれば関連編集前に戻す。

- 既知の仕様内で比較演算子を取り違えたら、担当が検査失敗から原因を追い、自己修正して両例を再検証し記録する。検査準備や結果確認のたびに次の指示を待たない。重い処理は親が[容量条件](space.md)を満たした範囲で行う。
- 親は同じ作業先の累積差分・新規ファイル、実行履歴、検査原本から進捗を追う。定型報告や同じ調査を繰り返させない。合意と衝突する期待値変更、保証への影響、新しい反例、同じ原因の反復などは[再評価](../AGENTS.md#設計顧問)に戻す。担当は関連編集前に根拠・影響・代案を返す。権限不足や所有競合でも該当操作を止め、独立して続けられる許可内の作業を示す。本人の停止を最優先する。

## Windows の Orca で起動して追う

### Orca 内の統括から監督する場合

PowerShell で同じローカルの Orca と統括の会話を使う。利用版の手順と照合し、Windows 上の予約済み Worktree を選ぶ。WSL やリモートに切り替わっていないかも確かめる。

```powershell
orca skills get orca-cli
orca skills get orchestration
orca orchestration worker-start --help
orca agent installed --environment local --worktree $tree --json
orca agent models --environment local --worktree $tree --agent $agent --json
```

`$tree` は既存の正確な `path:<絶対パス>`、`$agent` は導入済みの `claude`、`antigravity`、`codex` の一つ。例えば Sonnet なら先に経路を決め、その経路の一覧から完全な ID を選ぶ。既存 Bot の設定は変えない。次は本人指定のモデルを使う例。共有可能な依頼を UTF-8 の `$brief` ファイルに用意し、一度だけ起動する。

```powershell
$launch = @('--environment','local','--worktree',$tree,'--agent',$agent,
    '--model',$model,'--spec-file',$brief)
if ($separateEffort) { $launch += @('--effort',$effort) }
orca orchestration worker-start @launch --json
```

`$separateEffort` は強度が別指定でき、別指定する場合だけ真にする。選定を任された場合も利用版の指定条件を守る。本人の明示指定時だけモデルを渡せる版では、既定で意図した条件を確認できるときにモデルと強度の両引数を省く。条件が合わなければ起動せず、許可内の別経路を検討する。

Run・Task・Dispatch と実際の会話を試行に結ぶ。起動応答が欠けたら元の Run と Task を調べ、CLI の復旧指示に従う。追跡には応答で確認した各 ID を使う。

```powershell
orca orchestration task-list --environment local --run $run
orca orchestration dispatch-show --environment local --task $task
orca orchestration worker-show --environment local --dispatch $dispatch
orca orchestration worker-read --environment local --dispatch $dispatch
```

途中で介入するときは、稼働中の該当担当へ `orca orchestration send --to "dispatch:$dispatch" --interrupt --subject '作業停止' --body '関連編集と検査を止め、差分と未確認点を保持して停止状況を返す'` などと送る。終了済みの宛先への送信は再起動になり得る。進捗照会には読み取りを使う。割り込みが通常配送になった場合も含め、[送達と停止](work.md#指示と実行の照合)を確認し、変更時は新指示の反映と再開条件を照合する。

停止時は `orca orchestration worker-stop --help` で対象と影響を確認する。担当の端末と関連処理にも及ぶため、停止権限内で対象を特定できた場合に限り `orca orchestration worker-stop --environment local --dispatch $dispatch --json` を使う。

### Orca 外の統括から直接依頼する場合

worker-start が `no_active_sender_terminal` を返したら、他人のハンドルを借りずに元の受付と稼働を照合する。未起動を確認し、直接依頼も承認済みなら次の経路を使える。受領不明のまま再送しない。初回から上記のアクセス条件を守り、CLI 設定は変更しない。

次は Windows 版 Claude Code で本人指定の ID と medium を使う例。`$tree` は予約済みの作業先。引数には公開可能な短文だけを渡す。

```powershell
$prompt = 'stock edit1 の共有済み依頼と作業先を照合し、所有範囲の修正と再検証まで担当してください。'
orca agent launch --environment local --surface chat --agent claude --worktree $tree --model $model --effort medium --prompt $prompt --json
```

Windows の実測例では、起動応答で `result.outcome.kind` が `structured`、`result.prompt.outcome` が `journaled` なら起動と依頼の受付までを記録する。`result.outcome.sessionId` を `$id` として試行に結ぶ。端末への切替や応答欠落なら再起動せず、元の作業先と起動記録を照合する。

```powershell
orca agent read --environment local $id --json
```

直接起動には監督用 Dispatch がない。停止時は該当チャットの停止操作を使い、Worker 用の割り込みや停止を流用しない。同じセッションの読み取りで `result.kind` が `chat`、`result.state` が `done` なら当該ターンの完了を応答と照合する。実効モデル・強度・権限は別途実行履歴で確認し、書き込み終了、実差分と検証原本を以下の手順で回収する。

## 回収と受入

- 候補一覧、起動要求、実際のターン、担当の完了、統括の受入を分ける。開始・再開・交代で提供元と経路、モデル ID、強度、作業先、権限・承認方針を起動記録と実行側の保存履歴で照合する。担当は編集前に対象版と作業先を確認する。実際のファイル更新とコマンド結果も照合する。自己申告や起動成功だけで実行条件を推定しない。不一致、起動不能、利用枠不足、欠測を区別し、必須条件が不明なら該当操作を保留する。
- 中断時も応答・実行中の子処理・書き込み終了を確かめて[回収](work.md#編集前の予約と回収)する。不明なら二重起動しない。交代時は許可を照合し、新しい試行へ元の合意、停止条件、採用済み判断、差分、原本、未確認点を渡す。入力・対象版の変化に応じて再検証し、正式な全再検証条件を守る。
- 統括は原依頼から実際の入口を試す。関数の試験が通っても画面が注文を拒めば、操作と期待結果を元担当に返して修正後に再確認する。[正式検査とレビュー](../AGENTS.md#github-案件の標準手順)、必要な独立確認と最終横断監査を維持する。
- [比較](gemini.md#何を比べるか)では同一課題で親が適用した案と直接編集を区別し、自己修正、不要停止、必要な介入、手戻り、受入までの時間を比べる。統括・担当・レビューごとに利用量と欠測を分け、模擬と実測を混ぜない。品質・安全の違反を速さで相殺しない。
