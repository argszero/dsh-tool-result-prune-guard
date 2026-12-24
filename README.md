# @argszero/dsh-tool-result-prune-guard

A DeepSeek Harness plugin that keeps instruction-bearing and not-yet-read tool results out of the tool-result pruner's head/middle/tail cut.

**The first failure it answers (discussion #16296).** `@deepseek-ai/dsh-compaction-tool-result-pruner` treats every oversized `tool/result` on the surface as disposable text. During automatic pressure handling it replaces the middle of each over-budget result with a marker, keeping only `headChars` from the start and `tailChars` from the end. When the result is a skill definition or a workflow document, the constraints that lived in the removed middle stop reaching the model: subsequent requests receive the pruned surface, and the full original sitting in the durable log does not change that.

**The second failure it answers (discussion #16497).** `compaction-basic`'s `compactPressure()` calls `toolResultPruner.pruneSession(session)` first and only then selects the range to summarize with `keepUnread = true`. So the newest `tool/result` nodes — the ones no assistant reply has read yet, which the engine deliberately leaves behind the checkpoint as the unread step — are cut to head + marker + tail on the surface before the model ever reads them once. The same pruning call under `context-overflow` recovery is intentional (`selectCompactableRange(..., 0, false)`: the window is full and trimming unread results is part of what makes the retry fit), so that trigger may keep pruning them.

**What it does.** It mounts on the `toolResultPruner` service, wraps the service instance's own `pruneSession` method, and for a pass that contains at least one kept result calls that original method over a view of the session whose `surface.nodes` omits the kept seqs. The pruner itself still chooses every candidate, writes every `compaction/prune` shadow-price event and replacement `tool/result`, and prunes every other result exactly as before. Kept results stay on the surface unchanged; nothing is copied, summarized or rewritten.

It also wraps the compaction engine's own `compactIfNeeded(agent, trigger, signal)` on its instance to record which trigger is running for a session while that call is in flight (restored when the call's promise settles or throws). That is the only place the trigger is distinguishable: both engine paths call `pruneSession(session)` with the same argument.

A result is protected when any of these matches:

- the tool name recorded on its `tool/call` is listed in `tools` (default: `skill`);
- a string value inside the call's `arguments` JSON matches one of `paths` (default: a path ending in `SKILL.md`);
- the result's text matches one of `contentPatterns` (default: none — prefer the two above);
- **unread**: no assistant reply has followed the result on the surface yet, and the cut after the last such result is tool-pairing balanced (controlled by `unread`, default `pressure`).

## Install

The git channel is the only channel today — this package is **not published to npm** yet:

```sh
dsh plugin add github:argszero/dsh-tool-result-prune-guard#v0.2.0
```

The bundle row mounts itself with the defaults below; no further configuration is needed.

## Configuration

```yml
- insert:
    - id: tool-result-prune-guard
      name: '@argszero/dsh-tool-result-prune-guard'
      config:
        mode: enforce          # enforce | observe | off
        unread: pressure       # pressure | always | off
        tools: ['skill']       # exact tool names whose results are never pruned
        paths: ['(^|[\\\\/])SKILL\\.md$']   # regexes over string values in tool-call arguments
        contentPatterns: []    # regexes over result text; last resort
        log: true
```

- **`enforce`** (default) hides protected results from pruning; everything else is pruned as before.
- **`observe`** counts and logs the results the pruner would have cut, and leaves every request unchanged. Mount this first on a deployment whose behaviour you do not want to change yet.
- **`off`** mounts nothing.
- **`unread`** guards results no assistant reply has read yet:
  - `pressure` (default) keeps them, except while a `context-overflow` compaction trigger is running — that path may prune them as the engine intends;
  - `always` keeps them on every pass, including `context-overflow`;
  - `off` disables the unread rule, leaving only the three rules above.
  When no compaction engine can be wrapped, or a pass runs outside `compactIfNeeded` (the model-switch check calls `compactPressure` directly), no trigger is recorded and the pass is treated as pressure: unread results are kept.
- **`tools`** / **`paths`** / **`contentPatterns`** are matched in that order. `paths` tests every string value parsed from the `tool/call`'s `arguments` JSON, so `{"file_path":"/repo/.agents/skills/x/SKILL.md"}` matches the default pattern while an ordinary source file does not. A result matched by one of these rules is reported under that rule, not as unread.
- **`log`** writes one notice per session when results are kept (`info`) or would be kept (`warn` in observe mode).

## Boundaries

- It guards the deterministic tool-result pruner only. Summary compaction (`compaction-basic`'s LLM checkpoint) is untouched.
- A kept result stays at its full size in the token measurement — that is the point: the rules stay model-visible. Expect pressure to remain until a real compaction or a smaller result resolves it.
- Protection is decided from the tool name, call arguments, (optionally) result text, and whether an assistant reply has followed the result. If a tool's name or argument shape changes, update the config; the default `tools: ['skill']` and `SKILL.md` path cover the two cases #16296 named.
- The unread rule mirrors `compaction-basic`'s `unreadStepIndex()` (`compaction-basic/src/region.ts:159-165` in the 0.4.0-alpha.1 tree): the newest assistant message with a derived reply is the reading point, the newest `tool/result` must not precede it, and the cut after that result must be tool-pairing balanced. A step whose tool call still lacks its result is not an unread step, and a result that fits the pruner's budget is left alone by the pruner anyway.
- The engine wrapper is optional. If `compaction` is absent or its `compactIfNeeded` cannot be wrapped, unread results are kept on every pass (the `pressure` default with no recorded trigger) — the guard never becomes a no-op because the engine seam moved.
- It does not add the core `scope: 'all' | 'read'` parameter #16497 asks for in `pruneSession`; the trigger distinction is kept at the plugin level, keyed on the engine's `compactIfNeeded`.
- It does not undo a prune that already landed. A session pruned before the plugin was mounted stays pruned; the durable log still holds the original.
- Unknown shapes and a failing scan fall back to the pruner's unchanged behaviour.
- Measured with the real `@deepseek-ai/dsh-compaction-tool-result-pruner@0.4.0-alpha.1`, `@deepseek-ai/dsh-token-meter@0.4.0-alpha.1`, `@deepseek-ai/dsh-agent-loop-testkit@0.4.0-alpha.1` and `@deepseek-ai/cordis@4.2.2-alpha.3` on Node 26. The real `compaction-basic` engine is not mounted in the tests: the trigger seam is exercised with a stand-in object that calls the real pruner the way `compaction-basic` does, and the trigger path itself was read from the published `@deepseek-ai/dsh-compaction-basic@0.4.0-alpha.1` build. Other releases were not measured.

## Tests

```sh
npm install
npm test
```
