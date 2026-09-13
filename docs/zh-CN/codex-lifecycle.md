# Codex child 生命周期契约

`createCodexLifecycle` 独占唯一物理 Codex adapter。D1 刻意不把它提前接入 runtime；D2 必须先让全部 native 路径遵守 reservation/admission 契约，再替换当前直接构造的 adapter。

未来由 lifecycle 管理的实例默认 RPC 120 秒、关闭宽限 5 秒、空闲 60 秒。并发唤醒共享一次初始化。只有本地 reservation、adapter 待决请求/通知以及注入的持久 activity 查询都为空时才关闭 child；查询失败按 busy/degraded 处理。`idle_closing` 期间到达的新请求等待旧 child 确认关闭，然后只创建一个新 child。

故障回调按 child generation 隔离，只按 1/2/4/8/16 秒退避重建连接。连续五次初始化失败进入 `failed`；稳定 ready 60 秒后才清零预算。旧 adapter 的 `close()` 未成功完成时禁止创建替代 child。重建不保存也不重放任何 thread/start、thread/resume、turn/start、turn/steer、turn/interrupt 或 read RPC。

D2 接线时，准备 claim、等待 conversation guard、媒体、rotation、管理核对、steer、stop、recovery 及每个 RPC 都必须在第一次 await 前同步 `reserve(label)`，并在 `finally` 释放。空轮询不能调用 `noteActivity()`；实际 native 工作完成和 provider 通知可以更新 activity。`isDurablyBusy` 必须用一次有界 Store 查询聚合 pending/running native work、active session、未决 guidance、stop 与 recovery。D1 不实现这条 Store 查询，也不修改调度。

D2 可使用的导出接口为 `initialize/ensureReady`、`reserve`、`noteActivity`、六个与 adapter 同形的 RPC 方法、`status` 和 `close`。`status` 提供 lifecycle `state`、`connected`、`acceptingNew`、child `generation`、reservation 数、重试次数、最近 activity，以及存在时的底层 adapter 状态。关闭会取消 idle/rebuild timer、拒绝新唤醒、等待当前生命周期切换结束，并要求 child 确认关闭。
