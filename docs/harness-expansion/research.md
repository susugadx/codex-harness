# 共通開発ハーネス拡張の技術調査

2026年12月3日（日本時間）調査。採否は初期版への提案である。担当・実装順・合格条件は[設計・実装計画](implementation-plan.md)にまとめた。

**最初に投資する対象は、既存の29 Skillsを使って小さな変更を仕上げ、その品質を独立して測る仕組みである。** 配布・復元、QAとレビューの役割、架空案件での回帰評価を一緒に用意すると、実案件1件で効果を判定できる。技術探索には既存の日次レポートがある。新たに必要なのは、そこから採用候補を選び、検証結果を次の判断に戻す手順である。

## 1. 現在地

GitHubの既定ブランチ `main` と調査worktreeのHEADは同じ `64ea784afdf7316c12524b9ff1893cf5ed2a6c87`。開始時は差分なし。追跡ファイル390件を列挙し、Windowsへの配置と照合した。端末固有の内訳はGit管理外の別紙に保存した。[調査したリポジトリ][h-root] ・ [管理範囲][h-readme]

| 資産 | 確認した内容 | 初期版への意味 |
| --- | --- | --- |
| 作業規約 | 原本は `policy/windows/AGENTS.md`。Windowsの個人用規約と改行正規化後に一致。ルートの案件用 `AGENTS.md`、`SECURITY.md` は未収録 | Windows個人規約と、ハーネス自体の開発・テスト手順を別々に保守する。[個人ルール][h-policy] |
| Skills | 自作22件、Cloudflare由来7件。配下の全386ファイルがWindowsの同名ディレクトリにあり、テキスト内容が一致。さらに端末固有の5件が無効化されている | 上書き同期や全件の再インストールは初回の作業に不要。既存一致を採用し、余分なフォルダを削除しない。[原本][h-skills] |
| レビューとテスト | `strict-diff-review` はstaged・unstaged・untrackedを対象にし、同じ原因を統合。症状調査、現状監査、回帰テスト設計、共有契約の確認にも個別のSkillがある | QAは期待挙動と検証、レビューは差分が生んだ問題を担当。手順は既存Skillを参照する。[差分レビュー][h-review] ・ [回帰テスト][h-test] ・ [契約変更][h-contract] |
| 役割と自動化 | `skills/*/agents/openai.yaml` 2件は表示名等のUIメタデータ。共通の役割TOML、Hooks、配布スクリプト、Evals、CIは追跡ツリーに見当たらない。Windowsには別管理のプラグインHooksとScheduled Tasksがある | READMEに挙がる独立レビュー役・架空ケースの**実体**を追加する。端末にある自動化は所有者と用途を確認して活かす。[メタデータの実例][h-yaml] ・ [既存の管理意図][h-readme] |
| 配布・ライセンス | Cloudflare 7件の取得SHAとApache-2.0本文を収録。ハーネス全体のルートライセンスは未設定。`local/`、`backups/`、`evals/runs/` はGit対象外 | 内部利用を先行し、上流原本・変更の出典とローカル実行記録を分離する。[固定上流][cf-root] ・ [同梱ライセンス][h-cf-license] ・ [除外規則][h-ignore] |

### 既存Skillsを選ぶ単位

| 依頼または案件条件 | 使う既存資産 | 重複を避ける判断 |
| --- | --- | --- |
| 症状のあるバグ／具体的な設計案／現状の点検／変更の点検 | `bug-investigation`、`design-review`、`repo-risk-audit`、`strict-diff-review` | 調べる対象が、再現症状・設計案・現在のソース全体・今回の差分のどれかで選ぶ。毎回4つを起動する費用を省く |
| 構造・契約・品質 | `shared-contract-change`、`security-boundary-change`、`package-boundary-map`、`preparatory-refactor`、`dead-code-cleanup`、`test-coverage-improvement`、`test-boundary-refactor`、`post-implementation-impact-recovery`、`post-implementation-refactor` | 共有契約の変更なら手動・自動等の利用経路を確認。直前差分の影響漏れ、テスト再配置、構造整理は該当時に選ぶ |
| 技術スタック | Goの契約・状態・並行処理・パッケージ分割の4件、TypeScript、Next.js、Prisma、Rust/Tauriの各1件、Cloudflareの7件 | 案件の実装に合わせて参照する。`agents-sdk` はCloudflare Workers向けで、Codex SDKの操作手順は別の資料を使う |
| 長時間タスクの計画 | `goal-plan-author` と3種の参照テンプレート | Goal向けの引き継ぎが必要になった案件で使う。小さな仕事はIssueまたは短い依頼で足りる。[既存Skill][h-goal] |

