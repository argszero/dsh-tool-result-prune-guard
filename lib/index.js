/**
 * Keeps instruction-bearing and not-yet-read tool results out of
 * head/middle/tail pruning.
 *
 * Discussion #16296 reports that `@deepseek-ai/dsh-compaction-tool-result-pruner`
 * treats every oversized `tool/result` as disposable text. When pressure
 * compaction runs, a skill definition or a workflow document that arrived as a
 * tool result is cut to the pruner's head + marker + tail budget, so the rules
 * that lived in the removed middle stop reaching the model — while the durable
 * log keeps them, which replay alone cannot make the model see.
 *
 * Discussion #16497 reports the rest of the same pass. Pressure compaction runs
 * before the next model request, so the newest `tool/result` nodes are exactly
 * the ones no assistant reply has read yet. `compaction-basic`'s
 * `compactPressure()` calls `pruneSession()` and only then asks
 * `selectCompactableRange(..., keepUnread = true)` to leave that unread step
 * behind the checkpoint — the payload the engine deliberately keeps has already
 * been cut on the surface, so the model never reads it whole once. The same
 * pruning call under `context-overflow` recovery is intentional: the window is
 * full and trimming unread results is part of what makes the retry fit, so only
 * the pressure path keeps them.
 *
 * This plugin does not reimplement the pruner and adds no new session event.
 * It wraps the pruner service's own `pruneSession` on the instance (the seam
 * `compaction-basic` reaches through `ctx.get('toolResultPruner')`) and, for a
 * pass where at least one result is kept, calls that original method over a
 * view of the session whose `surface.nodes` omits the kept seqs. The pruner
 * decides everything else itself, the shadow-price protocol stays in one place,
 * and every other result is pruned exactly as before.
 *
 * A result is protected by structured metadata first: the tool name recorded on
 * its `tool/call`, a regular expression over the string values of the call's
 * `arguments`, or — only when the first two cannot know — a regular expression
 * over the result text. Separately, a result no assistant reply has read yet is
 * kept unless a context-overflow recovery is running: the compaction engine's
 * `compactIfNeeded(agent, trigger, signal)` is wrapped on its own instance to
 * record the trigger per session for the duration of that call, and an engine
 * that cannot be wrapped keeps the default (unread results stay protected on
 * every pass). An unreadable session, an unknown shape or a failed scan falls
 * back to the pruner's unchanged behaviour.
 */

/** Values the `mode` setting accepts. */
export const MODES = Object.freeze(['enforce', 'observe', 'off'])

/** Values the `unread` setting accepts. */
export const UNREAD_MODES = Object.freeze(['pressure', 'always', 'off'])

/** Defaults for every setting. */
export const DEFAULTS = Object.freeze({
  mode: 'enforce',
  tools: Object.freeze(['skill']),
  paths: Object.freeze(['(^|[\\\\/])SKILL\\.md$']),
  contentPatterns: Object.freeze([]),
  unread: 'pressure',
  log: true,
})

/**
 * Field cordis exposes on a service view to reach the instance behind it.
 * `compaction-basic` calls `ctx.get('toolResultPruner')?.pruneSession(...)`,
 * and the pruner's own prototype method is found through that view, so the
 * wrapper has to be written to the instance rather than to the view. The
 * compaction engine calls `this.compactIfNeeded(...)` on its own instance for
 * the same reason.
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
  const unread = source.unread ?? DEFAULTS.unread
  if (!UNREAD_MODES.includes(unread)) {
    throw new TypeError(`tool-result-prune-guard: unread must be one of ${UNREAD_MODES.map(m => `"${m}"`).join(', ')}`)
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
    unread,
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
 * Decide whether one tool result is protected by the configured rules.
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
 * Track the compaction trigger that is running for each session.
 *
 * `compaction-basic` calls `pruneSession(session)` with the same argument from
 * both its pressure path and its context-overflow path, so the pruner alone
 * cannot tell them apart. The engine's `compactIfNeeded(agent, trigger, signal)`
 * carries the trigger; wrapping it records the trigger here for the duration of
 * that call, keyed by the session object both sides share.
 * @returns the tracker's `get` / `set` / `delete` over a per-session WeakMap.
 */
