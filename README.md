# codex-harness

> **厳密版の検証記録。実モデル評価は未合格で、main への統合対象外です。**
> B の権限確認と C の品質評価は別判定です。端末限定の証跡と内部資料は出典名だけを残し、生ログ・資格情報は収録しません。
> r14 の照合値は当時の Windows 配布物の記録です。新規の試験資材は Git で改行変換せず、既存原本は当時の Windows checkout（CRLF）に依存します。修正後は Plan で再計算し、過去の認定は引き継ぎません。

複数の開発プロジェクトや技術調査などで使う Codex の作業ルール、Skills、レビュー手順を管理する。

隔離した初期版の検証には [開発手順](AGENTS.md) を使う。配布・復元、QA・独立レビュー、E1〜E5の実測範囲と残る判断は [A〜Cの結果](docs/harness-expansion/implementation-results.md)、専用Windows環境での再開は [隔離試験の手順](docs/harness-expansion/isolated-run.md) にまとめた。

## 管理範囲

| 管理先 | 置くもの |
| --- | --- |
| このリポジトリ | 共通の作業・開発原則、Windows 用の個人ルール原本、再利用する Skills、独立レビュー役の定義、架空のコードを使った検証ケース |
| 各プロジェクト | テスト・ビルドコマンド、設計上の制約、プロジェクト固有の Skills、ブランチ・PR の運用 |
| 各端末 | 認証情報、信頼済みパス、MCP の接続・承認状態、個人の設定、開発環境の詳細な棚卸し |

## 個人ルールの原本と適用先

[policy/windows/AGENTS.md](policy/windows/AGENTS.md) が、このリポジトリで管理する Windows 用の個人ルールの原本。Windows では Codex のホームに置いた個人用 `AGENTS.md` が作業時に使われる。ルールを改訂したときは、原本と配置済みのファイルの内容を照合する。

Codex Cloud で必要な案件固有の手順や制約は、各プロジェクトの `AGENTS.md` で管理する。共通ルールを Cloud の作業にも適用する場合は、案件の `AGENTS.md` や作業の指示に必要な内容を反映する。

## 開発とレビュー

- バグ修正では失敗を示すテストを用意し、挙動を決めている箇所で直す。共有契約を変えるときは、その値を使う表示・実行や手動・自動の経路を確認する。
- 挙動を保つリファクタリングは、変更前後に同じテストを走らせて確かめる。
- 独立レビューは読み取り専用のセッションで行う。差分と呼び出し元を調べ、失敗する条件と根拠を実装担当へ返す。
- commit と push は、それぞれ明示的に依頼されたときだけ行う。この規則は作業環境で有効な個人または案件の `AGENTS.md` に置く。

## Skills の採用方針

Windows から取り込んだ自作21件と、設計レビュー用に追加した `design-review` の原本を管理する。

| 依頼 | 共通リポジトリで管理する Skill |
| --- | --- |
| 現状コードを点検したい。リポジトリ全体、または指定したパッケージ・機能に問題があるか知りたい | [repo-risk-audit](skills/repo-risk-audit/SKILL.md) |
| 「この案で困る場面ある？」など、壁打ち途中や実装前に設計の弱点と代替案を確かめたい | [design-review](skills/design-review/SKILL.md) |
| 未テストの振る舞いを固定したい。失敗条件や境界値のテストを追加したい | [test-coverage-improvement](skills/test-coverage-improvement/SKILL.md) |
| 公開 API・設定・保存形式の変更がどこに影響するか調べたい、または利用する側まで含めて変更したい | [shared-contract-change](skills/shared-contract-change/SKILL.md) |

これまで `codebase-risk-scan` を指定していた限定監査も、対象を指定して `repo-risk-audit` を使う。具体的な症状の原因調査には `bug-investigation`、現在の差分の読み取り専用レビューには `strict-diff-review` を使う。直前の差分で手動・自動の片側に修正漏れがあれば `post-implementation-impact-recovery`、動作を保った実装後の整理には `post-implementation-refactor` を使う。

今回見直した18件のうち、Go 向け4件（型の契約、共有状態、並行処理、パッケージ分割）、TypeScript、Next.js、Prisma、Rust/Tauri 向けの計8件は、案件の技術構成に応じて選ぶ。`goal-plan-author` は Codex Goal に渡す長い計画書を作る場合の選択肢とする。

ここにある `skills/` は原本の置き場。特定の案件で使う Skill の配置先は、その案件の `.agents/skills/`。[Codex が Skills を読み込む場所](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

Windows への配布は PowerShell で管理対象の差分を確認し、手編集との競合や復元を試してから実案件に適用する。Codex Security はセキュリティ境界に触れる差分のレビューから試す。

### Cloudflare の Skills

Windows で使用中の版に合わせ、以下の7件を参照資料とともに収録した。取得元は Cloudflare 公式リポジトリのコミット `60147cbb773649eadca89cee92b4e0caf02234b4`。[公式の固定版](https://github.com/cloudflare/skills/tree/60147cbb773649eadca89cee92b4e0caf02234b4)・[同梱ライセンス（Apache-2.0）](licenses/cloudflare-skills.txt)

| 用途 | Skill |
| --- | --- |
| Cloudflare 製品の選定と実装 | [cloudflare](skills/cloudflare/SKILL.md) |
| Workers 上で動くエージェントの開発 | [agents-sdk](skills/agents-sdk/SKILL.md) |
| メールの送信・受信 | [cloudflare-email-service](skills/cloudflare-email-service/SKILL.md) |
| Durable Objects による状態管理 | [durable-objects](skills/durable-objects/SKILL.md) |
| 分離環境でのコード実行 | [sandbox-sdk](skills/sandbox-sdk/SKILL.md) |
| Workers の実装とレビュー | [workers-best-practices](skills/workers-best-practices/SKILL.md) |
| Workers のローカル開発とデプロイ | [wrangler](skills/wrangler/SKILL.md) |

`web-perf` と凍結中の製品専用 Skills は共通配布の対象外とする。Web 画面の表示や操作はブラウザーで確認できる。読み込み時の性能を手動で測るには Chrome DevTools の Performance パネルを使う。[Chrome の公式ガイド](https://developer.chrome.com/docs/devtools/performance/overview)
