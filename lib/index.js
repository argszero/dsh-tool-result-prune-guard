/**
 * Keeps instruction-bearing tool results out of head/middle/tail pruning.
 *
 * Discussion #16296 reports that `@deepseek-ai/dsh-compaction-tool-result-pruner`
 * treats every oversized `tool/result` as disposable text. When pressure
 * compaction runs, a skill definition or a workflow document that arrived as a
 * tool result is cut to the pruner's head + marker + tail budget, so the rules
 * that lived in the removed middle stop reaching the model — while the durable
 * log keeps them, which replay alone cannot make the model see.
 *
 * This plugin does not reimplement the pruner and adds no new session event.
 * It wraps the pruner service's own `pruneSession` on the instance (the seam
 * `compaction-basic` reaches through `ctx.get('toolResultPruner')`) and, for a
 * pass where at least one protected result is present, calls that original
 * method over a view of the session whose `surface.nodes` omits the protected
 * seqs. The pruner decides everything else itself, the shadow-price protocol
 * stays in one place, and every non-protected result is pruned exactly as
 * before.
 *
 * A result is protected by structured metadata first: the tool name recorded on
 * its `tool/call`, a regular expression over the string values of the call's
 * `arguments`, or — only when the first two cannot know — a regular expression
 * over the result text. An unreadable session, an unknown shape or a failed
 * scan falls back to the pruner's unchanged behaviour.
 */

/** Values the `mode` setting accepts. */
export const MODES = Object.freeze(['enforce', 'observe', 'off'])

/** Defaults for every setting. */
export const DEFAULTS = Object.freeze({
  mode: 'enforce',
  tools: Object.freeze(['skill']),
  paths: Object.freeze(['(^|[\\\\/])SKILL\\.md$']),
  contentPatterns: Object.freeze([]),
  log: true,
})

/**
 * Field cordis exposes on a service view to reach the instance behind it.
 * `compaction-basic` calls `ctx.get('toolResultPruner')?.pruneSession(...)`,
 * and the pruner's own prototype method is found through that view, so the
 * wrapper has to be written to the instance rather than to the view.
 */
const ORIGINAL = Symbol.for('cordis.original')

/**
 * Brand on a wrapper this package installed, so a second mount does not wrap
 * the first wrapper and then restore a dead function on dispose.
 */
const INSTALLED = Symbol.for('dsh-tool-result-prune-guard.installed')

/**
 * Resolve a service view down to the instance the pruner's own methods run on.
 * @param value - a service, a view of one, or a plain object.
 * @returns the innermost object behind the view.
 */
export function instanceOf(value) {
  let current = value
  for (let depth = 0; depth < 8; depth += 1) {
    const inner = current?.[ORIGINAL]
    if (inner === undefined || inner === current) return current
    current = inner
  }
  return current
}

/**
 * Compile one list of regular expression sources.
 * @param key - setting name, for the error message.
 * @param value - configured value.
 * @param fallback - default list used when the setting is absent.
 * @returns compiled regular expressions.
 * @throws when the value is not an array of valid regular expression strings.
 */
function compilePatterns(key, value, fallback) {
  const list = value === undefined ? fallback : value
  if (!Array.isArray(list)) throw new TypeError(`tool-result-prune-guard: ${key} must be an array of regular expression strings`)
  return list.map((source) => {
    if (typeof source !== 'string' || source.length === 0) {
      throw new TypeError(`tool-result-prune-guard: ${key} entries must be non-empty strings`)
    }
    try {
      return new RegExp(source)
    } catch {
      throw new TypeError(`tool-result-prune-guard: ${key} has an invalid regular expression "${source}"`)
    }
  })
}

/**
 * Validate and complete a configuration object.
 * @param config - the raw `config:` block from a mount row.
 * @returns settings with every default applied.
 * @throws when a value is outside what the plugin implements, so a typo in a
 *   profile patch is reported instead of silently ignored.
 */
export function resolveSettings(config) {
  const source = config ?? {}
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('tool-result-prune-guard: config must be an object')
  }
  for (const key of Object.keys(source)) {
    if (!(key in DEFAULTS)) {
      throw new TypeError(`tool-result-prune-guard: unknown config key "${key}"`)
    }
  }
  const mode = source.mode ?? DEFAULTS.mode
  if (!MODES.includes(mode)) {
    throw new TypeError(`tool-result-prune-guard: mode must be one of ${MODES.map(m => `"${m}"`).join(', ')}`)
  }
  const tools = source.tools ?? DEFAULTS.tools
  if (!Array.isArray(tools) || tools.some(name => typeof name !== 'string' || name.length === 0)) {
    throw new TypeError('tool-result-prune-guard: tools must be an array of tool names')
  }
  const log = source.log ?? DEFAULTS.log
  if (typeof log !== 'boolean') {
    throw new TypeError('tool-result-prune-guard: log must be a boolean')
  }
  return {
    mode,
    tools: new Set(tools),
    paths: compilePatterns('paths', source.paths, DEFAULTS.paths),
    contentPatterns: compilePatterns('contentPatterns', source.contentPatterns, DEFAULTS.contentPatterns),
    log,
  }
}

