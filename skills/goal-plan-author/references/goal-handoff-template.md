# Goal Handoff Prompt Template

Goal objective は短くする。
詳細仕様は Markdown plan file を source of truth にする。

## Basic

```text
/goal Implement <plan-path> end to end.

Treat that file as the source of truth. Before completion, verify each original objective, as amended by approved changes, against actual results and evidence. Re-read it after resume or context compaction. Preserve all global contracts, non-goals, safety gates, and verification requirements. Follow the user's scope and applicable approval rules for commits, pushes, pull requests and conditional merges. Planning alone does not authorize implementation.
```

## With explicit phases

```text
/goal Implement <plan-path> end to end.

Use <plan-path> as the source of truth. Follow the planned phases and verify the affected contracts. If the change duplicates a decision or makes a behavior difficult to test, resolve that specific issue and rerun the relevant checks. Before completion, verify each original objective, as amended by approved changes, against actual results and evidence.

If the plan and latest source structure conflict, preserve the safety contracts and adapt to the existing owner boundaries. Re-read the plan after resume or context compaction. Follow the user's scope and applicable approval rules for commits, pushes, pull requests and conditional merges. Planning alone does not authorize implementation.
```

## Plan authoring completion report

計画書作成後の報告には以下を含める。

- plan file path
- 作成 / 更新した章
- 共通契約として整理した内容
- feature / project 固有として残した内容
- 未確定点
- Goal handoff prompt
