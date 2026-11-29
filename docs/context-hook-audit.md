# `context` hook audit

Five extensions register a `context` handler on this machine. This note records what each one
does and why they do not need to be merged. Written 2026-11-28 against pi 1.7.0.

## How pi runs them

`dist/core/extensions/runner.js:1013` — `emitContext(messages)`:

```js
let currentMessages = structuredClone(messages);
for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "context")) {
    for (const handler of handlers) {
        const visibleMessages = currentMessages.filter((message) => message.role !== "system");
        const event = { type: "context", messages: visibleMessages };
        const handlerResult = await handler(event, ctx);
        const returned = handlerResult?.messages ??
            (sameMessages(visibleMessages, visibleSnapshot) ? undefined : visibleMessages);
        if (!returned) continue;
        currentMessages = restoreSystemMessages(currentMessages, visibleSnapshot, returned);
    }
}
```

Two things follow, and both matter:

- **The chain replaces, it does not concatenate.** Each handler receives the previous handler's
  output and its return value becomes the next one's input. (An earlier note in the audit claimed
  pi concatenates every handler's return into the prompt and therefore injects content twice —
  that was wrong.)
- **`context` handlers never see system messages.** pi strips `role === "system"` before calling
  them and re-attaches the head afterwards via `restoreSystemMessages` (`runner.js:95-107`).
  `context_with_system` runs after all of them and does see the full transcript.

A handler that throws is reported and skipped; it does not abort the chain.

## The five registrations

| # | Location | Effect | Returns |
|---|----------|--------|---------|
| 1 | `~/.pi/agent/extensions/plan-mode/index.ts:200` | Drops stale `customType === "plan-mode-context"` messages and `[PLAN MODE ACTIVE]` user text when plan mode is off | New filtered array (only when disabled) |
| 2 | `~/.pi/agent/npm/node_modules/billion-context-pi/dist/index.js:24061` | Replaces the whole list with its compressed view (`stateFor(ctx, event.messages)`); per-session lock, `standDownIfProxied(ctx)` escape hatch | New array |
| 3 | `src/sol-pi/extensions/observation-pack/index.ts:144` | Rewrites pure-text tool results into stored observations after `FULL_SENDS` sends, in place | Mutates `event.messages` |
| 4 | `src/sol-pi/extensions/online-context-compact/extension.ts:255` | Bookkeeping only: records `observedMessages`, sets `requestPending` | Nothing |
| 5 | `~/.pi/agent/npm/node_modules/pi-lens/dist/index.js:166312` | Intended to inject lens diagnostics | **Always `undefined`** — see below |

Load order follows pi's extension path list (`dist/core/extensions/loader.js:576-597` loads paths
sequentially); `settings.packages` order is preserved (`dist/core/settings-manager.js:857`). On this
machine that puts SoL-Pi (3, 4) before pi-lens (5) and billion-context-pi (2).

## Findings

1. **pi-lens's `context` registration is dead code.** The guard is

   ```js
   const carriesSystemHead = (messages) => messages[0]?.role === "system";   // pi-lens/dist/index.js:166155
   ...
   if (!carriesSystemHead(messages)) return void 0;                          // :166314
   ```

   pi guarantees `messages[0].role !== "system"` for `context`, so the guard can never pass. The
   real injection lives in the same extension's `context_with_system` registration
   (`pi-lens/dist/index.js:166318`). Impact is bounded: one filter, one snapshot and one no-op call
   per provider request. It is worth reporting upstream, not patching a vendored `dist`.

2. **`online-context-compact` cannot conflict** — it only observes, never returns messages.

3. **`observation-pack` mutates in place**, so later handlers see stubbed tool output. Its ledger
   computes a request index from the list it receives, so an upstream rewrite (billion-context-pi's
   compressed view) shifts that accounting. Budgets are independent, so this is drift, not a bug.

4. **`billion-context-pi` is the only handler that replaces the conversation wholesale.** It is
   also the only one with a stand-down path, which is the right shape for an owner of the view.

5. **No duplicate injection exists.** The five cover disjoint concerns: plan-mode hygiene, the
   compressed view, observation stubbing, request accounting, diagnostics. Nothing to merge —
   the earlier plan to "converge the `context` handlers" was based on the wrong concatenation
   model and should be dropped.