/**
 * Collect every string value found inside a tool call's `arguments` JSON text.
 * Paths and names usually live one or two levels down (`{"file_path": "..."}`,
 * `{"paths": ["..."]}`), and an argument that is not JSON is testing as its
 * own raw text so a malformed call is still matchable by a broad pattern.
 * @param argumentsText - the `arguments` field recorded on the `tool/call`.
 * @returns string values to test against `paths`.
 */
export function argumentStrings(argumentsText) {
  if (typeof argumentsText !== 'string' || argumentsText.length === 0) return []
  let parsed
  try {
    parsed = JSON.parse(argumentsText)
  } catch {
    return [argumentsText]
  }
  const found = []
  const walk = (value) => {
    if (typeof value === 'string') found.push(value)
    else if (Array.isArray(value)) for (const item of value) walk(item)
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) walk(item)
  }
  walk(parsed)
  return found
}

/**
 * Decide whether one tool result is protected.
 * @param call - the `tool/call` data for this result's callId, when found.
 * @param message - the derived `tool` message carrying the result content.
 * @param settings - resolved settings.
 * @returns why the result is protected, or `undefined` when it is not.
 */
export function matchProtected(call, message, settings) {
  const name = call?.name
  if (typeof name === 'string' && settings.tools.has(name)) return 'tool'
  if (settings.paths.length > 0) {
    const values = argumentStrings(call?.arguments)
    if (values.length > 0 && settings.paths.some(pattern => values.some(value => pattern.test(value)))) return 'path'
  }
  if (settings.contentPatterns.length > 0) {
    const content = message?.content
    if (Array.isArray(content)) {
      const text = content
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
      if (settings.contentPatterns.some(pattern => pattern.test(text))) return 'content'
    }
  }
  return undefined
}

/**
 * Find the protected results that the pruner would actually reshape.
 *
 * Only results whose text exceeds the pruner's configured threshold are
 * candidates: one that fits the budget is left alone by the pruner anyway, so
 * hiding it would change nothing and would only inflate the counters.
 * @param session - the session handed to `pruneSession`.
 * @param settings - resolved settings.
 * @param target - the pruner instance, for its own `pruneContent` / `measureContent`.
 * @returns the protected seqs and one entry per protected candidate.
 */
function scanProtected(session, settings, target) {
  const protectedSeqs = new Set()
  const entries = []
  const nodes = [...session.surface.nodes]
  const calls = new Map()
  for (const event of session.snapshotEvents()) {
    if (event?.type === 'tool/call' && event.data !== undefined) calls.set(event.data.callId, event.data)
  }
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (message?.role !== 'tool') continue
    const callId = message.source?.callId ?? message.toolCallId
    const call = calls.get(callId)
    const reason = matchProtected(call, message, settings)
    if (reason === undefined) continue
    if (typeof target.pruneContent !== 'function') continue
    const pruned = target.pruneContent(message.content)
    if (pruned === null) continue
    protectedSeqs.add(seq)
    entries.push({
      seq,
      callId,
      tool: typeof call?.name === 'string' ? call.name : undefined,
      reason,
      charsBefore: typeof target.measureContent === 'function' ? target.measureContent(message.content) : 0,
    })
  }
  return { protectedSeqs, entries }
}

/**
 * Build a view of the session whose `surface.nodes` omits the protected seqs,
 * bound to the real session for every other member.
 * @param session - the real session.
 * @param hidden - protected seqs to omit from `surface.nodes`.
 * @returns a view the pruner's own `pruneSession` can read and append to.
 */
