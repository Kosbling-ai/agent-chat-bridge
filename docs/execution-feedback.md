# Execution feedback

Each Agent run owns one durable feedback record. Chat delivery stays in the
existing `bridge_outbox`; feedback does not introduce another effect queue.
The card and Typing reaction use independent predecessor tails so an uncertain
card write cannot prevent cleanup of a confirmed reaction.

For Feishu messages the bridge registers feedback before native admission,
adds `Typing`, and creates one execution card. The feedback worker replays only
persisted events for the bound native thread and turn. It publishes completed
assistant commentary and a fixed tool allowlist, coalesces updates to at most
one card snapshot per second, and keeps the newest 24 entries. Reasoning, raw
commands, arguments, output, credentials, and personal absolute paths are not
included.

The final answer updates the same card. If the complete encoded card exceeds
28 KB, or a card create/patch is conclusively rejected, the final answer is
stored first and sent as bounded Feishu post messages. An unknown create or
patch remains unknown and never causes a second result message. Post chunks
preserve every Unicode code point in order and avoid splitting ordinary
Markdown links. Every chunk is parsed independently; a fenced block or an
exceptionally long inline construct may therefore lose formatting across a
message boundary while retaining its text.

Card callbacks are scoped to the configured app, connection, real chat,
original card, requester, run generation, native thread, and exact native turn.
The bridge acknowledges a stop only after the intent is durable. A worker
rechecks the same attempt and calls `turn/interrupt` once. An expired lease or
ambiguous RPC becomes `unknown` and is not retried. Later native terminal state
may explain that the turn ended, but does not rewrite the RPC outcome.

`bridge_feedback.completion` describes user delivery separately from the Agent
job status. A failed Agent job stays failed even when its safe failure card is
delivered, and a succeeded job does not imply that its final feedback was
received.