export function createTriggerTracker() {
  const bySession = new WeakMap()
  const isKey = session => typeof session === 'object' && session !== null
  return {
    /**
     * @param session - session the compaction is running for.
     * @returns the recorded trigger, or `undefined` when none is running.
     */
    get(session) {
      return isKey(session) ? bySession.get(session) : undefined
    },
    /**
     * @param session - session the compaction is running for.
     * @param trigger - `'pressure'` or `'context-overflow'`.
     */
    set(session, trigger) {
      if (isKey(session)) bySession.set(session, trigger)
    },
    /** @param session - session whose running trigger is forgotten. */
    delete(session) {
      if (isKey(session)) bySession.delete(session)
    },
  }
}

/**
 * Find the current-surface `tool/result` seqs that no assistant reply has read yet.
 *
 * This mirrors `unreadStepIndex()` in `compaction-basic/src/region.ts`: the
 * newest assistant message with a derived reply is the reading point, and the
 * newest `tool/result` must not precede it; the cut after that result must be
 * tool-pairing balanced (a step whose tool call still lacks its result is not an
 * unread step). Every `tool/result` after the reading point is unread.
 * @param session - the session handed to `pruneSession`.
 * @returns the unread `tool/result` seqs, or an empty list when the surface
 *   does not end in a balanced unread step.
 */
export function unreadResultSeqs(session) {
  const nodes = [...session.surface.nodes]
  let assistantIdx = -1
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type === 'assistant/message' && session.deriveEventMessage(event) != null) {
      assistantIdx = i
      break
    }
  }
  let resultIdx = -1
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type === 'tool/result') {
      resultIdx = i
      break
    }
  }
  if (assistantIdx < 0 || resultIdx < assistantIdx) return []
  let open = 0
  for (let i = 0; i <= resultIdx; i += 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) if (block?.type === 'tool-call') open += 1
      }
    } else if (event?.type === 'tool/result') {
      open -= 1
      if (open < 0) return []
    }
  }
  if (open !== 0) return []
  const seqs = []
  for (let i = assistantIdx + 1; i < nodes.length; i += 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type === 'tool/result') seqs.push(nodes[i])
  }
  return seqs
}

/**
 * Find the results this pass should keep from the pruner, and why.
 *
 * Only results the pruner would actually reshape are candidates: one that fits
 * the budget is left alone by the pruner anyway, so hiding it would change
 * nothing and would only inflate the counters.
 * @param session - the session handed to `pruneSession`.
 * @param settings - resolved settings.
 * @param target - the pruner instance, for its own `pruneContent` / `measureContent`.
 * @param protectUnread - true when this pass keeps results no assistant reply has read.
 * @returns the kept seqs and one entry per kept candidate.
 */
function scanCandidates(session, settings, target, protectUnread) {
  const hidden = new Set()
  const entries = []
  const nodes = [...session.surface.nodes]
  const calls = new Map()
  for (const event of session.snapshotEvents()) {
    if (event?.type === 'tool/call' && event.data !== undefined) calls.set(event.data.callId, event.data)
  }
  const unread = protectUnread ? new Set(unreadResultSeqs(session)) : new Set()
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (message?.role !== 'tool') continue
    const callId = message.source?.callId ?? message.toolCallId
    const call = calls.get(callId)
    const reason = matchProtected(call, message, settings) ?? (unread.has(seq) ? 'unread' : undefined)
    if (reason === undefined) continue
    if (typeof target.pruneContent !== 'function') continue
    const pruned = target.pruneContent(message.content)
    if (pruned === null) continue
    hidden.add(seq)
    entries.push({
      seq,
      callId,
      tool: typeof call?.name === 'string' ? call.name : undefined,
      reason,
      charsBefore: typeof target.measureContent === 'function' ? target.measureContent(message.content) : 0,
    })
  }
  return { hidden, entries }
}

/**
 * One entry as it appears in the per-session notice.
 * @param entry - one kept candidate from the scan.
 * @returns a short label naming the result and its size.
 */
function describeEntry(entry) {
  const label = entry.reason === 'unread' ? `unread ${entry.tool ?? 'tool'}` : (entry.tool ?? entry.reason)
  return `${label} at seq ${entry.seq} (${entry.charsBefore} chars)`
}

/**
 * Build a view of the session whose `surface.nodes` omits the kept seqs,
 * bound to the real session for every other member.
 * @param session - the real session.
 * @param hidden - seqs to omit from `surface.nodes`.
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
 * @param tracker - trigger tracker shared with the compaction engine wrapper;
 *   without one, no trigger is ever recorded and unread results are protected
 *   on every pass.
 * @returns a handle exposing the counters and a disposer that restores the
 *   pruner's own method.
 * @throws when the value is not a tool-result pruner, so a wrong mount is
 *   reported at activation instead of at the first compaction.
 */