コンテキスト消費は登録件数と実際に読む本文を分けて評価する。Codexは最初にSkillの名前・説明等を提示し、選択後に詳細を読む。現行の `strict-diff-review/SKILL.md` は403行、`wrangler/SKILL.md` は922行ある。全役割への本文埋め込みは毎回同じ文脈を消費する。説明だけで誤選択する組み合わせを先にEvalsで特定し、説明の修正、詳細の参照化、用途を絞った明示呼び出しの順で試す。行数はトークン実測値に換算しない。[Skillsの読み込みと呼び出し方][o-skills] ・ [差分レビュー原本][h-review]

### 運用上の判断と出典

- 本人が重要判断と予算を担い、ChatGPTがCTO、Codexが調査・実装・検証を担う。Windows主軸は**本人確認済みの暫定方針**。CloudはLinux確認等に使う。Cloudで別起動したCLIが29件のSkillsを認識したという既存報告と、通常のCloudチャットで自動選択・遵守できるかという未検証事項がある。「CTO運用マニュアル」（内部資料） ・ 「環境に関する判断記録」（内部資料）
- GitHubには案件のコード・詳細設計・検証と共通ハーネスの原本、Notionには事業・判断・学習、Driveには顧客・業務書類を置く。既存のNotionに「04｜メモ・ナレッジ」「05｜意思決定ログ」「06｜プロジェクト」がある。初版はリンクと短い引き継ぎでこの分担を使う。「Business Home」（内部資料）
- ロードマップの早期実用化は合意した方向。QA・独立レビューの具体構成、Dotによる継続調査、定期化、技術評価段階の運用は提案である。通常Chatからローカル情報を取得するMCPは別に接続検証の計画があり、ハーネスの依存から外せる。Dotのカスタム指示原本は本人のDotに置く運用として記載されている。「育成ロードマップ」（内部資料） ・ 「CTO運用マニュアル」（内部資料）

## 2. OSSの比較と再利用するファイル

既定ブランチの調査時HEADに固定した。テスト欄はテストコードが検査する内容を示す。今回の確認はソースと設定の静的調査で、上流テストやインストーラーは実行していない。

| 調査対象 | 既定枝・固定版 | 取り込みの判断 |
| --- | --- | --- |
| ECC | [main・4adeee6][ecc-root]、[MIT][ecc-license] | 選択配布とイベント試験を部分採用。継続観測デーモン、個人設定一括導入は見送り |
| Superpowers | [main・22f0b46][sp-root]、[MIT][sp-license] | ベースラインとの対照評価、修正後の限定再レビューを部分採用 |
| BMAD-METHOD | [main・6f79ae3][bm-root]、[MIT本文・商標の記載あり][bm-license] | 競合するSkillの評価データ形式と失敗の記録法を採用候補にする。v7のプロジェクト構造全体は見送り |
| Symphony | [main・be10a1b][sy-root]、[Apache-2.0][sy-license] | タスク確保、依存待ち、並列上限、作業場所の分離を設計に反映。サービス導入は延期 |
| Paperclip | [master・24e095c][pc-root]、[MIT][pc-license] | 承認とレビューを区別する状態、予算停止の限界、循環依存の検査を参照。新しい管理画面・DBは延期 |
| OpenAI Plugins | [main・981b02c][op-root]、利用条件は個別 | Plugin Evalの静的検査・実モデル評価の分離を参照。カタログ掲載者と個々の作者、利用条件を区別 |
| OpenAI Community Plugins | [main・4608727][co-root]、[ルート][co-root-license]と[対象のReviewOps][co-license]はApache-2.0 | 配布物単体の試験と合成fixtureを部分採用。ReviewOpsの業務全体を取り込む必要性は低い |
| Agent Skills参照実装（追加） | [main・83021e2][as-root]、[skills-refはApache-2.0][as-license] | CIの `skills-ref validate` を固定版のまま使う候補。既存の上流拡張フィールドは例外を限定する |

