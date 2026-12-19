# Gemini に相談する

相談した親が統括を続け、Google の [Antigravity CLI](https://antigravity.google/docs/getting-started/) で別の案を求める。例えば「Gemini はこの仕様をどう読む？」「自分たちの見落としを探して」「その異論をもう一度掘って」。Codex が行き詰まるまで待つ必要はない。本人が Gemini の見解を求めたら、異論を省かず、回答と統括の判断を分けて返す。

## 何を比べるか

1. **独立に考える。** 本人が欲しい結果、守る契約、対象外、同じ事例を渡す。新しい問いでは会話を新規にし、互いの結論を伏せる。壁打ち、技術調査、実装案やテスト案、レビューの反例探しに使える。共通規約や Skills の知見が要る場合は、対象版の必要な条件だけを共有可能な例に落とす。規約を自動で読んだと仮定しない。
2. **違いを試す。** 両案で結果が分かれる操作を一つ選び、仕様と実測で比べる。必要なら同じ Gemini の会話で、今度は統括の案も知らせて反証を求める。意見の数やモデル名で決めない。合意事項を変える判断は本人に戻す。
3. **次に生かす。** 非共有の[仕事記録](../templates/work-item.md)に問いと対象版、モデルの指定と確認根拠、回答原文の参照、採否と理由を残す。比較時は所要時間、利用量、失敗、発見と手戻りを同じ条件で比較する。利用量の欠測はゼロにせず、トークン数を料金に換算しない。次回は実績・利用枠・検証負担から、一方だけで足りるかも判断する。

この経路は[参考相談](../AGENTS.md#実装時の分担と記録)に使う。案を採る親が自分で根拠を確認し、実装・検証を担う。Gemini へのファイル編集・操作の委任や、自分で検証できない必須調査はこの手順に含めない。設計関与を記録し、[設計顧問](../AGENTS.md#設計顧問)や必須の検査・独立確認には数えない。

## Windows で試す

[外部送信の範囲](../SECURITY.md)を先に確認する。案件外の新しい空ディレクトリで、親階層・個人の規約、拡張、ツールの設定など自動で読まれる情報も確かめる。作業場所を変えたりツールを拒否したりするだけでは隔離できない。引数は端末の履歴やプロセスにも見える。認証情報・顧客データ・非公開コード・会話ログを渡さない。共有可否が分からなければ送信を止める。

PowerShell 7.4 以上、公式 CLI 1.6.1 での例。本人の既存ログイン、対象モデル、通常の利用枠を確認する。未認証、枠不足、必要なオプションが使えない場合は、その経路を保留する。個人の設定変更、別アカウントや追加課金への切替はしない。

```powershell
$agy = Join-Path $env:LOCALAPPDATA 'agy/bin/agy.exe'
& $agy --version
& $agy login --status
& $agy models
& $agy usage
```

[今回の実行だけの設定](https://antigravity.google/docs/cli/settings/)で[追加クレジット](https://antigravity.google/docs/cli/credits/)を使わず、[ツール操作](https://antigravity.google/docs/cli/permissions/)を制限する。以下は許可済みの架空例に限る。モデル名は一覧で確認したものを選ぶ。

```powershell
$conversation = $null
$model = 'gemini-4-neon-high'
$opts = '{"useG1Credits":false,"permissions":{"deny":["command(*)","read_file(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}'
$common = @('--no-server', '--mode', 'plan', '--settings', $opts,
    '--print-timeout', '120s', '--output-format', 'json', '--model', $model)
$question = 'ツールや外部資料を使わずに回答。履歴一覧と詳細は保存時の値、新規操作は現在値を使う。保存時A、現在C。正常例、反例、仕様外の保証は？'
$raw = $null | & $agy @common -p $question
if ($LASTEXITCODE -ne 0) { throw '相談未完了' }
$first = $raw | ConvertFrom-Json -ErrorAction Stop
if ($first.status -ne 'SUCCESS' -or !$first.response.Trim() -or !$first.conversation_id) {
    throw '回答または会話の識別子を確認できない'
}
$conversation = $first.conversation_id
$first.response
```

[回答](https://antigravity.google/docs/cli/headless/)の全文と診断を確認する。終了値 0・SUCCESS でも、必要な資料を読めず「未確認」と答えた場合は証拠に使えない。タイムアウト時の途中出力も同じ。本人指定の相談が未完ならその旨を伝え、独立して進められる作業は続ける。会話 ID や生の出力は公開しない。

同じ案件・問いの続きだけ、確認済みの ID を明示する。直近の別案件を拾わないように `--continue` は使わない。別のセッションでは記録を照合し、以前の変数を流用しない。新しい比較は最初の例から始める。

```powershell
if (!$conversation) { throw '新規相談の完了を確認する' }
$reply = 'ツールを使わずに、統括の「一覧と詳細が一致すれば両方Cでよい」という案を前の要件で検討して。'
$raw = $null | & $agy @common --conversation $conversation -p $reply
if ($LASTEXITCODE -ne 0) { throw '追質問未完了' }
$next = $raw | ConvertFrom-Json -ErrorAction Stop
if ($next.status -ne 'SUCCESS' -or !$next.response.Trim() -or
    $next.conversation_id -cne $conversation) { throw '継続を確認できない' }
$next.response
```

一覧・詳細の両方が C なら、表示が一致しても保存時の A を失う。設定変更なしでは両案が通るので、変更後の例と対にして確かめる。
