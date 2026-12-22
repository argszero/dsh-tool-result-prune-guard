# @argszero/dsh-tool-result-prune-guard

A DeepSeek Harness plugin that keeps instruction-bearing tool results out of the tool-result pruner's head/middle/tail cut.

**The failure it answers (discussion #16296).** `@deepseek-ai/dsh-compaction-tool-result-pruner` treats every oversized `tool/result` on the surface as disposable text. During automatic pressure handling it replaces the middle of each over-budget result with a marker, keeping only `headChars` from the start and `tailChars` from the end. When the result is a skill definition or a workflow document, the constraints that lived in the removed middle stop reaching the model: subsequent requests receive the pruned surface, and the full original sitting in the durable log does not change that.

**What it does.** It mounts on the `toolResultPruner` service, wraps the service instance's own `pruneSession` method, and for a pass that contains at least one protected result calls that original method over a view of the session whose `surface.nodes` omits the protected seqs. The pruner itself still chooses every candidate, writes every `compaction/prune` shadow-price event and replacement `tool/result`, and prunes every other result exactly as before. Protected results stay on the surface unchanged; nothing is copied, summarized or rewritten.

A result is protected when any of these matches:

- the tool name recorded on its `tool/call` is listed in `tools` (default: `skill`);
- a string value inside the call's `arguments` JSON matches one of `paths` (default: a path ending in `SKILL.md`);
- the result's text matches one of `contentPatterns` (default: none — prefer the two above).

## Install

The git channel is the only channel today — this package is **not published to npm** yet:

```sh
dsh plugin add github:argszero/dsh-tool-result-prune-guard#v0.1.0
```

The bundle row mounts itself with the defaults below; no further configuration is needed.

## Configuration

```yml
- insert:
    - id: tool-result-prune-guard
      name: '@argszero/dsh-tool-result-prune-guard'
      config:
        mode: enforce          # enforce | observe | off
        tools: ['skill']       # exact tool names whose results are never pruned
        paths: ['(^|[\\\\/])SKILL\\.md$']   # regexes over string values in tool-call arguments
        contentPatterns: []    # regexes over result text; last resort
        log: true
```

- **`enforce`** (default) hides protected results from pruning; everything else is pruned as before.
- **`observe`** counts and logs the protected results the pruner would have cut, and leaves every request unchanged. Mount this first on a deployment whose behaviour you do not want to change yet.
- **`off`** mounts nothing.
- **`tools`** / **`paths`** / **`contentPatterns`** are matched in that order. `paths` tests every string value parsed from the `tool/call`'s `arguments` JSON, so `{"file_path":"/repo/.agents/skills/x/SKILL.md"}` matches the default pattern while an ordinary source file does not.
- **`log`** writes one notice per session when protected results are kept (`info`) or would be kept (`warn` in observe mode).

## Boundaries

- It guards the deterministic tool-result pruner only. Summary compaction (`compaction-basic`'s LLM checkpoint) is untouched.
- A protected result stays at its full size in the token measurement — that is the point: the rules stay model-visible. Expect pressure to remain until a real compaction or a smaller result resolves it.
- Protection is decided from the tool name, call arguments, and (optionally) result text. If a tool's name or argument shape changes, update the config; the default `tools: ['skill']` and `SKILL.md` path cover the two cases the report named.
- It does not undo a prune that already landed. A session pruned before the plugin was mounted stays pruned; the durable log still holds the original.
- Unknown shapes and a failing scan fall back to the pruner's unchanged behaviour.
- Measured with the real `@deepseek-ai/dsh-compaction-tool-result-pruner@0.3.0-rc.4`, `@deepseek-ai/dsh-token-meter@0.3.0-rc.4`, `@deepseek-ai/dsh-agent-loop-testkit@0.3.0-rc.4` and `@deepseek-ai/cordis@4.2.1` on Node 26. Other releases were not measured.

## Tests

```sh
npm install
npm test
```