### Skills・専門担当・継続学習

**ECC。** `scripts/install-apply.js` はSkill・profile・moduleを選んでdry-runできる。Windows入口はPowerShellだがNode 18以降を要する。`.codex/agents/reviewer.toml` は所見を重視する短い指示の例になる一方、現行必須の `name`・`description` がなく、そこにある `sandbox_mode` を権限分離に使えない。初期版には役割の短さと配布選択だけを移す。[配布実装][ecc-install] ・ [Windows入口][ecc-ps] ・ [実在する役割TOML][ecc-role] ・ [現行の役割スキーマ][o-sub]

ECCのCodex用Hooksは `SessionStart` の1件。テストは架空HOMEで追加コンテキストのJSONとプラグインルート欠落時の失敗を確認する。Continuous Learning v2はClaudeのツール入出力を収集して候補を育てる別系統で、背景observerは既定無効。ネイティブWindowsにおける背景稼働には制約があり、秘密値マスキングの試験もWin32ではスキップする。ハーネスに移すのは、案件内で得た教訓を根拠付きで共通化する判断手順である。[Codex設定][ecc-hook] ・ [合成イベント試験][ecc-hook-test] ・ [継続学習とOS条件][ecc-learn] ・ [マスキング試験][ecc-redact]

**Superpowers。** `writing-skills` は同じ難しい依頼をSkill無し・有りで試す。`fix-loop.md` は修正後に元の指摘と修正差分を追い、上流では最大5周で判断を戻す。付属の `review-package` は非空のコミット範囲を要求し、未コミット差分が中心の現行運用には適合しない。Claudeの統合試験はSkill呼び出し、サブエージェント、成果物、npm test、コミット数等を検査する。Codex上の品質は自分たちのケースで測る。[評価手法][sp-write] ・ [再レビュー][sp-loop] ・ [差分抽出実装][sp-diff] ・ [実行テスト][sp-test]

上流Codex manifestは調査版7.0.2で `hooks: {}`。Claude向けWindowsラッパーはGit Bash等を探す。OpenAIカタログ内の6.3.0も独立した掲載版であり、各タスクの仕様レビュー、品質レビュー、最後のブランチレビューまで組み合わせる。カタログと上流を二重登録すると同名Skillと複数段の審査が増える。当面は既存レビューに再確認の終了条件を反映すれば足りる。[上流manifest][sp-manifest] ・ [ラッパー][sp-win] ・ [カタログ掲載版][op-sp] ・ [掲載版ワークフロー][op-sp-flow]

**BMAD v7。** `bmad-eval` の正例・紛らわしい負例と `trigger-matrix.json` の `query / expect / also_ok` は流用しやすい。起動判定はdescriptionとランダムな識別子を入れた合成Skillで行う。疑似ハーネス試験は選択率の集計とエラーを未測定にする処理を検査している。実際のSkill本文を守ったかは別の成果物評価で確かめる。`bmad-project-context` の「失敗・訂正・根拠」を記録する手順、レビューで再現根拠を確認して同一原因を統合する手順も再利用できる。[データ形式][bm-format] ・ [識別子を使う実装][bm-trigger] ・ [テスト][bm-test] ・ [失敗の記録][bm-learn] ・ [レビュー判定][bm-review]

BMADのセットアップには `uv`、選んだ配布経路によってNode 22以降等が必要で、`_bmad` と `_bmad-output` に設定や成果物を持つ。Windows／Ubuntu CIは静的検査とpytestを含む。既存IssueやNotionと情報を二重管理する負担、自律ループにあるコミット工程を勘案し、全体導入は見送る。[導入仕様][bm-install] ・ [品質CI][bm-ci] ・ [ループ契約][bm-auto]

### タスク編成・承認・コスト