export function wrapPruner(pruner, config, logger, tracker) {
  const settings = resolveSettings(config)
  const target = instanceOf(pruner)
  const original = target?.pruneSession
  if (typeof original !== 'function') {
    throw new TypeError('tool-result-prune-guard: pruner has no pruneSession')
  }
  const triggers = tracker ?? createTriggerTracker()
  const counters = { calls: 0, kept: 0, wouldKeep: 0, unreadKept: 0, unreadWouldKeep: 0, scanErrors: 0 }

  if (original[INSTALLED] === true) {
    // A second mount would wrap the first wrapper and restore it on dispose,
    // which leaves a dead wrapper in place. One guard per pruner is the contract.
    return {
      get calls() { return counters.calls },
      get kept() { return counters.kept },
      get wouldKeep() { return counters.wouldKeep },
      get unreadKept() { return counters.unreadKept },
      get unreadWouldKeep() { return counters.unreadWouldKeep },
      get scanErrors() { return counters.scanErrors },
      dispose() {},
    }
  }

  const notified = new Set()

  /**
   * Report one session's kept results where the operator looks.
   * @param sessionId - session the pass belongs to.
   * @param entries - results kept (enforce) or that would be kept (observe).
   * @param observing - true in observe mode.
   */
  const notify = (sessionId, entries, observing) => {
    if (!settings.log || notified.has(sessionId)) return
    notified.add(sessionId)
    const listed = entries.map(describeEntry).join(', ')
    const message = observing
      ? `tool-result-prune-guard: ${entries.length} tool result(s) would be pruned in session ${sessionId}: ${listed}. Mount with mode "enforce" to keep them.`
      : `tool-result-prune-guard: kept ${entries.length} tool result(s) out of pruning in session ${sessionId}: ${listed}.`
    const write = observing ? logger?.warn : logger?.info
    if (typeof write === 'function') write.call(logger, message)
  }

  /**
   * The wrapper installed in place of the pruner's own method.
   * @param session - session whose current surface is rewritten.
   * @returns the pruner's own result for the results not kept.
   */
  const pruneSession = function pruneSession(session) {
    counters.calls += 1
    let scan
    try {
      const trigger = triggers.get(session)
      const protectUnread = settings.unread === 'always'
        || (settings.unread === 'pressure' && trigger !== 'context-overflow')
      scan = scanCandidates(session, settings, target, protectUnread)
    } catch {
      // Fail open: an unreadable or unfamiliar session goes to the pruner
      // unchanged, exactly as if this plugin were not mounted.
      counters.scanErrors += 1
      return original.call(target, session)
    }
    if (scan.entries.length === 0) return original.call(target, session)
    const unreadCount = scan.entries.filter(entry => entry.reason === 'unread').length
    if (settings.mode === 'observe') {
      counters.wouldKeep += scan.entries.length
      counters.unreadWouldKeep += unreadCount
      notify(String(session?.id ?? ''), scan.entries, true)
      return original.call(target, session)
    }
    counters.kept += scan.entries.length
    counters.unreadKept += unreadCount
    notify(String(session?.id ?? ''), scan.entries, false)
    return original.call(target, sessionWithout(session, scan.hidden))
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
    /** Results kept out of pruning (enforce mode). */
    get kept() { return counters.kept },
    /** Results the pruner would have pruned (observe mode). */
    get wouldKeep() { return counters.wouldKeep },
    /** Kept results that were unread rather than rule-matched. */
    get unreadKept() { return counters.unreadKept },
    /** Would-keep results that were unread rather than rule-matched. */
    get unreadWouldKeep() { return counters.unreadWouldKeep },
    /** Passes where the scan threw and the pruner ran unchanged. */
    get scanErrors() { return counters.scanErrors },
    /** Remove the wrapper, leaving the pruner's own method in place. */
    dispose() {
      if (target.pruneSession === pruneSession) delete target.pruneSession
    },
  }
}

/**
 * Wrap one compaction engine instance so the trigger it is running is known
 * while its `compactIfNeeded` call is in flight.
 *
 * The record exists only for the duration of that call: it is restored when
 * the returned promise settles (success or failure) and when the call throws
 * synchronously, so a pass outside `compactIfNeeded` sees no trigger and is
 * treated as pressure.
 * @param compaction - the `compaction` service, or a view of it.
 * @param tracker - the tracker the pruner wrapper reads; required, because a
 *   private tracker would never be seen by the pruner.
 * @returns a handle whose `dispose` restores the engine's own method.
 * @throws when no tracker is given, or the value has no `compactIfNeeded`.
 */
