import type { Context } from '@deepseek-ai/cordis'

/** Values the `mode` setting accepts. */
export type PruneGuardMode = 'enforce' | 'observe' | 'off'

/** Values the `unread` setting accepts. */
export type UnreadMode = 'pressure' | 'always' | 'off'

/** Raw configuration accepted by the plugin's mount row. */
export interface ToolResultPruneGuardConfig {
  /** `enforce` hides protected results from pruning; `observe` only counts and logs; `off` mounts nothing. Defaults to `enforce`. */
  mode?: PruneGuardMode
  /** Tool names whose results are never pruned. Defaults to `['skill']`. */
  tools?: string[]
  /** Regular expression sources matched against string values in the call's `arguments`. Defaults to a pattern for `SKILL.md` paths. */
  paths?: string[]
  /** Regular expression sources matched against a result's text blocks. Defaults to none. */
  contentPatterns?: string[]
  /**
   * Keep tool results no assistant reply has read yet. `pressure` (default) keeps them
   * except while a `context-overflow` compaction trigger is running; `always` keeps them
   * on every pass; `off` disables this rule.
   */
  unread?: UnreadMode
  /** Emit one notice per session when protected or unread results are kept or counted. Defaults to `true`. */
  log?: boolean
}

/** Validated settings with every default applied. */
export interface ResolvedSettings {
  readonly mode: PruneGuardMode
  readonly tools: ReadonlySet<string>
  readonly paths: readonly RegExp[]
  readonly contentPatterns: readonly RegExp[]
  readonly unread: UnreadMode
  readonly log: boolean
}

/** Counters and the disposer of one wrapped pruner. */
export interface PruneGuardHandle {
  /** Times the pruner's method was called through this wrapper. */
  readonly calls: number
  /** Results kept out of pruning (enforce mode). */
  readonly kept: number
  /** Results the pruner would have pruned (observe mode). */
  readonly wouldKeep: number
  /** Kept results that were unread rather than rule-matched. */
  readonly unreadKept: number
  /** Would-keep results that were unread rather than rule-matched. */
  readonly unreadWouldKeep: number
  /** Passes where the scan threw and the pruner ran unchanged. */
  readonly scanErrors: number
  /** Remove the wrapper, leaving the pruner's own method in place. */
  dispose(): void
}

/** The handle `apply` returns: the pruner counters plus the engine wrapper state. */
export interface PruneGuardMountHandle extends PruneGuardHandle {
  /** True while a compaction engine's `compactIfNeeded` is wrapped. */
  readonly engineWrapped: boolean
}

/** The minimal tool-result pruner surface this plugin reads and wraps. */
export interface ToolResultPrunerLike {
  pruneSession(session: unknown): unknown
  pruneContent?(content: readonly unknown[]): unknown
  measureContent?(content: readonly unknown[]): number
}

/** The minimal compaction engine surface the trigger tracker wraps. */
export interface CompactionEngineLike {
  compactIfNeeded(agent: unknown, trigger: unknown, signal?: unknown): unknown
}

/** The per-session trigger record shared by the pruner and engine wrappers. */
export interface TriggerTracker {
  get(session: unknown): unknown
  set(session: unknown, trigger: unknown): void
  delete(session: unknown): void
}

export declare const MODES: readonly PruneGuardMode[]
export declare const UNREAD_MODES: readonly UnreadMode[]
export declare const DEFAULTS: Readonly<{
  mode: PruneGuardMode
  tools: readonly string[]
  paths: readonly string[]
  contentPatterns: readonly string[]
  unread: UnreadMode
  log: boolean
}>
export declare function instanceOf(value: unknown): any
export declare function resolveSettings(config?: ToolResultPruneGuardConfig): ResolvedSettings
export declare function argumentStrings(argumentsText: unknown): string[]
export declare function matchProtected(
  call: { name?: string; arguments?: string } | undefined,
  message: { content?: readonly unknown[] } | undefined,
  settings: ResolvedSettings,
): 'tool' | 'path' | 'content' | undefined
export declare function createTriggerTracker(): TriggerTracker
export declare function unreadResultSeqs(session: unknown): number[]
export declare function wrapPruner(
  pruner: ToolResultPrunerLike,
  config: ToolResultPruneGuardConfig | ResolvedSettings,
  logger?: { info?(message: string): void; warn?(message: string): void },
  tracker?: TriggerTracker,
): PruneGuardHandle
export declare function wrapCompaction(
  compaction: CompactionEngineLike,
  tracker: TriggerTracker,
): { dispose(): void }
export declare const inject: readonly string[]
export declare function apply(ctx: Context, config?: ToolResultPruneGuardConfig): PruneGuardMountHandle | undefined