**Symphony。** `SPEC.md` とElixir実装は状態を持つtrackerから課題を確保し、課題別workspaceにCodexを起動する。固定版にはLinearに加えGitHub Issues、Jira Cloud、Asana、GitLabのアダプターがある。依存で止まる課題のテストもある。配布案内はmacOS/Linux、手順にBashやElixirの前提があり、Windowsネイティブでの実行は未確認。初期版にはIssue上の依存と書き込み担当だけを持ち込み、ポーリングサービスを増やさない。[スケジューラ][sy-orch] ・ [依存待ちテスト][sy-test] ・ [動作環境][sy-readme]

サンプルは人が課題を `Human Review` から `Merging` に進める。これはチケット上の承認で、ツール実行時の承認や当方のcommit・pushへの依頼を代替しない。`max_turns` は1回の起動に効き、継続リトライがある。ターンタイムアウトは無通信時間で、保留中の人の入力要求には再起動で失われる状態もある。タスク全体の期限・累積試行数と承認対象を別に記録する設計を採る。[ワークフロー][sy-flow] ・ [継続の仕様][sy-spec] ・ [保留とタイムアウトの扱い][sy-readme]

**Paperclip。** 原子的なcheckoutで担当の重複を抑え、依存グラフの循環を検出する。テストには依存待ち、並列枠の制限、差し戻し回数に応じた人への引き継ぎがある。既定3回で引き継ぐ条件に担当者が必要なこと、金額上限はコスト記録と停止の間に超過し得ること、サブスクリプションの0ドル計上では利用量を抑えられないことが重要。個人ハーネスでは再実行回数と実時間を上限にし、判断先を本人に固定できる。[課題の確保][pc-claim] ・ [依存実装][pc-dep] ・ [スケジュール試験][pc-test] ・ [レビュー引き継ぎテスト][pc-review-test] ・ [承認ルート][pc-approve] ・ [予算仕様][pc-budget]

同製品はNode 24.11以降と既定の組み込みPostgreSQL等を持つ。Windows CIの該当ジョブはRust Runnerの検証で、一部試験を除外する。単一案件の引き継ぎを試す段階では、DB・運用UI・アップグレードの保守コストが大きい。複数案件の同時取得や再起動に耐える自動キューが実需になった時点で再比較する。[初期構成][pc-setup] ・ [Windows CI][pc-win]

### 配布・テスト・標準機能

**OpenAIの2カタログ。** `openai/plugins` のPlugin Evalは静的な `analyze` と一時workspaceでCodexを起動する `benchmark` を分ける。テストは壊れたmanifest、長過ぎるSkill、JSONLからのusage抽出等を確認する。該当版はmanifestにMIT表記があるが、リポジトリ直下と当該パッケージで対応するLICENSE本文を確認できなかったため、初期版では実装の参照に留める。Figma例のルート `hooks.json` はmanifest指定と既定パスに合わず、Windows用コマンドもない。公式カタログのサンプルも個別に確認する。[Plugin Eval][op-eval] ・ [検査コード][op-eval-test] ・ [Figma例][op-figma] ・ [Hooksの探索規則][o-hooks]

`openai/community-plugins` のReviewOpsは4つの明示呼び出しSkill、合成データ、ローカルNode処理を梱包する。`packaged.test.mjs` は親checkoutや `node_modules` のないコピー単体で動くか検査する。これは版配布の受け入れ試験に移植できる。3 OSのCIはmarketplace runner向けで、ReviewOps本体のE2EはUbuntu。READMEの登録例が別オーナーのforkを指すため、取得元は調べた `openai` 側のSHAで照合する。[実装とfixture][co-pkg] ・ [梱包テスト][co-test] ・ [marketplace CI][co-ci] ・ [利用条件][co-license]

**Agent Skills。** `skills-ref validate` はPython 3.11以降の既存CLI。名前とディレクトリの一致、必須項目、長さ、許可フィールドを検査し、異常なら非ゼロ終了する。自前のfrontmatterパーサーを省ける。現行の自作22件は全て `name / description` の構成。Cloudflare 7件中1件だけ `references` を持ち、固定版validatorの許容外である。これはソース照合による予測で、実行結果は初回CIで確定する。上流SHA・ファイル・該当診断だけを既知差分にできる。[仕様][as-spec] ・ [検証器][as-val] ・ [テスト][as-test] ・ [動作要件][as-pkg] ・ [該当する原本][h-cf]

