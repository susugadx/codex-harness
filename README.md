# codex-harness

複数の開発プロジェクトや技術調査などで使う Codex の作業ルール、Skills、レビュー手順を管理する。

## 日常版を使う

Windows で正式配布後は、新しいチャットで「CSV の空行を除外する修正を実装して。既存の引用符処理は維持して」のように目的と条件を伝える。本人の実装依頼には [日常手順](AGENTS.md) の条件付きマージと安全な同期まで含む。「ローカル検証まで。commit・push なし」などの制限を優先する。相談・調査・設計・レビューだけでは変更しない。

親は本人が選んだモデル・推論強度・速度を保ち、採否・統合・終了判断を担う。実装依頼では[設計顧問を呼ぶ条件](AGENTS.md#設計顧問)を確認する。単独実装でも必須の検査は同じ。調査や設計で委任するときも[モデル選択](AGENTS.md#サブエージェントのモデル選択)に従う。

| 用途 | モデル ID | 推論強度 |
| --- | --- | --- |
| 親（日常の推奨候補、本人選択を優先） | gpt-6.3-astra | high |
| 限定調査、小実装、既存パターンの修正、再現済みの回帰確認 | gpt-6-luna | high |
| 入出力・互換性・設計が明確な機能やバグの修正、画面操作・確認 | gpt-6.1-terra | high |
| 広い依存や深い理解を要する実装・調査、通常の設計判断 | gpt-6.2-sol | high |
| 設計顧問、複雑な設計、原因不明、正常系と拒否系の両立、証拠で解消しない対立 | gpt-6.3-astra（明示的に未提供のときだけ gpt-6.2-astra） | high |
| 別々の QA・独立レビュー | gpt-6.2-sol | high |
| ローカル Codex Review（編集禁止） | gpt-6.2-sol | low |

委任する場合の例として、原因が判明した CSV の空行処理と回帰試験は Luna、既存の仕様に沿う CLI オプション追加と互換試験は Terra に任せる。複数の利用側を追って入力契約を決めるなら Sol を選ぶ。正常な読取と権限撤回を両立できない場合は、最初から Astra に反例の調査を依頼できる。採用した原因群は親が直接修正するか、委任先へまとめて返す。実装・調査の強度は表の標準値を使い、変更理由を仕事記録に残す。QA・独立レビューは Sol High、ローカル Codex Review は Sol 6.2 Low に固定する。担当モデルを理由に検査を減らしたり、Astra のレビューを一律に追加したりしない。

### GitHub の進捗を見る

「一覧に検索を追加して」のような実装依頼から親が[進捗共有](AGENTS.md#github-での進捗共有)の要否を判断する。共通ハーネス自身は[非公開の開発計画](https://github.com/users/susugadx/projects/1)で優先度・保留のラベルや親子関係を見て、Issue から判断の経緯、PR から実装・レビュー・CI をたどる。他案件ではその案件用の共有先を使う。長期方針や技術選定は既存の Notion・ADR、検証原本と所見処置は非共有の仕事記録を参照する。

[Issue の書き方と受入例](skills/issue-driven-development/SKILL.md)を使い、判断の経緯は Issue に、次の判断に必要な要約は Project に残す。共通ハーネスの開発計画では次のように読む。

| 見たいこと | 見方 |
| --- | --- |
| 進行中と次の候補 | 「いま見る」 で Status、担当親、次の一手、統括と優先度ラベルを確認する。候補の表示だけで着手しない |
| 上位に残る判断 | 「親子関係」 で親を展開し、完了済みの子も含めて各行を見る。Parent issue は上位の課題、Blocked by は着手を妨げる依存。子がすべて完了しても親の採否は別に確かめる |
| 再開できる条件 | 「保留の内訳」 で保留理由と次の一手を読む。例えば親の実運転が承認待ちでも、子の限定試験には別の結果や制約があり得る |

担当親は作業を受け持つ親、統括は委任して受け入れる側。役割名を使い、人の Assignees と分ける。未割当・未確認は推測で埋めず、空欄なら Issue と指示を確認する。担当親は着手・レビュー・保留・再開・統合などの節目に「誰が何をするか」を短く更新し、状態・保留ラベル・理由を照合する。再開時は解消した理由を消し、統括は委任・受入時に不足を補う。

Project は既存の項目とワークフローを優先する。例えば未完了 Issue の自動追加、追加時の Todo、終了時の Done を使い、親が初回の取り込み漏れや再開時の状態を補う。Done には撤回も含み得るため Issue の終了理由で区別する。更新前に状態から Issue を閉じる設定も確認する。親子を問わず、配布や実運用の確認などが残る間は Done に移さず、自動終了を招く操作を避ける。設定が不明なら Issue コメントで進捗を伝える。

### 別チャットへの委任と統括

「CSV の空行を除外して。引用符内は維持」のように受入と検証が一か所で済むなら、相談した親が実装できる。同じ目標で調査の問いや実装範囲を切り出せるなら[サブエージェント](#担当の起動と照合)を使える。独立した進行・終了判断を別の親に任せる場合は、本人が別チャットへの委任を明示した範囲に限る。相談だけを任せた相手に実装させない。

1. **送る前。** 統括は合意した目的、対象外、承認範囲と受入条件を[既存の Issue・Project](#github-の進捗を見る)に結び、担当、依存、統合順を確認する。機密、会話や生ログは載せない。担当ごとに最新の基準 SHA、専用 Worktree、所有範囲、禁止操作、検証、停止条件、返す成果を指定する。書き手と統合者を明確にし、範囲が重なれば順番を決める。
2. **新しい親の選定。** 本人の指定を優先する。指定がなければ難度・影響・利用枠から選び、通常は Astra 6.3 Medium を起点にする。例えば既存仕様どおりの一覧検索は Medium、終了判定・証拠・旧形式をまたぐ変更や復旧が難しい作業は初めから High 以上を選べる。本人が High を指定すれば前者も High。途中で Medium に変更したら、追加指示でも変更後の選択を保つ。統括自身、個人の既定値、速度設定を変更しない。日常の親の推奨、サブの選択、必須レビューの条件は維持する。
3. **送信と着手。** 送信結果と、担当が仕事 ID・基準・作業先を確認して着手した証拠を分ける。[仕事記録](templates/work-item.md)の実行条件に選定理由、起動時の指定、対応する保存ターンで確認できたモデル・強度、途中変更を記す。不明なら未確認とし、既存の担当の状況を確かめる。応答待ちや送信結果不明で同じ依頼を重ねない。
4. **介入と引き継ぎ。** 再開時は最新の本人指示と[全体欄](templates/work-item.md#全体の進捗と再開)、Issue・Project・PR、台帳と実際の SHA を照合し、担当と所有範囲、未完了、次の判断を復元する。同じ責務への修正が続く、累積差分で保証が増えるなどの場合は、次の編集前に当該担当へ[設計の見直し](AGENTS.md#設計顧問)を求める。レビュー回数だけで強度を上げない。交代は旧担当の停止・書き込み終了と引き継ぎを確認してから行い、[起動停止条件](#親が使う記録と終了判定)を守る。
5. **統合と受入。** 担当の親が承認範囲の検査、所見処置、終了判定と統合を担う。同一リポジトリでは統括が一人ずつ統合開始を認め、先行の結果と反映 SHA を確認してから後続に引き渡す。後続は[標準手順](AGENTS.md#github-案件の標準手順)で基準を再照合し、変更時は再固定して全検査を取り直す。先行結果が不明な場合や基準の一致を保証できない場合は統合を保留する。統括は完了報告と PR・CI、統合 SHA、配布、実効確認の到達点を分け、本人の受入条件を利用入口から照合する。共有先には不足と次の判断を残し、検証原本は参照で済ませる。

#### 担当別の依頼例

「設計顧問の手順実装と通知の効果比較をそれぞれ別チャットに任せて」と依頼された場合の例。共通の基準、禁止操作、停止条件は上記のとおり個々の依頼に含める。

- A に「[#66](https://github.com/susugadx/codex-harness/issues/66) の役定義と規約を担当。再相談の条件と新しい担当への引き継ぎを検証し、PR・検査・統合結果を返す。配布はしない」。
- B に「[#67](https://github.com/susugadx/codex-harness/issues/67) の隔離比較を担当。原本と個人設定は変更せず、相談が必要な例と不要な例で回答・採否・編集の順を返す。比較に使う規約の版を明記する」。

実際には [#68](https://github.com/susugadx/codex-harness/pull/68) で A の変更を統合し、B は[比較結果](https://github.com/susugadx/codex-harness/issues/67#issuecomment-7737661399)を報告した。統括は [#50](https://github.com/susugadx/codex-harness/issues/50) で実戦評価と Hooks の保留を別に追った。両担当の起動指定と初回の保存ターンは Astra 6.3 High で一致した。通常の Medium 選定と途中変更は手順例で、効果の比較は [#62](https://github.com/susugadx/codex-harness/issues/62) で扱う。

### 担当の起動と照合

既存30 Skills と[5役](agents)を使う。委任時は実装を `harness-worker`、通常の調査を `harness-investigator`、[設計相談](#設計顧問への依頼)を `harness-design-advisor`（台帳では実装は worker、調査と相談は explorer）に割り当て、仕事に応じてモデルを選ぶ。Astra に実装を任せる場合も実装役を明示する。役の指示は OS の権限隔離を保証しない。

1. 正式な起動機能で役・`model`・`reasoning_effort` を明示する。履歴の全面継承と上書きを併用できない環境では `fork_turns="none"` を使い、必要な条件を渡す。モデルと強度は各々、起動時指定、`[agents]` の既定、親の順で解決し、役 TOML の指定が優先する。起動時か既定でモデルを選び両方で強度を省略すると選択モデルの既定強度になる。役 TOML でモデルだけを指定しても解決済みの強度は保たれる。管理する5役ではどちらも固定しない。[公式の設定優先順位](https://learn.chatgpt.com/docs/agent-configuration/subagents#custom-agents)
2. [仕事記録](templates/work-item.md)で要求と選択理由を、起動結果・対応する子の保存ターンに結び付ける。再開時もターンごとに照合する。要求や自己申告だけで確認済みにせず、記録が示す設定までを報告する。許可されたローカル記録を使い、M6 は取得可能な場合の補助とする。照合のために共有範囲や起動方式を変更しない。
3. 不一致、機能の非対応、アクセス失敗、記録の欠測を区別する。指定条件を確認できない必須検査は未完了。別モデルへの変更は明示的に再割り当てし、必須の役・モデル・独立性は維持する。応答の回収後に、親が差分・検証結果と受け入れ条件を照合して採否を記す。

#### 難題の担当と計測

- `agentRecommendation` の親入力は `role: 'parent'` と本人選択の `parentModel`、`parentEffort`。旧形式の強度だけではモデルを特定できないため、両方を明示する。速度が分かれば `parentSpeed` も渡す。選択済みの識別子をそのまま返し、速度が不明なら省略する。提供可否の検証や設定変更は行わない。委任の要否は親が判断し、委任候補には台帳の役名（`role` は `worker` または `explorer`）と `difficulty`（`bounded`、`specified`、`complex`、`hard`）を指定し、親が直接行う場合は `direct: true` とする。[厳密比較](docs/team-observation.md#同一対象の厳密比較と判断) の群は従来どおりで、日常の推奨から割り当てない。

- [難題のモデル選択](scripts/lib/model-selection.mjs)には現在の実行先と環境の版を識別する `environment` を渡す。`probe` には当該環境の 6.3 の提供状況や、調査・実装での 6.3 High の照合記録があれば渡す。6.2 の代替実行は仕事記録に分けて残す。初回や環境更新後の未観測（`unobserved`）でも Astra 6.3 High を選び、事前の小問は不要。現在の環境で明示的に未提供（`unsupported`）のときだけ 6.2 High を選ぶ。候補の選択と実行確認を分け、実際の依頼で要求・起動・受入を試行 ID、起動・保存・受入をターン ID で照合する。アクセス拒否・上限・起動失敗・不一致・欠測では、元の結果を記録し、原因と旧担当の終了を確認してから明示的に再割り当てする。本人の親モデル・強度・速度設定を保つ。Persistent・Max・Ultra・Fast・Ultrafast は自動で選択しない。
- 原因と修正契約が固まれば、証拠、修正箇所、維持条件、正常・失敗対照を渡し、手戻りが少ない Sol または Terra に引き継げる。難しい判断が実装中も続く場合や初めから困難な実装を委任する場合は、Astra を選べる。委任した仕事の同原因の修正は元担当へまとめて返し、交代時は引き継ぎ・再調査の量を運用負担に記す。
- 起動時は仕事・試行、固定対象、問い、所有範囲、利用側、維持条件、禁止操作、検査、証拠の場所、返す内容を短く渡す。繰り返す修正は実装担当の継続を優先する。成功時は対象・終了値・件数・原本、失敗時は最初の原因と関連箇所を返す。全応答と原本は既存手順で保存する。完了通知を使い、進捗のない照会は間隔を延ばす。待機時間と利用量を個別に計測し、追加検査の理由を記録する。
- [観測コマンド](docs/team-observation.md) で既存の仕事の利用量・運用負担を集計できる。役・モデル条件、観測範囲、失敗試行、品質を記録する。

#### 設計顧問への依頼

[相談の契機と修正前の照合](AGENTS.md#設計顧問)に従い、初回も再相談も `harness-design-advisor` を毎回新規に `fork_turns="none"` で起動する。前の担当への追加質問で代用しない。役が未読込なら同じ定義を新規の標準担当に渡し、専用役の発見とは区別する。履歴を切れない場合は委任を見送る。`agentRecommendation` には `role: 'explorer', difficulty: 'hard'` と上記の `environment`、該当する `probe` を渡す。起動時に `model="gpt-6.3-astra"`、`reasoning_effort="high"` を明示する（[明示的な未提供時のみ代替](#難題の担当と計測)）。[参考調査](AGENTS.md#実装時の分担と記録)でも相談ごとに一意の試行 ID を付け、仕事記録で担当の違い・起動・保存ターンと結果を照合する。

本人要求、合意済みの制約、正式な保証と対象外は初めから伝える。仕事・試行、許可範囲、調べる原本と利用側、基準から対象版までの累積差分、実装・テストの増減、確認済みの反例と正常対照を添える。親や以前の顧問の結論、レビューの修正案は伏せ、これらが混じる記録は丸ごと渡さない。

> 仕事 H・試行 D2。架空の履歴画面で、本人要求は新規実行に現在値、履歴に保存値を使うこと。旧データの欠測補完は対象外です。基準 S0 から S2 までに一覧の値選択を変更し、詳細表示を追加しました。テストは一覧と新規の2件増です。保存後に設定を A から B に変えると一覧は A、詳細は B、変えなければ両方 A でした。対象はこのリポジトリの仕様書、両版の差分と画面・テストの読み取りのみ。再委任は禁止です。どこで値を選ぶべきか、問い自体も含めて検討してください。

独自評価を受けてから、親が必要な指摘原文、過去の判断と助言、自案を照合する。仕様やコードに戻り、採否を左右する挙動は対象版の利用入口で反例と正常対照の実測を比べる。実測が足りないときだけ許可範囲で試し、未確認の仮説を事実として採用しない。上例で詳細も正式な履歴なら、保存値を使うための設計変更が必要になる。欠測値まで推定する提案は別に扱う。

顧問は QA・独立レビュー・所見の独立確認を兼ねず、助言を検査実績に含めない。親は参考調査も並列数・起動上限に含め、失敗や未回収を記録する。

### 並行開発の仮統合

例えば、共有関数の引数を変更する一方で、別担当が旧形式で呼び出すテストを追加した場合、Git で競合せず本体がビルドできても、テストのコンパイルで失敗し得る。変更ファイルが別でも利用側まで追う。

1. 親は独立した一時リポジトリに出力先・テストデータ・ポート等の資源も隔離し、全工程で Git の置換を無効にする。他担当の環境や未コミット差分には手を加えない。競合する検査は[直列化](#正規検査の共有と並行実行)し、安全に隔離できなければ実行しない。各リポジトリの基準と各 HEAD を SHA で固定し、基準を含まない版は追従後に再固定する。
2. 未コミット版は担当が承認範囲だけで[固定済み](#コミット前後の照合)の場合に限る。範囲外の変更が混在すれば見送り、仮統合のために元の index を変更しない。承認範囲の差分を同じ HEAD に再現し、対象 ID・ツリー ID・実バイトが一致した場合だけ、隔離先で元の HEAD を親に固定ツリーから作った一時コミット（`git commit-tree`）をその版として使う。一時コミットは共有・公開しない。
3. 固定した main の基準 SHA をクリーンな detached HEAD とし、最初の版から予定の統合順・方式で一つずつ取り込む。通常マージの例は `git --no-replace-objects merge --no-commit --no-ff <対象版のSHA>`。競合やエラーで止め、マージ結果は検査前に隔離先で一時コミットして HEAD にする。取り込み済みなら現在の HEAD を使う。検査に成功した候補だけを次の土台にする。複数リポジトリでは提供側と利用側のコピーを接続し、新旧混在も試す。
4. 最終状態と、個別に main に入る各中間状態で、次に進む前にビルドと利用側を含む関連テストを行う。HEAD 参照や checkout 時の変換に注意し、検査が実際に使う版・ツリー・実バイトを未変更ファイルも含めて照合する。固定できない入力、予定の履歴を再現できない場合の競合有無など、同等性を示せない範囲は未確認とする。
5. [仕事記録](templates/work-item.md)に判断理由、試した版と順序、検査結果・未確認を簡潔に残す。競合や失敗は担当と原因を調べ、修正先・統合順を調整して再確認する。

先行変更が main に入った時点で親は fetch し、後続作業への影響と残る仮統合の要否を見直す。仮統合が成功しても[標準手順](AGENTS.md#github-案件の標準手順)の正式検証は省略しない。統合直前にも再 fetch する。基準や差分が変われば最新基準に追従し、対象を固定し直して[全検査を取り直す](#正規検査の共有と並行実行)。

### 正規検査の共有と並行実行

1. 親は[固定した対象](#コミット前後の照合)ごとに、実行したコマンドと出力・終了値を対象 ID に結び付けて保管する。[仕事記録](templates/work-item.md)の同じ欄に対象 ID、実行環境、各コマンド・終了値・件数（失敗・スキップを区別）と原本への参照を一度だけ残す。各担当には許可範囲内でこの参照を渡し、生ログを Git や PR に転載しない。
2. 4経路の QA・独立レビューは固定後、正規検査中でも全差分と影響先の調査に着手できる。各自で基準・対象パス・対象 ID を実際の検査対象と照合し、完了した原本と記録を突き合わせ、要件に対する独自検査を行う。たとえば CSV の空行除去なら QA は利用入口から正常入力と不正入力、独立レビューは引用符内の改行と実際の空行を比較する。全件成功の報告だけで済ませず、対象違い・途中出力・欠落・不一致は解消まで未完了とする。
3. 同じ条件の自動検査を確認のためだけに繰り返さない。環境依存、不安定な試験、証拠不足、独自再現などでは目的と理由を添えて再実行できる。前の失敗や未確認も残す。正規結果が揃ったらローカルレビューを開始する（4経路では両担当と並行可能）。出力先・共有状態・資源の競合があれば該当検査だけ直列にする。QA・独立・ローカルの結論は互いに先渡ししない。
4. 親は全結果を回収して[所見を処置](#所見の処置と終了判定)する。失敗や重要な未確認を残して進めない。基準・差分の変更後は全検査を取り直す。別版の原本では代替しない。

### レビューの確認

ローカルでは、親が検査時に固定した基準 SHA とステージ済みツリー（commit 後は最終 HEAD のツリー）を比較する。前の commit を含む PR 全体が対象。未ステージ・未追跡なし、Git の終了値 0、変更一覧・内容と検査対象の一致を確認する。例では `$baseSha` と `$tree` に記録済みの完全なオブジェクト ID を使う。

```powershell
git --no-replace-objects diff --no-ext-diff --no-textconv --no-color --no-renames --ignore-submodules=none $baseSha $tree --
```

固定した両ツリーをそれぞれ `git --no-replace-objects ls-tree -r -z` で列挙してパス・モード・オブジェクト ID を比較し、変更一覧と差分本文を突き合わせる。差分からパス一覧を得る際も `--ignore-submodules=none` を使う。サブモジュールやリンクの変更など targetIdentity が扱えない対象は除外して合格にせず保留する。Git 属性などで本文が省略されたテキストは、変更前後の各ツリーに存在する側の blob を Git から直接取り出し、パス・変更種別とともにレビューに含める。バイナリや特殊な文字コードは対応する検証方法で内容を確認する。承認外の内容・機密は送信せず、必要な内容を確認できない場合は保留する。

#### ローカル専用レビューの自動起動

親が固定した Worktree で、本人の `/review` 入力を待たずに通常の Git 取得を優先する。どの経路でも親の実効権限を超えず、本人の最新の制限と案件・OS・Codex・組織の制約を守る。担当のツールを含め調査・送信を承認範囲に限れない経路は使わず、どちらも使えなければ起動せず保留する。開始時に親チャットで対象・取得方法・実行権限・指定モデルと強度を伝える。

1. **通常は担当が Git で取得する。** HEAD が基準そのものなら `--uncommitted`、全変更を commit 済みでクリーンなら `--base $baseSha`。置換参照、比較基準、属性や外部変換などの影響がなく、上記の全差分と一致する場合に限る。
2. **通常の Git 取得で安全に全差分を得られない場合だけ親が渡す。** 先行 commit とステージ済み修正の混在で一部が欠ける、Git が拒否される、通常経路では下記の依頼文が届かず案件規約でも調査範囲を限定できないなど、具体的な理由を残す。既知の失敗を繰り返さず、同じ専用レビューの標準入力（`-`）に全差分を渡す。Git 取得に失敗した試行は打ち切り、管理情報の直接解析で代用しない。取得不全の試行と既出所見も残す。

[権限拡大の別途承認](AGENTS.md#適用範囲)として、`susugadx/codex-harness` の所有者は 2026-12-15 に、本人所有の信頼済み案件でのローカル専用レビューの通常 Git 取得に限りフルアクセスを継続承認した。他の利用者にこの承認は引き継がれない。根拠は本人の直接の指示、または本人が承認して固定した規約のこの記録を使う（配布先は配布 SHA、本ハーネスでは承認済みの基準 SHA から読む）。審査中の差分や作業ツリーの記述だけで権限を広げない。

親は有効な継続承認の対象であること、案件と差分を信頼できること、親の実効権限が `danger-full-access` で下記の読み取り調査限定を守れることを確認する。すべて満たせば再承認や `read-only` の先行試行なしで `danger-full-access` を使う。承認の撤回・不明、所有・信頼が不明など条件が揃わなければ `read-only` で Git 取得を優先する。標準入力は常に `read-only` とし、制約を迂回したり親や個人の設定を変更したりしない。

フルアクセスでは作業ツリー外への書き込みや通信も可能になる。起動前に担当へ適用される案件規約などで読み取り調査限定（編集・テスト実行・外部送信禁止）を伝えられるか確認する。制限が届かない場合はフルアクセスを使わない。通常の Git 取得では担当のシェルに GIT_OPTIONAL_LOCKS=0 を渡し、git status などによる任意の index 更新を抑える。これは書き込み全般を防ぐものではない。対象に意図しない変更があれば検査を止め、変更を保持して報告する。

```powershell
$gitSandbox = 'read-only'  # 通常の Git 取得で上記の継続承認条件を満たす場合は 'danger-full-access' を指定
$reviewArgs = @('--model', 'gpt-6.2-sol',
    '-c', 'model="gpt-6.2-sol"', '-c', 'review_model="gpt-6.2-sol"',
    '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"', '--json', 'review')
# 条件に合う一行だけを実行
codex exec --sandbox $gitSandbox -c 'shell_environment_policy.set.GIT_OPTIONAL_LOCKS="0"' @reviewArgs --uncommitted
codex exec --sandbox $gitSandbox -c 'shell_environment_policy.set.GIT_OPTIONAL_LOCKS="0"' @reviewArgs --base $baseSha
$request | codex exec --sandbox read-only @reviewArgs -
```

`$request` は UTF-8 の依頼文に基準・対象 ID、上記の全差分（新規の全文を含む）、利用入口と正規検査の要点を添える。関連ファイルの一括連結、同じ本文の再添付、Bridge 経由の再取得は不要。依頼例は次のとおり。

> 全変更をレビューし、影響を受ける利用側・関連実装・テスト・既存仕様を自分で選んで読み、根拠箇所と未確認範囲を報告してください。既存の node_repl が使える場合は node:fs/promises の readdir と readFile で承認範囲内の通常ディレクトリ・ファイルだけを参照できます。リンク先、作業ツリー外、Git 管理情報、秘密情報、外部サービス、シェル・子プロセス、書き込みは対象外です。

Windows では同一ユーザーの非昇格の外部 PowerShell 7 で同じ信頼済み CLI と対象を使える。管理制約を維持し、保護の解除や権限拡大で補わない。プロンプトは OS の隔離を保証しない。[安全条件](SECURITY.md)を満たせない場合は保留する。

専用レビューに全差分と影響先の調査を任せる。親は[固定した対象](#コミット前後の照合)と結果を次の順に確認する。

1. リポジトリ、Worktree、基準、対象 ID と変更一覧を起動指定に照らし、前後の一致を確かめる。通常は新規・削除を含む全変更を覆う Git 取得の成功、標準入力では親が渡した全差分と受領状況を確認する。親側の表示省略だけなら再起動しない。担当側の入力が切れた場合は、担当が分割取得や直接参照で欠落範囲を補ったことを確認する。補完不明なら `fullInput: true` にしない。
2. 保存ターンで専用レビューの実効モデル gpt-6.2-sol・強度 low、指定した権限と承認ポリシー never を照合する。終了値 0、最終応答、影響先を調べた根拠と重要な未確認の有無を確かめる。どの取得方法・権限でも完了前に保存履歴から編集・テスト実行・外部送信など承認外の操作の有無を確認する。疑いがあれば該当箇所を調べ、逸脱や確認不能は保留する。
3. [仕事記録](templates/work-item.md)には確認結果と根拠の参照、例外を残し、調査ログを転記しない。保存出力の全文一致、モデルへの一行ごとの到達証明、全操作の逐次監査や案件別の照合スクリプトは不要。

例えば、ステージ済みの変更に対して未ステージ分しか取得していなければ、コマンドが成功しても入力不足。担当側で欠けた差分を別途取得できない、取得範囲が不明、影響先を読めない、対象や実効条件が違う場合も[保留](docs/review-evidence.md#検査入力)する。取得済みの所見を残し、不足を解消してから再検証する。指摘ゼロで代用しない。

調査が長引くときや進行が止まったときは、親チャットで最後に確認できた作業、未確認の範囲、次の対応と本人の判断が必要かを短く伝える。途中の状況を取得できない場合はその旨を伝え、完了や所見の有無を推測しない。

切替時は理由と新しい起動条件を伝える。親チャットに試行ごとの実効権限・モデル・推論強度（未確認ならその旨）、終了時刻・所要時間、完了か保留かを伝える。各指摘は原文の重大度、ファイル名・行番号、概要、親の採否・理由と修正方針を示す。判断待ちは明記し、採否が決まったら追記する。

#### Cloud の徹底モードとレビュー結果

[Cloud 設定](https://chatgpt.com/settings/code-review) で対象リポジトリの設定と個人の「徹底的なコードレビュー」を照合し、有効な設定がオンであることを最初に確認する。対象リポジトリとレビューを依頼するアカウント、リポジトリ設定が継承か上書きか、確認日時・出典を仕事記録に残す。有効な確認記録を後続の PR でも継続利用する。

同じリポジトリ・依頼アカウントでは、元の確認記録に設定変更・リセット・アカウント変更・レビュー設定に関する具体的な異常の発生と解消を日時・根拠付きで追記し、これらが生じた場合だけ設定を再確認する。後続の仕事では、この記録の最新状態を照合して利用した確認日時・出典を残す。画面の取得不能だけなら取得失敗を記録して有効な確認記録を継続利用する。根拠がない場合や再確認が必要なままの場合は、旧記録で進めず統合と配布を保留する。

対象レビューの実行時点で徹底モードが有効だったことを照合する。確認済みの永続設定が実行時点をカバーしていれば、その記録を使う。初回確認前や設定変更等の影響で、実行時点の有効性を確認できない結果は、オンの確認後に最新 HEAD で取り直す。

自動実行されなければ PR で `@codex review` を依頼する。受付の反応だけでは完了にしない。レビューの commit ID、または対象 SHA を特定できる依頼と完了結果を PR の最新 HEAD と照合し、所見を処置して、必要な CI も同じ HEAD で確認する。レビュー結果の未取得・不一致や CI 未達は統合を保留する。

### コミット前後の照合

1. Git の照合では置換オブジェクトを無効にする。検査開始時に基準 SHA、検査時の HEAD、クリーンな作業差分（全変更をステージ済みで未ステージ・未追跡なし）、対象パス、対象 ID、`git write-tree` のツリー ID、対象ファイルの実バイトのハッシュと削除の別を記録する。検査入力の実バイトと記録したツリーの blob・ファイル種別・実行属性を照合する。改行差も検査・実行への影響がないと確認できる場合だけ許容する。変換や環境差で同等性が不明なら、固定ツリーの内容を再現した別のクリーンな作業先で原本との一致を確認して全検査を取り直す。確認不能なら保留する。commit 直前に再計算し、同一性を確認する。
2. commit 後に親が検査時の HEAD だけであること、`git rev-parse 'HEAD^{tree}'` が記録と一致し、作業ツリーがクリーンで対象の実バイトも変わらないことを照合する。最終 HEAD と再計算した対象 ID を元の記録に追記する。
3. HEAD と index も対象 ID に含まれる。対応を証明できた場合は、検証時の ID のまま finish を実行し、別途、対応記録の最終 SHA と PR の最新 HEAD・Cloud・CI を照合する。証拠の ID は書き換えない。対応不明・差異・HEAD 依存の検査がある場合は push 前に最終 HEAD で全差分のテスト、ローカルレビューと、4経路の場合は QA・独立レビューを取り直す。基準や差分が変わった場合も再検証する。

### 親が使う記録と終了判定

[実行例と異常系](tests/work.test.mjs) を参照。Node.js 26 LTS（既存の Node.js 22 も利用可）からハーネスの scripts/lib を import する。Windows の Git は標準の Program Files 配下を使用する。

- 親専用の Git 外の絶対パスで updateLedger を使い、初回だけ newWork を呼ぶ。新規 GitHub 案件の既定は `newWork(workId, { reviewMode: 'two-source' })`。[案件で4経路が必須なら four-source、再開なら保存方式](docs/review-evidence.md)を使う。予算も同じオプションに指定する。既存 API の方式省略は4経路なので混同しない。reserve で一意の試行 id、担当 agent、役 role、仕事の単位 task、完了済みの依存試行 dependsOn を渡す。編集する場合は必ず checkout と writes を宣言する。並列数は newWork の parallel で調整する。4経路での QA と独立レビューは各役の既定 task で全体を確認し、追加の担当に固有の task を指定する。追加の独立レビュー担当も役定義どおり全差分と直接の利用側を確認したうえで、担当ごとに異常系や権限など指定の観点を深掘りする。特定箇所だけの調査は explorer に任せ、独立検査の証拠に算入しない。回数を明示的に制限した場合だけ、予約で失効する検査と全体検査の残り枠を照合する。同じ対象の失敗・停止には利用可能な障害再試行枠を見込む。実際に infra-retry を使うのは障害復旧の証拠がある場合に限る。実装・調査では明示した対象と依存する検査の対象をそれぞれ維持し、対象の変更や取り外しは修正として扱う。後発の失敗や他の作業による障害枠の消費で不足したら合格にせず停止する。追加は initial、再検査は同じ役・task の先行試行と新しい進捗証拠を伴う fix とする。全員を別人とし、追加分も最新の応答が必要。台帳で管理する仕事は予約後に起動し、回収後に settle する。再試行では元の task を維持し、変更根拠の SHA-256 を progress に渡す。
- completed は応答の回収を示す。所見は親が別に管理し、reserve の計算は試行の状態と依存に限る。明示上限がある場合、追加の分担を予約する前に親が未解決所見・未回収分を確認する。修正や再検査が必要な対象への追加は保留し、修正後の全体・既存分担の再検査を優先する。例えばレビュー2枠で初回に重大所見があれば、残る1枠は修正後の全体レビューに使う。上限内で必要な検査を揃えられなければ停止し、不足を報告する。
- dependsOn は後で更新されたら後続も失効させる現行の依存だけに使う。修正前の所見は仕事記録に元の試行 ID・対象・所見・処置を保存し、その記録の SHA-256 を修正試行の progress に渡す。例えば A の QA 所見を直すとき、A の QA は修正の根拠として残し、修正の dependsOn には入れない。新しい対象 B の QA・レビューは修正試行に依存させ、B の証拠だけで判定する。
- 親が targetIdentity で算出した targetId を QA・レビューの予約と依頼に含める。応答と起動履歴を照合してから verified と readOk を判定する。finish に必須テスト名、実測結果、担当の証拠、未解決事項を渡す。記録自体は権限を強制しない。終了直前に対象が変わったら取り直す。
- 台帳のロックが残ったときは所有プロセスの終了と台帳の状態を確認する。台帳のロックや試行が回収不能のまま別の試行を始めない。振り返りには retrospective を使用する。

[共通ハーネスの継続改善](docs/continuous-improvement.md) に、日次の観測を候補、比較評価、採否、効果観測へつなぐ手順と CTO の照会方法を示す。

### 所見の処置と終了判定

[共通規約の採否](AGENTS.md#所見の採否) を全工程に適用する。仕事ごとに一意の workId を使う。2経路では親が入口と反例を検証し、追加調査と必要な独立確認を仕事記録に残す。これらを `roles` に混ぜない。4経路では最新の全 QA・独立レビューの元応答（追加 task を含む）を渡す。どちらも `findingDispositions` を `finish` に必ず渡す。所見ごとに処置を1件、ゼロ件でも `[]` を明示する。必須検査の不足・未処置・判断待ちは `outstanding` に残す。

#### GitHub 案件

[方式別の入力例と判定方法](docs/review-evidence.md) に従い、同じ仕事記録から `reviews` も毎回渡す。外部結果は自動取得されない。

- **commit 前**に親が正規テストとローカルの全応答、4経路では QA・独立レビュー（追加 task を含む）の全応答、過去所見を照合する。各原文に一意の `rawRef` を付け、4経路のみ最新試行の `roles`、両方式で `reviews.local`、`reviews.previous` を準備する。旧 Cloud 所見を含め、固定したツリーでの修正確認、全所見の採否と根拠、必要な独立追補・本人判断まで済ませる。取得不能・不一致・未完了、修正必須や判断待ちがあれば停止する。まだない PR HEAD や外部結果は補わず、暫定集計で終了しない。
- **統合前**に[対応記録](#コミット前後の照合)、最新 HEAD の Cloud 徹底レビューと必要な CI の結果を加える。旧 Cloud 所見は最新 HEAD で再検証し、`verifiedHead` と `verifiedTargetId` を揃えて処置を確定する。2経路の親の追補は両原文と最新 HEAD に結んでこの時点で確定する。独立確認が必要な処置を更新した場合は最終内容で確認を取り直す。各原文の件数と順序を照合し、集計から所見参照を再利用する。全件の処置を `findingDispositions`（ゼロ件は `[]`）に、未解決・判断待ちや外部検査・設定の証拠不足も `outstanding` に渡す。旧所見は現行応答と分け、再掲されなくても追跡する。
- `status`、`problems`、`findingSummary.outcome` を確認する。未取得はゼロ件にせず、保留中は進めない。指摘ゼロと所見あり・根拠付き進行可を分け、未修正事項と根拠を報告する。次の検査へは `findingSummary.carryForward` を引き継ぐ。

#### GitHub を使わない案件と旧形式との互換性

`reviews` を省略した[従来の呼び出し](tests/work.test.mjs)と台帳は維持する。旧形式の `findingSummary` は最新試行の QA・独立だけを集計する。所見参照は `{ workId, targetId, attemptId, number }`（原文順、1始まり）。[処置と追補](docs/review-evidence.md#処置と追補)のうち反証・見送り・受容・重複と、major の非ブロッカー判断や受容に必要な独立確認を適用する。ローカルを含む外部結果・過去所見は親が別途照合する。

`findingDispositions` の省略は既存 API の互換用に限る。major で停止し minor の処置を検査しないため、日常手順には使わない。GitHub 案件では旧形式の判定だけで進めない。

### 一時配布と復元の確認

PowerShell 7.4 以上でこのリポジトリのルートから実行する。個人環境へは適用しない。対象は既存の規約原本、Skills、5役で、親の進行手順は上記の参照で使う。

```powershell
$base = if ($IsWindows) { Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp' } else { '/tmp' }
$path = Join-Path $base ('harness-' + [guid]::NewGuid())
$dest = if ($IsWindows) { (New-Item -Path $path -ItemType Directory -ErrorAction Stop).FullName } else {
    [IO.Directory]::CreateDirectory($path, [IO.UnixFileMode]448).FullName
}
$sync = @('-NoProfile','-File','scripts/Sync-Harness.ps1','-DestinationRoot',$dest)
$plan = pwsh @sync -Mode Plan | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$plan.planDigest) { throw '計画を確認してください' }
pwsh @sync -Mode Apply -ExpectedPlanDigest $plan.planDigest
if ($LASTEXITCODE -ne 0) { throw '適用結果を確認してください' }
pwsh @sync -Mode Verify
if ($LASTEXITCODE -ne 0) { throw '差分とバックアップを確認してください' }
pwsh @sync -Mode Restore
if ($LASTEXITCODE -ne 0) { throw '競合を確認し、手編集を保持してください' }
```

`PendingRecovery` が出た場合は書き込みを中止する。同じ配布先で `$pending = pwsh @sync -Mode Plan | ConvertFrom-Json` を実行し、中断した処理と全ファイルが今回の管理対象であると確認した場合に限り、`pwsh @sync -Mode Recover -Scope All -ExpectedPlanDigest $pending.planDigest` を実行する。成功後は同じ配布先で Plan から再確認する。手編集があれば復旧を強行しない。

復元は直近の適用範囲が対象。バックアップと中断時の一時ファイルが残る場合がある。検査条件は [CI](.github/workflows/harness-checks.yml)、制約は [SECURITY.md](SECURITY.md) を参照。

### Windows 個人環境への正式配布

1. 本人の配布承認後、デスクトップの `開発\共通基盤\codex-harness` で main を安全に同期する。配布元はレビュー・CI 済みの PR と同じツリーの統合 SHA に固定する。現在ブランチが main、HEAD がその SHA、ステージ済み・未ステージ・未追跡がないことを処理前後に確認する。配布とコミット対応の Git 照合にはすべて `git --no-replace-objects` を使う。実行前に Sync-Harness.ps1、読み込む HarnessDistribution.*.ps1、manifest と全配布原本の実バイトを固定 SHA の Git blob と照合する（テキストの CRLF と LF のみ同一視）。不一致・リンク・未確認のまま実行しない。上記の新しい一時領域で Verify まで進め、出力をそのコミットの原本と改行差を除いて照合する。Sync-Harness の宛先制限は維持する。
2. 書き込み前に、規約・役・モデル設定・配布 SHA の `~/.codex` と Skills の `~/.agents/skills` の両方が本人の承認した配置先であることを個別に照合する。実効 Codex ホーム（`CODEX_HOME`、未設定なら `~/.codex`）も前者と一致することを確認する。別ホーム、優先される AGENTS.override.md、リンク、照合不能の場合は変更を保留する。一時出力の規約・30 Skills・5役を同じ相対パスでユーザーホームと比較する。配布元の40桁の統合 SHA を `~/.codex/harness-daily.sha` に記録し、規約と同様に差分・復元対象とする。変更対象は旧版と一致する管理ファイルまたは新規ファイルに限る。リンク、手編集、同名の別定義、競合があれば停止する。変更前のバイト列・新規の別、適用前後のハッシュと配布 SHA を Git 外の本人専用領域に保存する。
3. 親モデル設定の変更が承認された場合のみ、個人の `~/.codex/config.toml` のトップレベルで必要な項目だけを差分適用する。通常の配布では本人のモデル・推論強度・速度設定を保持する。下記は本人がこの組み合わせを選んだ場合の新規設定例。選択が不明なら推測で書き換えない。plan_mode_reasoning_effort、review_model、速度設定を含む他のキー、Hooks、MCP、Plugins、認証、権限、無効化設定は保持する。適用・復元とも各ファイルは排他的に開き、同一ハンドルで旧内容の再照合から書き込み・検証まで他の変更や差し替えを防ぐ。新規作成は既存なら失敗させる。排他できない場合や中断・不一致では停止し、記録と実データを確認する。確認済みの規約・Skills・役定義の差分を一時出力から個人側へコピーする。配布 SHA と承認範囲の差分を反映し、全対象を予定したハッシュと照合する。稼働中のセッションは再起動せず、新規チャットで規約の参照、5役の発見、本人の親設定、起動した担当の保存ターンにあるモデル・推論強度とレビュー設定を確認する。

```toml
model = "gpt-6.3-astra"
model_reasoning_effort = "high"
```

各ファイルの変更前に、本人専用の Git 外の復旧記録へ識別情報・変更前後のハッシュ・操作の開始を永続化し、検証後に完了を記す。中断時は再適用を止める。排他を取り直し、記録と元データ・予定データを照合する。途中の書き込みは現状を別途保全し、当該操作の中断と特定できるときだけバックアップから操作前へ戻す。由来不明の差異や手編集は上書きしない。

個人側の通常の復元は適用後ハッシュと一致する対象に限り、保存した旧バイト列に戻し、今回新規のファイルだけ取り除く。差異があれば手編集を保持して停止する。一時領域は上記の Restore で戻す。Cloud の設定は別管理とし、変更があれば旧値も記録する。

## 成果物の保存と CTO への引き継ぎ

案件の既存資料は Bridge の M2 で参照できるか確認し、その参照を [仕事記録](templates/work-item.md) に残す。新しく作る公開用の引き継ぎ文、報告、調査結果は、親が仕事・試行に結び付け、本人の承認範囲で保存・登録する。

### 新しく作った成果物

1. 親は既存の本人専用台帳を使う。試行を `reserve` するとき、既存の `checkout` と `writes` に加え、生成元 Worktree の Git ルートの絶対パスを `artifactWorktree` に渡す。親が生成元 Worktree の Git ルートで予約する場合は `reserve(work, { id: 'report-1', role: 'parent', agent: 'lead', artifactWorktree: process.cwd() })` と指定できる。台帳は生成元 Worktree と重ならない本人専用ディレクトリに置く。同じパスで Worktree を作り直した場合は、新しい実体を予約した試行を使う。
2. 親は新規生成した本文を確認し、本人が承認した案件・種別、指定した信頼済みの Bridge 実行ファイルと設定ファイルを使う。登録権限は Bridge の案件別所有者設定 `artifact_root` と `artifact_kinds` で決まる。
3. 配布で固定したコミットのクリーンなチェックアウトから、[入口](scripts/artifact-handoff.mjs) と、`scripts/lib/work.mjs`、`scripts/lib/target.mjs` を含むすべての直接・間接の依存ファイルを同じコミットの Git 原本と照合する。生成元の Git ルートで Node.js 26 LTS または 22 と PowerShell 7.4 以上を使う。以下の `$harness` は固定チェックアウト、`$ledger` は既存台帳ディレクトリ、`$draft` は作成した公開用本文、`$bridgeExe`、`$bridgeConfig`、`$projectId` は所有者指定値。

```powershell
function Invoke-ArtifactSave {
    param([string] $EntryPoint, [string] $Text, [string[]] $Options)
    $ErrorActionPreference = 'Stop'
    $result = [pscustomobject]@{ ExitCode = 1; CliExitCode = $null; TransportFailed = $false; Reason = $null }
    $process = $null
    try {
        $utf8 = [Text.UTF8Encoding]::new($false, $true)
        try { $bytes = $utf8.GetBytes($Text) }
        catch { $result.Reason = 'invalid_utf16'; return $result }
        if ($bytes.Length -gt 32KB) { $result.Reason = 'text_too_large'; return $result }
        $sha = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
        $nodeExe = (Get-Command node -CommandType Application | Select-Object -First 1).Source
        $start = [Diagnostics.ProcessStartInfo]::new($nodeExe)
        $start.UseShellExecute = $false
        $start.WorkingDirectory = (Get-Location).Path
        $start.RedirectStandardInput = $true
        $start.StandardInputEncoding = $utf8
        foreach ($arg in (@($EntryPoint, 'save') + $Options + @('--sha256', $sha))) {
            $start.ArgumentList.Add($arg)
        }
        $process = [Diagnostics.Process]::Start($start)
        try {
            $stdin = $process.StandardInput.BaseStream
            try { $stdin.Write($bytes, 0, $bytes.Length) }
            finally { $stdin.Dispose() }
        }
        catch { $result.TransportFailed = $true }
        $process.WaitForExit()
        $result.CliExitCode = $process.ExitCode
        if (!$result.TransportFailed -or $result.CliExitCode -ne 0) {
            $result.ExitCode = $result.CliExitCode
        }
    }
    catch { $result.Reason = 'process_failed' }
    finally { if ($null -ne $process) { $process.Dispose() } }
    $result
}

$handoff = Join-Path $harness 'scripts/artifact-handoff.mjs'
$saveOptions = @('--ledger', $ledger, '--work', 'sample-work', '--attempt', 'report-1',
    '--kind', 'handoff', '--format', 'md', '--project', $projectId,
    '--bridge-exe', $bridgeExe, '--bridge-config', $bridgeConfig)
$handoffResult = Invoke-ArtifactSave -EntryPoint $handoff -Text $draft -Options $saveOptions
```

この関数は呼び出しごとに本文を厳密な UTF-8 に変換し、そのバイト列から SHA-256 を計算して `--sha256` に渡す。不正な UTF-16 や上限を超える本文の場合は CLI の起動前に結果を返す。標準入力に直接書き込み、本文の末尾に改行を追加しない。CLI は EOF まで受信したバイト列を送信側の SHA-256 と照合し、一致した本文だけを保存・登録に使う。登録を指定する `save` では `--sha256` が必須。ローカル保存だけの場合は `--project`、`--bridge-exe`、`--bridge-config` の3つを省略でき、`--sha256` を指定した場合は同じ照合を行う。

`$handoffResult.ExitCode` は呼び出し全体の結果、`CliExitCode` は今回の CLI 終了値。CLI が起動しなかった場合は `CliExitCode` が空で、`Reason` に理由を示す。`TransportFailed` は入力転送の失敗を示す。転送が失敗して CLI が `0` を返した場合でも、呼び出し全体は終了値 `1` になる。

Markdown には `--format md`、テキストには `--format txt` を指定する。上限は 32 KiB。空や空白だけの本文、不正な UTF-8、タブ・改行・復帰以外の C0 制御文字および DEL・C1 制御文字は非テキストとして拒否する。Unicode の書式文字を含む本文の公開可否は Bridge が判断し、拒否された場合も保存ファイルは残る。

出力 JSON の `local.file` と `local.sha256` が保存位置と版を示す。`registration.status` は `registered`、`failed`、`not_requested` のいずれか。`registered` の `project_id` と `artifact_id` は CTO が取得するときの参照先になる。親は仕事記録と完了報告にこの参照と結果を残す。`failed` の `publication` は、CLI 未起動の `not_attempted`、明示拒否の `rejected`、公開有無を確認できない `unconfirmed` を区別する。

| 終了値 | 結果 |
| --- | --- |
| `0` | 保存済み。登録指定がある場合は登録済み。 |
| `2` | 保存済みで登録確認に失敗。`registration.reason` と `publication` を記録し、条件復旧後に再試行できる。 |
| `1` | 入力・保存・再試行対象の確認に失敗。エラーから原因を確認する。 |

`unconfirmed` では、Bridge が保存を確定してからタイムアウトや応答の取得失敗が起きた可能性がある。同じ条件の `retry`、または所有者の既存の一覧・取得結果で照合し、その根拠を仕事記録に残すまでは公開有無を未確認とする。未確認のまま再試行を中止した場合は、中止と公開有無の未確認を記録する。撤回には所有者側での確認と既存の撤回手順が必要になる。

終了値 `2` で再試行する場合は、登録が終結するか再試行を取りやめる判断を仕事記録に残すまで、生成元 Worktree の整理を保留する。再試行では生成元 Worktree、仕事・試行 ID、種別、形式、案件 ID、所有者指定の Bridge の実行ファイルと設定ファイルの絶対パスを揃える。保存領域を特定する際は絶対パスを字句的に正規化し、大文字・小文字を含めて指定時の綴りに固定する。登録時は同じ綴りを指定する。設定が未作成だった場合や同じ場所で設定・実行ファイルを更新した場合も、この指定で再試行できる。`local.sha256` が分かる場合は、`$savedSha256` に渡して版を指定する。

```powershell
node $handoff retry --ledger $ledger --work sample-work --attempt report-1 `
  --kind handoff --format md --project $projectId --bridge-exe $bridgeExe --bridge-config $bridgeConfig `
  --sha256 $savedSha256
```

確定直後の中断などで `local.sha256` を受け取れなかった場合は `--sha256` を省略できる。指定した仕事・試行・種別・形式・登録先の保存領域だけを調べ、SHA-256 を名前に持つ版候補がちょうど1件で、本文の検証に通った場合に再試行する。不完全な版も候補の件数に含める。複数の場合は本文を開く前に停止し、`candidate_sha256` に候補の指紋を返す。対象の版を選んで `--sha256` を指定する。保存ファイルの SHA-256 を照合してから同じ本文を渡す。Bridge が先に受理済みの場合は、Bridge が返した同じ成果物 ID を記録する。

`artifact_version_incomplete` は確定先に本文が見つからない状態を表す。元の本文を使える場合、同じ条件で `save` すると空の版ディレクトリを回復できる。本文以外のファイルやリンクがある場合は保持する。

### 過去の資料を検討する

既存の案件資料は先に M2 の参照を確認する。過去資料の候補調査を本人が希望した場合は、本人指定のディレクトリを使う。以下の例では本人が公開を検討する資料を `C:\CTO-Review\Outputs` に確保している。この場所はリポジトリ・Worktree、Bridge の設定・登録先などの保護された領域と重ならない。続けて、本人が指定した単一ファイルの承認案をローカルで作れる。

```powershell
$knownOutputs = 'C:\CTO-Review\Outputs'
node $handoff candidates --root $knownOutputs
node $handoff draft-grant --root $knownOutputs --file 'reports/summary.md' `
  --id prior-summary --work sample-work --attempt report-1 --kind handoff
```

候補のルートはリンクのない検証済みローカルディレクトリに限る。ドライブのルート、ホームの実体、その祖先は指定できない。候補抽出は子ディレクトリ最大4階層、1,024 項目、100 候補で打ち切り、`truncated` で知らせる。表示は相対パスとサイズ。明示選択の承認案は SHA-256 で版を固定し、`id`、`file`、`sha256`、`work_id`、`attempt_id`、`kind` を含む。絶対パスを含むため端末内で扱う。本人は本文と案件を確認し、公開を選んだ場合に Bridge の所有者設定 `projects[i].artifacts` に反映できる。

### 参照先を報告する

既存 M2 の参照先、新規に保存したファイル、登録済みの案件と成果物 ID、登録失敗と再試行条件を、該当する仕事記録に残す。利用効果には本人が本文を転記した回数を記録する。この入口では受付結果から参照を引き継ぐため、正常時の本文の手動転記は0回。CTO が取得できたかは実際に確認した結果を記録する。

## 管理範囲

| 管理先 | 置くもの |
| --- | --- |
| このリポジトリ | 共通の作業・開発原則、Windows 用の個人ルール原本、再利用する Skills、5役の定義、架空のコードを使った検証ケース |
| 各プロジェクト | テスト・ビルドコマンド、設計上の制約、プロジェクト固有の Skills、ブランチ・PR の運用 |
| 各端末 | 認証情報、信頼済みパス、MCP の接続・承認状態、個人の設定、開発環境の詳細な棚卸し |

## 個人ルールの原本と適用先

[policy/windows/AGENTS.md](policy/windows/AGENTS.md) が、このリポジトリで管理する Windows 用の個人ルールの原本。Windows では Codex のホームに置いた個人用 `AGENTS.md` が作業時に使われる。ルールを改訂したときは、原本と配置済みのファイルの内容を照合する。

Codex Cloud で必要な案件固有の手順や制約は、各プロジェクトの `AGENTS.md` で管理する。共通ルールを Cloud の作業にも適用する場合は、案件の `AGENTS.md` や作業の指示に必要な内容を反映する。

## 開発とレビュー

正規検査は [Node.js 26 LTS](https://nodejs.org/en/about/previous-releases) を使い、[検査コマンド](AGENTS.md#codex-harness-自体の検査)で TAP を明示する。出力形式の既定に依存せず合格・失敗・スキップを分けて記録する。CI の更新で利用者の実行環境は変更しない。

- 小さな修正も[実装とテストの構造確認](AGENTS.md#実装とテストの構造確認)を通す。バグ修正では失敗を示すテストと正常対照を用意し、挙動を決めている箇所で直す。共有契約を変えるときは、その値を使う表示・実行や手動・自動の経路を確認する。
- 挙動を保つリファクタリングは、変更前後に同じテストを走らせて確かめる。
- 独立レビューは読み取り専用のセッションで行う。差分と呼び出し元を調べ、失敗する条件と根拠を親へ返す。
- 承認範囲と別途承認が必要な操作は [共通規約](AGENTS.md) と案件の制限を確認する。

## Skills の採用方針

Windows から取り込んだ自作21件と、追加した `design-review`、`issue-driven-development` の原本を管理する。

| 依頼 | 共通リポジトリで管理する Skill |
| --- | --- |
| Issue に要求をまとめたい。指定の Issue から着手・再開し、成果や保留を判断したい | [issue-driven-development](skills/issue-driven-development/SKILL.md) |
| 現状コードを点検したい。リポジトリ全体、または指定したパッケージ・機能に問題があるか知りたい | [repo-risk-audit](skills/repo-risk-audit/SKILL.md) |
| 壁打ち・実装前・修正方針の検討で、具体案の弱点や撤回条件、代替案を確かめたい | [design-review](skills/design-review/SKILL.md) |
| 未テストの振る舞いを固定したい。失敗条件や境界値のテストを追加したい | [test-coverage-improvement](skills/test-coverage-improvement/SKILL.md) |
| 公開 API・設定・保存形式の変更がどこに影響するか調べたい、または利用する側まで含めて変更したい | [shared-contract-change](skills/shared-contract-change/SKILL.md) |

これまで `codebase-risk-scan` を指定していた限定監査も、対象を指定して `repo-risk-audit` を使う。具体的な症状の原因調査には `bug-investigation`、現在の差分の読み取り専用レビューには `strict-diff-review` を使う。直前の差分で手動・自動の片側に修正漏れがあれば `post-implementation-impact-recovery`、実装中や指摘への対応中も含め動作を保つ構造整理には `post-implementation-refactor` を使う。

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
