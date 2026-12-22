import type { Context } from '@deepseek-ai/cordis'

/** Values the `mode` setting accepts. */
export type PruneGuardMode = 'enforce' | 'observe' | 'off'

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
  /** Emit one notice per session when protected results are kept or counted. Defaults to `true`. */
  log?: boolean
}

/** Validated settings with every default applied. */
export interface ResolvedSettings {
  readonly mode: PruneGuardMode
  readonly tools: ReadonlySet<string>
  readonly paths: readonly RegExp[]
  readonly contentPatterns: readonly RegExp[]
  readonly log: boolean
}

/** Counters and the disposer of one wrapped pruner. */
export interface PruneGuardHandle {
  /** Times the pruner's method was called through this wrapper. */
  readonly calls: number
  /** Protected results kept out of pruning (enforce mode). */
  readonly kept: number
  /** Protected results the pruner would have pruned (observe mode). */
  readonly wouldKeep: number
  /** Passes where the scan threw and the pruner ran unchanged. */
  readonly scanErrors: number
  /** Remove the wrapper, leaving the pruner's own method in place. */
  dispose(): void
}

/** The minimal tool-result pruner surface this plugin reads and wraps. */
export interface ToolResultPrunerLike {
  pruneSession(session: unknown): unknown
  pruneContent?(content: readonly unknown[]): unknown
  measureContent?(content: readonly unknown[]): number
}

export declare const MODES: readonly PruneGuardMode[]
export declare const DEFAULTS: Readonly<{
  mode: PruneGuardMode
  tools: readonly string[]
  paths: readonly string[]
  contentPatterns: readonly string[]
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
export declare function wrapPruner(
  pruner: ToolResultPrunerLike,
  config: ToolResultPruneGuardConfig | ResolvedSettings,
  logger?: { info?(message: string): void; warn?(message: string): void },
): PruneGuardHandle
export declare const inject: readonly string[]
export declare function apply(ctx: Context, config?: ToolResultPruneGuardConfig): PruneGuardHandle | undefined
