# 工具卡回放示例

`review-2-6.jsonl` 是一份合成的 Pi v3 会话。它包含三次 `codemode` 调用及其历史结果，打开时即可检查，无需请求模型或重新执行工具。

在仓库根目录运行以下命令，打开会话副本。

```sh
demo_dir=$(mktemp -d)
cp tests/fixtures/session-replay/review-2-6.jsonl "$demo_dir/session.jsonl"
pi --no-extensions -e ./extensions/index.ts --tui-mode fullscreen --session "$demo_dir/session.jsonl"
```

- 在 `/ccstyle on` 模式下展开三张工具卡。第一张的 **Output** 保留订单 ID `9223372036854775807`。第二张将 `Task #1` 配给 Alpha，`Task #2` 配给 Beta，即使 Beta 的回执先到。第三张的 **Error** 显示 `ENOENT: missing-demo.txt`。
- 在 `/ccstyle compact` 模式下开启 `enableTableCopy` 并展开含表格的回合。点击 `[Copy TSV]`，预期三行内容分别为 `Task` 与 `State`、`Alpha` 与 `Ready`、`Beta` 与 `Ready`，列之间为制表符。

运行下面的测试可重放三张工具卡、发送表格鼠标事件，并让状态栏在一个不存在的工作目录中实际启动 Git 采集。鼠标输入、工具进度和轮询计时属于运行时事件，由测试驱动。

```sh
node --test tests/session-replay-review.test.ts tests/table-copy.test.ts tests/statusline-git-config.test.ts
```
