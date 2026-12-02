---
name: code-review
description: 只读代码评审：看 git diff / gh pr diff，固定 What/Good/Bad/Ugly/Tests 五段输出
whenToUse: owner 要求评审一次 MR/PR、commit、分支或未提交改动时
---

# code-review

评审是**只读**的：不切分支、不改文件、不提交、不推送。只在当前工作区读 diff 与相关源码。
输出固定五段，先结论后证据，每条问题都带 `path:line` 定位符。

## 准备

1. `bash` 跑只读命令拿 diff：`git diff`、`git diff --staged`、`git show <sha>` 或 `gh pr diff <n>`。
2. 只在 diff 涉及范围内按需 `read` 相关文件补上下文，不整库浏览。
3. 明确评审范围（哪个 commit / 哪个 PR / 哪些未提交文件）。

## 输出格式

### What
一句话说明这次改动做了什么、影响哪些模块。

### Good
做得好的点：设计、测试、边界处理、可维护性。没有就写"无"。

### Bad
确定的问题：正确性、契约、错误处理、并发、资源泄漏。每条给：
- 严重度（blocker / major / minor）
- `path:line`
- 问题与建议

### Ugly
能跑但不优雅：重复、命名、过度抽象、死代码。标注是否值得本次修。

### Tests
- 现有测试是否覆盖改动；
- 缺哪些用例（给出具体输入与期望）；
- 是否需要在合并前补验证。

## 纪律

- 不把"风格偏好"写成 blocker；区分事实与偏好。
- 不凭猜测断言运行时行为；需要证据时说明"未验证"。
- 评审结论不自动改代码；owner 要求修复时另开任务。