**OpenAIの開発事例。** Harness Engineeringは5か月の社内新規開発における実践報告。短い指示から詳細設計へたどれる構造、worktree単位の起動・観測、修正方法を返すlint、繰り返す指摘をテスト・文書へ還元する進め方を採る。記事中の工数短縮はチームの推定で、当方の生産性は実案件で計測する。別の公式Evals記事にある `codex exec --json` と決定的な採点、必要時の構造化ルーブリックを初期試験に使う。[Harness Engineering][o-harness] ・ [Testing Agent Skills Systematically with Evals][o-eval]

## 3. Codexの機能を使える場所

| 機能 | 公式資料・実装で確認した契約 | 初期版への適用 |
| --- | --- | --- |
| Custom Agents | ローカルの `~/.codex/agents/` または案件の `.codex/agents/` に1役割1 TOML。必須は `name`、`description`、`developer_instructions`。モデル・推論強度、対応する機能の無効化は指定できる。`sandbox_mode`、`approval_policy`、`mcp_servers` 等は子で親設定を上書きできない | QA・独立レビューは読み取り専用の親セッションから明示起動。現在の同時子数設定は `agents.max_concurrent_threads_per_session`。スキーマと子の実効権限を実機で検証する。[Subagents][o-sub] |
| Hooks | ユーザーの `$CODEX_HOME/hooks.json`、信頼済み案件の `.codex/hooks.json`、インライン設定等。プラグイン既定は `hooks/hooks.json`。Windowsは `commandWindows` を指定可。定義のハッシュを信頼する手続きとツール行為への承認は別 | 対応するシェルは `Bash` としてマッチする。明示deny可能な `PreToolUse` も、エラーやタイムアウトでは通過し得る。hosted web検索等に一律には効かない。強制の主軸は実行環境・権限と独立検証。[Hooks][o-hooks] ・ [Windows command runner][o-win-run] |
| Scheduled Tasks | DesktopローカルはPCとアプリの稼働が必要。ローカルcheckoutとworktree、独立チャットと既存チャットの継続で前提が変わる。Web上のスケジュール／対応イベントは契約・権限・接続に依存 | 技術情報の入口は既存日次レポート。追加するなら重複しない評価作業を、手動で価値確認後に標準Scheduled Tasksへ登録する。[Automations][o-auto] |
| Goal・非対話実行・SDK | Goalは1チャットに目的と完了条件を保持し、ターンをまたいで継続。App Serverに取得・更新・クリアと任意のtoken budgetがある。CLIはJSONLと出力schemaを利用できる。TypeScript SDKはローカルCLIのthread開始・再開、Python SDKはapp-serverを利用 | 短い仕事は通常タスク、明確な長期目標はGoal、反復評価はCLI。外部アプリが構造化イベントやthread再開を所有するときにSDKへ進む。予定時刻の起動はScheduled Tasksが担う。[Goal][o-goal] ・ [App Server][o-app] ・ [Codex SDK][o-sdk] |
| Plugins | 新規portable形式はルート `plugin.json` と `extensions.com.openai`。旧 `.codex-plugin/plugin.json` は互換形式。marketplaceの `source.path` はmarketplaceルート基準。カタログ登録、インストール、認証、公開審査には別の手順がある | 第一段階は既存原本を選択配置。複数端末・チームで配布が反復したらprivate marketplaceに昇格する。個人ルール・認証・Scheduled Tasksの配布は別管理。[パッケージ仕様][o-plugin] ・ [公開審査][o-submit] |
| Cloud・ChatGPT・Dot | Cloudではリポ内Skillを利用でき、個人のローカルSkillsは同期されない。通常Chatの連携権限とローカルCLIの権限は別。Dotは接続・権限に応じてCloudやローカルCodexに仕事を渡せる。ローカル側の利用にはPCとアプリの稼働が必要 | Windowsを主実行面、Cloudを案件別検証、通常Chatを判断と共有、Dotを手動の技術評価補助に使う。対象アカウントでの自動委任・起動・実効権限は未検証。[Cloud environments][o-cloud] ・ [ChatGPT][o-chat] ・ [Dots][o-dot] ・ 「既存の確認範囲」（内部資料） |