export function wrapCompaction(compaction, tracker) {
  if (tracker === undefined || tracker === null || typeof tracker.get !== 'function'
    || typeof tracker.set !== 'function' || typeof tracker.delete !== 'function') {
    throw new TypeError('tool-result-prune-guard: wrapCompaction needs a trigger tracker')
  }
  const target = instanceOf(compaction)
  const original = target?.compactIfNeeded
  if (typeof original !== 'function') {
    throw new TypeError('tool-result-prune-guard: compaction engine has no compactIfNeeded')
  }
  if (original[INSTALLED] === true) return { dispose() {} }

  const compactIfNeeded = function compactIfNeeded(agent, trigger, signal) {
    const session = agent?.session
    const previous = tracker.get(session)
    tracker.set(session, trigger)
    const restore = () => {
      if (previous === undefined) tracker.delete(session)
      else tracker.set(session, previous)
    }
    let result
    try {
      result = original.call(target, agent, trigger, signal)
    } catch (error) {
      restore()
      throw error
    }
    return Promise.resolve(result).finally(restore)
  }
  Object.defineProperty(compactIfNeeded, INSTALLED, { value: true })

  Object.defineProperty(target, 'compactIfNeeded', {
    value: compactIfNeeded,
    configurable: true,
    writable: true,
  })

  return {
    dispose() {
      if (target.compactIfNeeded === compactIfNeeded) delete target.compactIfNeeded
    },
  }
}

/** This plugin needs the pruner service to exist before it can wrap it. */
export const inject = ['toolResultPruner']

/**
 * Mount the guard.
 *
 * The pruner is wrapped at once. A compaction engine already on the context is
 * wrapped too, and one that appears later is picked up through
 * `ctx.inject(['compaction'], ...)`. When no engine can be wrapped the pruner
 * still guards unread results on every pass (the `pressure` default without a
 * recorded trigger).
 * @param ctx - the plugin's cordis context.
 * @param config - raw configuration from the mount row.
 * @returns the combined handle (pruner counters, `engineWrapped`, `dispose`),
 *   or `undefined` when nothing is mounted.
 */
export function apply(ctx, config) {
  const settings = resolveSettings(config)
  if (settings.mode === 'off') return undefined
  const service = typeof ctx.get === 'function' ? ctx.get('toolResultPruner') : ctx.toolResultPruner
  if (service === undefined || service === null) {
    throw new TypeError('tool-result-prune-guard: toolResultPruner service is not available')
  }
  const tracker = createTriggerTracker()
  const handle = wrapPruner(service, config, ctx.logger, tracker)
  let engineHandle

  const attach = (engine) => {
    if (engine === undefined || engine === null) return
    try {
      engineHandle?.dispose()
      engineHandle = wrapCompaction(engine, tracker)
    } catch (error) {
      ctx.logger?.warn?.(`tool-result-prune-guard: compaction engine not wrapped: ${error?.message ?? error}`)
    }
  }

  if (typeof ctx.get === 'function') {
    try {
      attach(ctx.get('compaction'))
    } catch {
      // No readable compaction service yet; `ctx.inject` below waits for one.
    }
  }
  if (engineHandle === undefined && typeof ctx.inject === 'function') {
    ctx.inject(['compaction'], (scope) => {
      const engine = typeof scope.get === 'function' ? scope.get('compaction') : scope.compaction
      attach(engine)
      if (engineHandle !== undefined && typeof scope.effect === 'function') {
        scope.effect(() => () => {
          engineHandle?.dispose()
          engineHandle = undefined
        }, 'tool-result-prune-guard.compaction')
      }
    })
  }

  const combined = {
    get calls() { return handle.calls },
    get kept() { return handle.kept },
    get wouldKeep() { return handle.wouldKeep },
    get unreadKept() { return handle.unreadKept },
    get unreadWouldKeep() { return handle.unreadWouldKeep },
    get scanErrors() { return handle.scanErrors },
    /** True when a compaction engine's `compactIfNeeded` is currently wrapped. */
    get engineWrapped() { return engineHandle !== undefined },
    dispose() {
      engineHandle?.dispose()
      engineHandle = undefined
      handle.dispose()
    },
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => combined.dispose(), 'tool-result-prune-guard')
  }
  return combined
}