function sessionWithout(session, hidden) {
  const realSurface = session.surface
  const surface = new Proxy(realSurface, {
    get(object, property) {
      if (property === 'nodes') return object.nodes.filter(seq => !hidden.has(seq))
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
  return new Proxy(session, {
    get(object, property) {
      if (property === 'surface') return surface
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
}

/**
 * Wrap one tool-result pruner instance.
 * @param pruner - the `toolResultPruner` service, or a view of it.
 * @param config - raw configuration, validated here.
 * @param logger - optional logger for the one-per-session notice.
 * @returns a handle exposing the counters and a disposer that restores the
 *   pruner's own method.
 * @throws when the value is not a tool-result pruner, so a wrong mount is
 *   reported at activation instead of at the first compaction.
 */
export function wrapPruner(pruner, config, logger) {
  const settings = resolveSettings(config)
  const target = instanceOf(pruner)
  const original = target?.pruneSession
  if (typeof original !== 'function') {
    throw new TypeError('tool-result-prune-guard: pruner has no pruneSession')
  }
  const counters = { calls: 0, kept: 0, wouldKeep: 0, sizes: 0, scanErrors: 0 }

  if (original[INSTALLED] === true) {
    // A second mount would wrap the first wrapper and restore it on dispose,
    // which leaves a dead wrapper in place. One guard per pruner is the contract.
    return {
      get calls() { return counters.calls },
      get kept() { return counters.kept },
      get wouldKeep() { return counters.wouldKeep },
      get scanErrors() { return counters.scanErrors },
      dispose() {},
    }
  }

  const notified = new Set()

  /**
   * Report one session's protected results where the operator looks.
   * @param sessionId - session the pass belongs to.
   * @param entries - protected results kept (enforce) or that would be kept (observe).
   * @param observing - true in observe mode.
   */
  const notify = (sessionId, entries, observing) => {
    if (!settings.log || notified.has(sessionId)) return
    notified.add(sessionId)
    const listed = entries
      .map(entry => `${entry.tool ?? entry.reason} at seq ${entry.seq} (${entry.charsBefore} chars)`)
      .join(', ')
    const message = observing
      ? `tool-result-prune-guard: ${entries.length} instruction-bearing tool result(s) would be pruned in session ${sessionId}: ${listed}. Mount with mode "enforce" to keep them.`
      : `tool-result-prune-guard: kept ${entries.length} instruction-bearing tool result(s) out of pruning in session ${sessionId}: ${listed}.`
    const write = observing ? logger?.warn : logger?.info
    if (typeof write === 'function') write.call(logger, message)
  }

  /**
   * The wrapper installed in place of the pruner's own method.
   * @param session - session whose current surface is rewritten.
   * @returns the pruner's own result for the non-protected results.
   */
  const pruneSession = function pruneSession(session) {
    counters.calls += 1
    let scan
    try {
      scan = scanProtected(session, settings, target)
    } catch {
      // Fail open: an unreadable or unfamiliar session goes to the pruner
      // unchanged, exactly as if this plugin were not mounted.
      counters.scanErrors += 1
      return original.call(target, session)
    }
    if (scan.entries.length === 0) return original.call(target, session)
    if (settings.mode === 'observe') {
      counters.wouldKeep += scan.entries.length
      notify(String(session?.id ?? ''), scan.entries, true)
      return original.call(target, session)
    }
    counters.kept += scan.entries.length
    notify(String(session?.id ?? ''), scan.entries, false)
    return original.call(target, sessionWithout(session, scan.protectedSeqs))
  }
  Object.defineProperty(pruneSession, INSTALLED, { value: true })

  Object.defineProperty(target, 'pruneSession', {
    value: pruneSession,
    configurable: true,
    writable: true,
  })

  return {
    /** Times the pruner's method was called through this wrapper. */
    get calls() { return counters.calls },
    /** Protected results kept out of pruning (enforce mode). */
    get kept() { return counters.kept },
    /** Protected results the pruner would have pruned (observe mode). */
    get wouldKeep() { return counters.wouldKeep },
    /** Passes where the scan threw and the pruner ran unchanged. */
    get scanErrors() { return counters.scanErrors },
    /** Remove the wrapper, leaving the pruner's own method in place. */
    dispose() {
      if (target.pruneSession === pruneSession) delete target.pruneSession
    },
  }
}

/** This plugin needs the pruner service to exist before it can wrap it. */
export const inject = ['toolResultPruner']

/**
 * Mount the guard.
 * @param ctx - the plugin's cordis context.
 * @param config - raw configuration from the mount row.
 * @returns the wrap handle, or `undefined` when nothing is mounted.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  if (settings.mode === 'off') return undefined
  const service = typeof ctx.get === 'function' ? ctx.get('toolResultPruner') : ctx.toolResultPruner
  if (service === undefined || service === null) {
    throw new TypeError('tool-result-prune-guard: toolResultPruner service is not available')
  }
  const handle = wrapPruner(service, config, ctx.logger)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => handle.dispose(), 'tool-result-prune-guard')
  }
  return handle
}