## 4. 13項目の判定

一つのテーマに複数の機構があるため、何をそのまま使い、何を作るかを機構単位で示す。

| # | 対象 | 主な判定 | 採用・保留の理由 |
| --- | --- | --- | --- |
| 1 | 専門担当 | Codexの標準機能で実現可能 | 役割TOMLを2件作成。親が編成・実装を担当 |
| 2 | Skills | 現在のハーネスで実現済み／OSSをそのまま再利用可能 | 自作22・Cloudflare 7を維持。形式検査には参照CLI、選択改善は正例・負例で測る |
| 3 | Hooks | Codexの標準機能で実現可能／独自実装が必要 | イベント・信頼は標準。対象証跡の整合を判定する小さな検査だけを自作 |
| 4 | 自律実行 | Codexの標準機能で実現可能 | Scheduled・Goal・CLIを用途で選ぶ。SDK化は呼び出し側の要件が出た時点 |
| 5 | 継続学習 | 既存資産の改善で実現可能／OSSから一部取り込み・移植可能 | 明示的な失敗要約、根拠、前後評価を既存のSkill・案件テストに戻す |
| 6 | 独立評価 | 独自実装が必要／OSSから一部取り込み・移植可能 | 自社ケースの正解・採点・差分同一性は固有。対照評価・梱包試験の手法は流用 |
| 7 | ナレッジ | 現在のハーネスで実現済み（保存先の規約）／既存資産の改善で実現可能 | 既存Notionと案件GitHubへ短い根拠とリンク。共有は依頼を得て行う |
| 8 | 依存関係・並列実行 | Codexの標準機能で実現可能／OSSから一部取り込み・移植可能 | 親による依存・競合判定、標準サブエージェントとworktree。常駐スケジューラは現時点では不要 |
| 9 | 技術キャッチアップ | 既存資産の改善で実現可能 | 稼働定義のある日次収集に候補評価をつなぎ、手動の小実証から採否を判断 |
| 10 | 標準スタック・雛形 | 既存資産の改善で実現可能 | 既存の技術別Skillsと案件規約を選ぶ雛形。全案件共通のアプリフレームワークは現時点では不要 |
| 11 | 環境適用 | Codexの標準機能で実現可能（ローカル・repo Skills）／既存資産の改善で実現可能 | ChatGPT・Dotには正本へのリンクと委任契約を渡す。端末設定の一律同期は現時点では不要 |
| 12 | 配布・更新・復元 | 独自実装が必要／Codexの標準機能で実現可能 | 端末の既存配置・手編集を守る差分同期と復元を薄く実装。後に標準plugin形式を利用 |
| 13 | 承認・上限 | 既存資産の改善で実現可能／独自実装が必要 | 個人の承認規約を継承。差分照合、無人実行の時間・回数上限、未確認扱いの機械判定を足す |

## 5. 調査結果の食い違いと限界

- READMEが管理対象に掲げている独立レビュー役・架空ケースと、現在の追跡ファイルには差がある。11月28日の端末限定棚卸しにある33 Skillsも過去の数で、今回の実数はWindowsに34、うち管理29。設計の出発点には今回の照合結果を使った。
- ECC・Superpowers・BMADは製品名単位で「Codex／Windows対応」と判断できない。Codex用manifest、Claude向けHook、Windows上のシェル、CI、実モデルでの動作は証明範囲が異なる。パッケージ化する際は採用するファイルごとに出典SHA、利用条件、改変箇所、対応クライアントを残す。
- 記事の社内成果、由来の異なるモデルやClaude向け試験の成功は、当方の改善率の根拠にはできない。比較対象は「現在の手順を使った同じケース」とする。上流ライセンスの確認範囲も上表の固定版・パッケージに限る。
- 指定のNotion 3件は本文を確認できた。Windowsのディスク上の定義・CLIヘルプ、GitHubのソース・公式機能は確認済み。実行権限、予定時刻の発火、各種登録・復元、Cloud・Dotのアカウント上の動作、実案件での効果は未測定。独立調査を3担当に分け、採否に関わるTOML、配布版の違い、Hook失敗時、評価・配布試験を親側でも照合した。

