# 执行域、上下文与回发产物

执行域与真实投递会话分开保存。空执行域沿用旧 API 幂等哈希、会话和附件路径；带 `executionNamespace` 的系统任务由服务端按调用方生成 `system:<sha256>`，分别隔离 session、attempt、steer、recovery、owner 和产物。公开 API 仍按真实 `chat_id` 授权，不能由请求伪造群聊类型或绕过群白名单。同一调用方和幂等键省略 namespace 的旧请求在升级后仍返回 duplicate，改换 namespace 则返回冲突。

群聊被动上下文只供空执行域使用，读取窗口为执行时刻向前两小时到触发消息时刻；队列等待超过两小时形成的空交集返回空数组。写入消费记录时必须同时匹配当前 job lease、attempt generation、活跃 session、native thread 和已经确认的 native turn，并且只消费真正放入 prompt 的消息。

私聊、群白名单中的群聊以及系统任务获得各自真实的回发目录。首次、后续和 steer prompt 都包含目录与发布约定：本轮结束前必须完成并关闭文件，结束后不能继续后台写入。未进入 `feishu.outboundGroupChatIds` 的群聊不会收到目录，也不会扫描或发送产物。附件必须经过持久化 manifest、upload、send 前驱链并确认 send 成功；job 成功本身不代表附件已经送达。资源回收还要等待 `bridge_feedback.work_pending=FALSE`，以覆盖卡片投影、fallback 和 typing 清理引用。
