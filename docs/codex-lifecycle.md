# Codex child lifecycle contract

`createCodexLifecycle` owns the only physical Codex adapter. It is intentionally not wired into the runtime in D1: D2 must place every native path behind the reservation/admission contract before replacing the directly constructed adapter.

The wrapper defaults future lifecycle-managed instances to a 120-second RPC timeout, five-second close grace, and 60-second idle retirement. Concurrent wakeups share one initialization flight. An idle child closes only after local reservations, adapter pending requests/notifications, and the injected durable-activity query all report idle. Query failure is busy/degraded. A request arriving during `idle_closing` waits for confirmed close and then creates one new child.

Faults fence callbacks by child generation and rebuild only the connection with delays of 1/2/4/8/16 seconds. Five consecutive initialization failures enter `failed`; 60 stable seconds reset the budget. A replacement is forbidden unless the old adapter's `close()` resolves. Rebuild never remembers or replays `thread/start`, `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`, or reads.

Runtime integration must call `reserve(label)` synchronously before its first await and release in `finally` for claim preparation, conversation guards, media, rotation, management reconciliation, steering, stop, recovery, and each RPC. Empty polling must not call `noteActivity()`. Actual native work completion and provider notifications do. `isDurablyBusy` must aggregate pending/running native work, active sessions, unresolved guidance, stop, and recovery facts in one bounded Store query. D1 does not supply that Store query or change scheduling.

Exports used by D2 are `initialize/ensureReady`, `reserve`, `noteActivity`, six adapter-compatible RPC methods, `status`, and `close`. `status` includes lifecycle `state`, `connected`, `acceptingNew`, child `generation`, reservation count, retry attempt, last activity, and the underlying adapter status when present. Shutdown cancels idle/rebuild timers, rejects new wakeups, waits for any current lifecycle transition, and then requires confirmed child close.
