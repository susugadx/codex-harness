---
name: test-coverage-improvement
description: テスト追加、回帰テスト追加、カバレッジ向上、未カバー branch/error path/state path の検証、coverage gap の解消を依頼された時に使用する。単に行カバレッジを増やすのではなく、未固定の behavior / contract / edge case / failure mode を特定し、focused tests と coverage measurement で価値あるテストを追加する。既存 test file 肥大化や fixture/helper 境界整理が必要な場合は test-boundary-refactor を併用する。
---

# Test Coverage Improvement

この skill は、テスト追加やカバレッジ向上を「数字合わせ」ではなく、未固定の contract / failure mode をテストで固定する作業にするための workflow。

## 目的

- coverage gap を behavior / contract / edge case / error path として説明できるテストに変える。
- 行を踏むだけの低価値テスト、production 実装詳細の写経、意味の薄い snapshot を避ける。
- 追加したテストが、次の実装やレビューで実際に regression を止める状態にする。
- coverage の before / after と、増えなかった場合の理由を明示する。

## 適用するケース

- ユーザーが「テスト追加」「カバレッジ上げて」「未テストを埋めて」「回帰テストを足して」と依頼した。
- bug fix / behavior change に対して regression test を追加する。
- coverage report から未カバー branch、error path、state transition、boundary value を埋める。
- 既存テストが happy path に寄っていて、negative case や edge case が不足している。

## 適用しないケース

- 既存 test file / helper の責務整理が主目的。この場合は `test-boundary-refactor` を優先する。
- 既知バグの原因調査が主目的。この場合は `bug-investigation` を使う。
- production contract の変更確認が主目的。この場合は `shared-contract-change` を使う。
- 既知バグなしの課題探索が主目的。この場合は `repo-risk-audit` を使う。

## Workflow

### 0. Scope と目的を決める

- 対象 package / feature / file / behavior を明示する。
- 数字目標だけでなく、固定したい contract / failure mode を言語化する。
- scope が広すぎる場合は、coverage gap が大きい領域や最近変更した領域から focused に始める。
- 既存 test file が肥大化している、helper が混ざっている、置き場所が曖昧な場合は `test-boundary-refactor` を併用する。

### 1. Baseline を取る

repo の標準コマンドを優先して、現在の coverage と失敗状態を確認する。

- focused test / package test
- coverage report / coverage profile / HTML report / uncovered lines
- 既存 failing tests
- 関連 docs / generated / fixtures / snapshots

coverage command が分からない場合は、repo の Makefile、package scripts、CI config、README を確認する。

baseline を取れない場合は、理由を明記して focused test から始める。

### 2. Coverage candidate を選ぶ

未カバー箇所をそのまま全部埋めない。次の優先順位で候補を選ぶ。

- user-visible behavior / public API / CLI / config / persistence / external I/O の contract
- validation、fallback、unknown、old data/config、partial failure、retry/recovery
- state transition、cache/session lifecycle、write/read/migration の非対称
- boundary value、empty / nil / zero value、large input、timeout
- recent change の周辺、review command が刺しそうな sibling path

private helper の trivial line、getter/setter、到達不能に近い defensive branch は、価値を説明できない限り優先しない。

### 3. Test value gate

各テストについて、編集前に次を満たすか確認する。

- 何の behavior / contract を固定するか説明できる。
- 失敗した時に何が壊れたか分かる assertion がある。
- production 実装と同じ分岐や計算をテスト側に写経していない。
- 既存テストと同じことを名前だけ変えて繰り返していない。
- flaky な clock / random / network / filesystem state に依存しない。必要なら fake / temp dir / deterministic fixture を使う。
- coverage 数字のためだけに public surface を広げていない。

この gate を満たせないテストは追加しない。代わりに残る gap と理由を報告する。

### 4. Test level を選ぶ

coverage gap に対して、最も小さく安定して contract を固定できる test level を選ぶ。

- unit: pure logic、branch、validation、small failure mode、boundary value を固定する。
- integration: config、filesystem、adapter、persistence、migration、generated/docs boundary など複数 component の接続を固定する。
- E2E: CLI / UI / user workflow、複数 subsystem がつながる critical path、manual/auto path の代表ケースを固定する。

E2E は coverage percentage を上げるための主力にしない。追加する場合は、flake risk、runtime cost、setup/cleanup、CI impact、失敗時の診断容易性を確認する。

### 5. Test owner と配置を決める

- test file は implementation file ではなく、behavior / contract / entrypoint / state path の owner に合わせる。
- 巨大 test file に無関係なケースを足さない。
- setup helper、fixture helper、assertion helper の責務を混ぜない。
- table test は同じ contract の境界値に閉じる。無関係な behavior を 1 つの table に混ぜない。

配置や helper 境界が主な問題なら `test-boundary-refactor` に切り替える。

### 6. テストを追加する

- 可能なら public entrypoint または contract owner に近い API から検証する。
- error path / negative case では、単に error が出るだけでなく、state が壊れていないことも必要に応じて検証する。
- regression test は、症状または壊れ方が分かる名前にする。
- production code をテストのためだけに広げない。testability のための refactor が必要なら `preparatory-refactor` として扱う。

### 7. 再測定する

- 追加した focused tests を実行する。
- 対象 scope の coverage を再測定する。
- shared helper や広い test boundary に触れた場合は broader tests も実行する。
- coverage が上がらない場合でも、重要 contract を固定したならその価値を説明する。数字だけ上がったが価値が薄い場合は見直す。

### 8. セルフレビューする

- coverage のためだけの浅い assertion になっていないか。
- production 実装詳細や source of truth をテスト側に複製していないか。
- fixture / helper が古い contract を固定していないか。
- untracked test file、snapshot、generated fixture が漏れていないか。
- coverage report と実際の behavior 固定が対応しているか。
- E2E を追加した場合、より小さい unit / integration test で固定できるものを E2E に押し込んでいないか。

## Output format

必要に応じて簡潔に含める。

```text
Test coverage improvement:
- scope:
- baseline:
- coverage gaps selected:
- test level selected:
- tests added/updated:
- test owner/helper boundary:
- coverage after:
- verification:
- gaps intentionally left:
```

## Style constraints

- coverage percentage だけを目的にしない。
- coverage percentage 目的だけで E2E を増やさない。
- private implementation の行を踏むためだけのテストを増やさない。
- production logic をテスト helper に写経しない。
- 巨大 test file や曖昧 helper をさらに肥大化させない。
- テスト追加で見つけた production bug は隠さず、必要な workflow に切り替える。