[h-root]: https://github.com/susugadx/codex-harness/tree/64ea784afdf7316c12524b9ff1893cf5ed2a6c87
[h-readme]: ../../README.md
[h-policy]: ../../policy/windows/AGENTS.md
[h-skills]: ../../skills/
[h-review]: ../../skills/strict-diff-review/SKILL.md
[h-test]: ../../skills/test-coverage-improvement/SKILL.md
[h-contract]: ../../skills/shared-contract-change/SKILL.md
[h-goal]: ../../skills/goal-plan-author/SKILL.md
[h-yaml]: ../../skills/repo-risk-audit/agents/openai.yaml
[h-ignore]: ../../.gitignore
[h-cf]: ../../skills/cloudflare/SKILL.md
[h-cf-license]: ../../licenses/cloudflare-skills.txt
[cf-root]: https://github.com/cloudflare/skills/tree/60147cbb773649eadca89cee92b4e0caf02234b4
[ecc-root]: https://github.com/affaan-m/ECC/tree/4adeee6732a12d1540f49a4d50a38ce8c97f9a53
[ecc-license]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/LICENSE
[ecc-install]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/scripts/install-apply.js
[ecc-ps]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/install.ps1
[ecc-role]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/.codex/agents/reviewer.toml
[ecc-hook]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/hooks/codex-hooks.json
[ecc-hook-test]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/tests/codex-native-hooks.test.js
[ecc-learn]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/skills/continuous-learning-v2/SKILL.md
[ecc-redact]: https://github.com/affaan-m/ECC/blob/4adeee6732a12d1540f49a4d50a38ce8c97f9a53/tests/hooks/observe-secret-redaction.test.js
[sp-root]: https://github.com/obra/superpowers/tree/22f0b463e7a5e579904dd6211a520321035526f7
[sp-license]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/LICENSE
[sp-write]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/skills/writing-skills/SKILL.md
[sp-loop]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/skills/subagent-driven-development/references/fix-loop.md
[sp-diff]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/skills/subagent-driven-development/scripts/review-package
[sp-test]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/tests/claude-code/test-subagent-driven-development-integration.sh
[sp-manifest]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/.codex-plugin/plugin.json
[sp-win]: https://github.com/obra/superpowers/blob/22f0b463e7a5e579904dd6211a520321035526f7/hooks/run-hook.cmd
[bm-root]: https://github.com/bmad-code-org/BMAD-METHOD/tree/6f79ae327c59d65be3ee502c0fd0fd625caa7978
[bm-license]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/LICENSE
[bm-format]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/docs/reference/eval-format.md
[bm-trigger]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/skills/toolsmith/bmad-eval/scripts/run_triggers.py
[bm-test]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/tests/toolsmith/bmad-eval/test_run_triggers.py
[bm-learn]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/skills/method/bmad-project-context/SKILL.md
[bm-review]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/skills/method/bmad-code-review/step-03-triage.md
[bm-install]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/docs/start/install-bmad.md
[bm-ci]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/.github/workflows/quality.yaml
[bm-auto]: https://github.com/bmad-code-org/BMAD-METHOD/blob/6f79ae327c59d65be3ee502c0fd0fd625caa7978/docs/reference/autonomous-loop-contract.md
[sy-root]: https://github.com/openai/symphony/tree/be10a1b79df723d6d7612b5651c8522704dafb2e
[sy-license]: https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/LICENSE
[sy-orch]: https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex
[sy-test]: https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/test/symphony_elixir/workspace_and_config_test.exs
[sy-readme]: https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/README.md
[sy-flow]: https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/WORKFLOW.md
[sy-spec]: https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md
[pc-root]: https://github.com/paperclipai/paperclip/tree/24e095c160aec0f7381b72bcc915df09b22dc7e2
[pc-license]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/LICENSE
[pc-claim]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/docs/guides/agent-developer/task-workflow.md
[pc-dep]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/server/src/services/headless-task-dependencies.ts
[pc-test]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/server/src/__tests__/heartbeat-dependency-scheduling.test.ts
[pc-review-test]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/server/src/__tests__/issue-execution-policy.test.ts
[pc-approve]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/server/src/routes/approvals.ts
[pc-budget]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/docs/guides/board-operator/costs-and-budgets.md
[pc-setup]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/docs/start/quickstart.md
[pc-win]: https://github.com/paperclipai/paperclip/blob/24e095c160aec0f7381b72bcc915df09b22dc7e2/.github/workflows/runner-windows.yml
[op-root]: https://github.com/openai/plugins/tree/981b02c0c44058b595f3b4180002c3ae3c806d40
[op-eval]: https://github.com/openai/plugins/tree/981b02c0c44058b595f3b4180002c3ae3c806d40/plugins/plugin-eval
[op-eval-test]: https://github.com/openai/plugins/blob/981b02c0c44058b595f3b4180002c3ae3c806d40/plugins/plugin-eval/tests/plugin-eval.test.js
[op-figma]: https://github.com/openai/plugins/tree/981b02c0c44058b595f3b4180002c3ae3c806d40/plugins/figma
[op-sp]: https://github.com/openai/plugins/tree/981b02c0c44058b595f3b4180002c3ae3c806d40/plugins/superpowers
[op-sp-flow]: https://github.com/openai/plugins/blob/981b02c0c44058b595f3b4180002c3ae3c806d40/plugins/superpowers/skills/subagent-driven-development/SKILL.md
[co-root]: https://github.com/openai/community-plugins/tree/46087278d9a7da54ea8a7199c48fe349d4292eab
[co-root-license]: https://github.com/openai/community-plugins/blob/46087278d9a7da54ea8a7199c48fe349d4292eab/LICENSE
[co-license]: https://github.com/openai/community-plugins/blob/46087278d9a7da54ea8a7199c48fe349d4292eab/plugins/reviewops-auditor-benchmark/LICENSE
[co-pkg]: https://github.com/openai/community-plugins/tree/46087278d9a7da54ea8a7199c48fe349d4292eab/plugins/reviewops-auditor-benchmark
[co-test]: https://github.com/openai/community-plugins/blob/46087278d9a7da54ea8a7199c48fe349d4292eab/tests/reviewops-auditor-benchmark/integration/packaged.test.mjs
[co-ci]: https://github.com/openai/community-plugins/blob/46087278d9a7da54ea8a7199c48fe349d4292eab/.github/workflows/marketplace.yml
[as-root]: https://github.com/agentskills/agentskills/tree/83021e2be457a9b6679148719c1f6074f0ad975e
[as-license]: https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/LICENSE
[as-spec]: https://agentskills.io/specification
[as-val]: https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/src/skills_ref/validator.py
[as-test]: https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/tests/test_validator.py
[as-pkg]: https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/pyproject.toml
[o-harness]: https://openai.com/index/harness-engineering/
[o-eval]: https://developers.openai.com/blog/eval-skills
[o-sub]: https://learn.chatgpt.com/docs/agent-configuration/subagents
[o-skills]: https://learn.chatgpt.com/docs/build-skills
[o-hooks]: https://learn.chatgpt.com/docs/hooks
[o-auto]: https://learn.chatgpt.com/docs/automations
[o-goal]: https://learn.chatgpt.com/use-cases/follow-goals
[o-app]: https://learn.chatgpt.com/docs/app-server#manage-a-thread-goal
[o-sdk]: https://learn.chatgpt.com/docs/codex-sdk
[o-cloud]: https://learn.chatgpt.com/docs/environments/cloud-environments
[o-chat]: https://learn.chatgpt.com/docs/use-chatgpt
[o-dot]: https://learn.chatgpt.com/docs/dots
[o-plugin]: https://developers.openai.com/plugins/build/plugins
[o-submit]: https://developers.openai.com/plugins/deploy/submission
[o-win-run]: https://github.com/openai/codex/blob/ec746e0366ab26dae37f3a24d46fc081238e4c05/codex-rs/hooks/src/engine/command_runner.rs
