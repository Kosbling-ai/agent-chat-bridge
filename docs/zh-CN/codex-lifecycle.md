# Codex child 生命周期契约

`createCodexLifecycle` 独占唯一物理 Codex adapter。D1 刻意不把它提前接入 runtime；D2 必须先让全部 native 路径遵守 reservation/admission 契约，再替换当前直接构造的 adapter。

未来由 lifecycle 管理的实例默认 RPC 120 秒、关闭宽限 5 秒、空闲 60 秒。并发唤醒共享一次初始化。start/rebuild、idle check/close 与 shutdown 共用一个串行 transition gate 和明确 owner。可取消的 idle check 阶段仍保持 `ready`；新 reservation 会中止检查并保留旧 child。只有持久查询返回 false 且再次核对本地事实仍为空，才进入 `idle_closing`。此后到达的工作等待旧 child 确认关闭，再创建一个新 child。busy 结果 5 秒后重查、错误 15 秒后重查，均不修改 `lastActivity`；查询本身有 5 秒上限，同一错误 episode 只记一次 degraded 日志。

故障回调按 child generation 隔离，只按 1/2/4/8/16 秒退避重建连接。每个 generation 持有独立的 failure-counted 标记，因此真实故障在 ready、idle checking 或初始化阶段都恰好计数一次；连续五次失败进入 `failed`，稳定 ready 60 秒后才清零预算。旧 adapter 的 `close()` 未成功完成时禁止创建替代 child。重建不保存也不重放任何 thread/start、thread/resume、turn/start、turn/steer、turn/interrupt 或 read RPC。

D2 接线时，准备 claim、等待 conversation guard、媒体、rotation、管理核对、steer、stop、recovery 及每个 RPC 都必须在第一次 await 前同步 `reserve(label)`，并在 `finally` 释放。空轮询不能调用 `noteActivity()`；实际 native 工作完成和 provider 通知可以更新 activity。`isDurablyBusy` 必须用一次有界 Store 查询聚合 pending/running native work、active session、未决 guidance、stop 与 recovery。D1 不实现这条 Store 查询，也不修改调度。

D2 可使用的导出接口为 `initialize/ensureReady`、`reserve`、`noteActivity`、六个与 adapter 同形的 RPC 方法、`status` 和 `close`。`status` 提供 lifecycle `state`、transition 阶段、`connected`、`acceptingNew`、child `generation`、reservation 数、重试次数、最近 activity，以及存在时的底层 adapter 状态。关闭会拒绝新工作、中止 idle check 和 rebuild sleep，并立即对已经 spawn 的 adapter 调用 `close()` 取消初始化，随后汇合 transition 与已确认的物理关闭。
