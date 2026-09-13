# 输入、群上下文与 Codex 配置

飞书事件会保留事件自带的发送者显示名，不查询业务通讯录。正文只删除 `open_id` 与已配置机器人一致的 mention key；不会按显示名猜身份，也不会误删同名前缀或同名用户文字。新建群会话始终把真实 `chat_id` 写入提示词，即使群名称和介绍未配置。

`feishu.maxEventAgeMs` 默认 600000 毫秒，非正数禁用门控。严格超过阈值的 live 消息不创建 Agent 任务或被动群上下文，但业务 hook 仍独立登记。私聊 `history_catchup` 保留例外，过期群历史没有例外；第一次 canonical 收据已经记录后，后续重复消息不会改写其执行决定。平台时间缺失或无效时，门控和上下文仍使用本地接收时间，但该不稳定回退不进入事件语义身份；有效平台发生时间仍参与身份判断。

群任务执行时由 Store 一次查询最近两小时、且不晚于触发消息的最后十条未消费消息，排除撤回、触发消息自身及已消费行。相同时间按持久 sequence 稳定排序，只精确消费实际注入的 sequence。带非空 `executionScope` 的系统任务不读取人工群上下文。

`codex.reasoningEffort` 支持 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`，并同时接到线程 start/resume 和 turn/start。`codex.rpcTimeoutMs` 只调整 RPC 时限，不扩大持久通知回调和关闭等待。`codex.networkAccess` 只有显式配置时才写入 Codex app-server 参数；省略时不覆盖当前 Codex 默认权限。

当前仍未实现旧服务的整体 turn 截止时间、Codex 子进程空闲重建和内存守卫。这些生命周期能力需要结合持久恢复状态单独设计，不能用延长 RPC 时限代替。
