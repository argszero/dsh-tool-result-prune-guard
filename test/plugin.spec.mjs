/**
 * Behaviour under test: protected and not-yet-read tool results stay
 * model-visible through a pressure-pruner pass, while every other over-budget
 * result is pruned exactly as the real `@deepseek-ai/dsh-compaction-tool-result-pruner`
 * prunes it.
 *
 * Discussion #16296 reports the instruction-bearing defect: during automatic
 * pressure handling, the pruner cut a skill definition (40,715 -> 5,159 chars)
 * and a workflow document (17,286 -> 5,159 chars) to head + marker + tail, so
 * constraints in the middle stopped reaching the model.
 *
 * Discussion #16497 reports the unread defect: pressure compaction prunes first
 * and only then selects the range with keepUnread = true, so the newest
 * tool/result — no assistant reply has read it yet — was cut before the model
 * read it once. Only context-overflow recovery may prune it.
 *
 * These tests run the real pruner service, the real token meter and a real
 * Session over the published 0.4.0-alpha.1 packages; nothing in the host is
 * stubbed except the logger and the compaction engine stand-in (which calls the
 * real pruner the way compaction-basic's compactIfNeeded does).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'

import {
  apply,
  createTriggerTracker,
  unreadResultSeqs,
  wrapCompaction,
  wrapPruner,
} from '../lib/index.js'

/** Small budgets so a 100-char result is over-budget and the middle is cut. */
const SMALL = { thresholdChars: 50, headChars: 4, tailChars: 3 }

const MARKER = '\n\n[... tool result middle pruned ...]\n\n'

/** A real service context with memory session data, projections and token meter. */
function serviceContext() {
  const ctx = new Context()
  new MemorySessionDataService(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  return ctx
}

/** A leader recording what the plugin logged, mounted where ctx.logger would be. */
function recordingLogger() {
  const info = []
  const warn = []
  return { logger: { info: message => info.push(message), warn: message => warn.push(message) }, info, warn }
}

/** Append one assistant message step (optionally with tool-call blocks, no result). */
function appendAssistantStep(session, turn, content) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content,
      source: { kind: 'model', provider: 'test-model', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
}

/** Append one complete tool step as the agent loop would, returning the tool/result seq. */
function appendToolStep(session, turn, callId, name, args, text) {
  appendAssistantStep(session, turn, [{ type: 'tool-call', id: callId, name, arguments: args }])
  session.append('tool/call', { turn, step: 1, callId, name, arguments: args })
  const result = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: false }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return result.seq
}

/** Append one complete assistant text reply step (no tool call). */
function appendTextReply(session, turn, text) {
  appendAssistantStep(session, turn, [{ type: 'text', text }])
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

/**
 * A compaction-engine stand-in shaped like compaction-basic: compactIfNeeded
 * prunes the session through the pruner service exactly as the real engine
 * does on both paths (it calls ctx.get('toolResultPruner').pruneSession).
 */
function standInEngine(pruner) {
  return {
    async compactIfNeeded(agent, trigger) {
      pruner.pruneSession(agent.session)
      return { trigger }
    },
    async compactPressure(agent) {
      pruner.pruneSession(agent.session)
      return null
    },
  }
}

/** Model-visible text blocks of one message. */
function textOf(message) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** The text the model would receive for one tool call's result after a pass. */
function toolResultText(session, callId) {
  const message = session.deriveMessages().find(
    item => item.role === 'tool' && (item.toolCallId === callId || item.source?.callId === callId),
  )
  return message === undefined ? '' : textOf(message)
}

/** All model-visible message texts, in surface order. */
function modelTexts(session) {
  return session.deriveMessages().map(textOf).join('\n---\n')
}

/** Build a session whose skill result carries a distinctive prohibition in the middle. */
async function guardedSession(ctx, id = 'guard-session') {
  const session = await createUnpublishedSession(ctx, { id })
  const instruction = `HEAD-RULES\n${'rule filler '.repeat(10)}\nPROHIBITED-ACTION-XYZ-SENTINEL\n${'tail filler '.repeat(10)}\nEND-RULES`
  const skillSeq = appendToolStep(session, 1, 'call-skill', 'skill', '{"name":"demo-skill"}', instruction)
  const bashSeq = appendToolStep(session, 2, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))
  return { session, skillSeq, bashSeq, instruction }
}

// ---------------------------------------------------------------------------
// The defects the plugin answers, measured without the plugin
// ---------------------------------------------------------------------------

test('control: without the plugin the real pruner removes the prohibition in the middle', async () => {
  const ctx = serviceContext()
  const pruner = new ToolResultPruner(ctx, SMALL)
  const { session, skillSeq, instruction } = await guardedSession(ctx, 'control')
  const result = pruner.pruneSession(session)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-skill'), true)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-bash'), true, 'unread results are pruned too')
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), false)
  assert.equal(toolResultText(session, 'call-skill').includes(MARKER.trim()), true)
  assert.equal(result.charsRemoved > 0, true, 'the middle really was dropped from ' + instruction.length + ' chars')
})

// ---------------------------------------------------------------------------
// The instruction-bearing rule (#16296)
// ---------------------------------------------------------------------------

test('enforce keeps the skill result intact while still pruning an ordinary result', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  const handle = wrapPruner(ctx.get('toolResultPruner'), { unread: 'off' }, log.logger)
  const { session, skillSeq, bashSeq } = await guardedSession(ctx, 'enforce')

  const result = ctx.get('toolResultPruner').pruneSession(session)

  assert.equal(handle.kept, 1)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-skill'), false)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-bash'), true)
  assert.equal(session.surface.nodes.includes(skillSeq), true, 'the protected result stays on the surface')
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), true)
  assert.equal(modelTexts(session).includes('PROHIBITED-ACTION-XYZ-SENTINEL'), true)
  assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), true, 'the ordinary result was pruned by the core pruner')
  assert.equal(log.info.length, 1)
  assert.match(log.info[0], /kept 1 tool result/)
  assert.match(log.info[0], /skill at seq/)
  handle.dispose()
})

test('a path-matching read result is protected while another read result is pruned', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { tools: ['skill'], log: false, unread: 'off' })
  const session = await createUnpublishedSession(ctx, { id: 'paths' })
  const skillFileSeq = appendToolStep(
    session, 1, 'call-read-skill', 'read', '{"file_path":"/repo/.agents/skills/demo/SKILL.md"}', 'S'.repeat(100),
  )
  const sourceFileSeq = appendToolStep(
    session, 2, 'call-read-src', 'read', '{"file_path":"/repo/src/main.ts"}', 'M'.repeat(100),
  )
  const result = ctx.get('toolResultPruner').pruneSession(session)

  assert.equal(handle.kept, 1)
  assert.deepEqual(result.pruned.map(entry => entry.callId), ['call-read-src'])
  assert.equal(session.surface.nodes.includes(skillFileSeq), true)
  assert.equal(toolResultText(session, 'call-read-skill'), 'S'.repeat(100))
  assert.equal(toolResultText(session, 'call-read-src').includes(MARKER.trim()), true)
  handle.dispose()
})

test('a result within the pruner budget is neither protected nor counted', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false })
  const session = await createUnpublishedSession(ctx, { id: 'short' })
  appendToolStep(session, 1, 'call-skill', 'skill', '{"name":"tiny"}', 'short result')
  const result = ctx.get('toolResultPruner').pruneSession(session)
  assert.deepEqual(result.pruned, [])
  assert.equal(handle.kept, 0)
  assert.equal(handle.unreadKept, 0, 'a within-budget result is not an unread candidate either')
  assert.equal(handle.calls, 1)
  handle.dispose()
})

test('observe mode counts and warns but leaves the surface exactly as the pruner left it', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  const handle = wrapPruner(ctx.get('toolResultPruner'), { mode: 'observe', unread: 'off' }, log.logger)
  const { session, skillSeq } = await guardedSession(ctx, 'observe')
  const result = ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(handle.wouldKeep, 1)
  assert.equal(handle.kept, 0)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-skill'), true, 'observe does not change pruning')
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), false)
  assert.equal(log.warn.length, 1)
  assert.match(log.warn[0], /would be pruned/)
  handle.dispose()
})

test('a second prune pass after the protected result is already kept adds no shadow-price event for it', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false, unread: 'off' })
  const { session, skillSeq } = await guardedSession(ctx, 'twice')
  ctx.get('toolResultPruner').pruneSession(session)
  const pruneEventsAfterFirst = session.snapshotEvents().filter(event => event.type === 'compaction/prune')
  assert.equal(pruneEventsAfterFirst.length, 1)
  const second = ctx.get('toolResultPruner').pruneSession(session)
  assert.deepEqual(second.pruned, [], 'the only prunable result was already replaced')
  assert.equal(
    session.snapshotEvents().filter(event => event.type === 'compaction/prune').length,
    1,
    'no second shadow-price event for the protected result',
  )
  assert.equal(session.surface.nodes.includes(skillSeq), true)
  handle.dispose()
})

test('dispose restores the pruner so the next pass prunes the protected result', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false, unread: 'off' })
  const { session, skillSeq } = await guardedSession(ctx, 'dispose')
  ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), true)
  handle.dispose()
  assert.equal(Object.hasOwn(ctx.get('toolResultPruner')[Symbol.for('cordis.original')] ?? {}, 'pruneSession'), false)
  const after = ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(after.pruned.some(entry => entry.callId === 'call-skill'), true)
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), false)
})

test('a second mount does not wrap the first wrapper and disposing it changes nothing', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const first = wrapPruner(ctx.get('toolResultPruner'), { log: false })
  const second = wrapPruner(ctx.get('toolResultPruner'), { log: false })
  assert.equal(second.kept, 0)
  assert.equal(second.unreadKept, 0)
  second.dispose()
  const { session, skillSeq } = await guardedSession(ctx, 'second-mount')
  ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), true, 'the first wrapper still guards')
  first.dispose()
})

test('a scan that throws falls back to the pruner unchanged', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false })
  const { session, skillSeq } = await guardedSession(ctx, 'scan-throws')
  const broken = new Proxy(session, {
    get(object, property) {
      if (property === 'snapshotEvents') return () => { throw new Error('log unreadable') }
      const value = Reflect.get(object, property, object)
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
  const result = ctx.get('toolResultPruner').pruneSession(broken)
  assert.equal(handle.scanErrors, 1)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-skill'), true, 'fail open: the pruner still ran')
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), false)
  handle.dispose()
})

test('apply mounts through the service and returns a handle; mode off mounts nothing', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  ctx.logger = log.logger
  const handle = apply(ctx, { log: false })
  assert.equal(typeof handle.dispose, 'function')
  assert.equal(handle.engineWrapped, false, 'no compaction engine is on this context')
  const { session, skillSeq } = await guardedSession(ctx, 'apply')
  ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), true)
  handle.dispose()

  const offCtx = serviceContext()
  new ToolResultPruner(offCtx, SMALL)
  assert.equal(apply(offCtx, { mode: 'off' }), undefined)
  const offSession = await createUnpublishedSession(offCtx, { id: 'apply-off' })
  appendToolStep(offSession, 1, 'call-skill', 'skill', '{"name":"demo"}', 'Z'.repeat(100))
  offCtx.get('toolResultPruner').pruneSession(offSession)
  assert.equal(toolResultText(offSession, 'call-skill').includes(MARKER.trim()), true, 'off leaves the core pruner alone')
})

test('an object without pruneSession is refused at wrap time', () => {
  assert.throws(() => wrapPruner({}, {}), /pruner has no pruneSession/)
  assert.throws(() => wrapPruner(undefined, {}), /pruner has no pruneSession/)
})

// ---------------------------------------------------------------------------
// The unread rule (#16497)
// ---------------------------------------------------------------------------

test('default settings keep an unread result whole while a later-read over-budget result is still pruned', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  const handle = wrapPruner(ctx.get('toolResultPruner'), {}, log.logger)
  const session = await createUnpublishedSession(ctx, { id: 'unread-default' })
  appendToolStep(session, 1, 'call-old', 'bash', '{"command":"echo old"}', 'O'.repeat(100))
  const freshSeq = appendToolStep(session, 2, 'call-new', 'bash', '{"command":"echo new"}', 'N'.repeat(100))

  const result = ctx.get('toolResultPruner').pruneSession(session)

  assert.deepEqual(result.pruned.map(entry => entry.callId), ['call-old'])
  assert.equal(handle.kept, 1)
  assert.equal(handle.unreadKept, 1)
  assert.equal(session.surface.nodes.includes(freshSeq), true)
  assert.equal(toolResultText(session, 'call-new'), 'N'.repeat(100))
  assert.equal(toolResultText(session, 'call-old').includes(MARKER.trim()), true)
  assert.equal(log.info.length, 1)
  assert.match(log.info[0], /kept 1 tool result/)
  assert.match(log.info[0], /unread bash at seq/)
  handle.dispose()
})

test('unreadResultSeqs marks only results after the newest assistant reply', async () => {
  const ctx = serviceContext()
  const session = await createUnpublishedSession(ctx, { id: 'unread-shape' })
  const oldSeq = appendToolStep(session, 1, 'call-old', 'bash', '{}', 'o'.repeat(100))
  assert.deepEqual(unreadResultSeqs(session), [oldSeq], 'a single unanswered step is unread')
  const newSeq = appendToolStep(session, 2, 'call-new', 'bash', '{}', 'n'.repeat(100))
  assert.deepEqual(unreadResultSeqs(session), [newSeq], 'the earlier result is now read')
  appendTextReply(session, 3, 'all done')
  assert.deepEqual(unreadResultSeqs(session), [], 'an assistant reply after the last result answers it')
})

test('a context-overflow trigger lets the unread result be pruned while a pressure trigger keeps it', async () => {
  for (const [trigger, pruned] of [['context-overflow', true], ['pressure', false]]) {
    const ctx = serviceContext()
    const pruner = new ToolResultPruner(ctx, SMALL)
    const tracker = createTriggerTracker()
    const handle = wrapPruner(pruner, { log: false }, undefined, tracker)
    const engine = standInEngine(pruner)
    const engineHandle = wrapCompaction(engine, tracker)
    const session = await createUnpublishedSession(ctx, { id: `trigger-${trigger}` })
    appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))

    await engine.compactIfNeeded({ session }, trigger, undefined)

    assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), pruned, `trigger ${trigger}`)
    assert.equal(handle.unreadKept, pruned ? 0 : 1)
    assert.equal(handle.kept, pruned ? 0 : 1)
    engineHandle.dispose()
    handle.dispose()
  }
})

test('the trigger is cleared when compactIfNeeded resolves and when it throws', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const tracker = createTriggerTracker()
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false }, undefined, tracker)
  const session = await createUnpublishedSession(ctx, { id: 'trigger-cleared' })
  const seq = appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))

  const resolving = {
    async compactIfNeeded() {
      assert.equal(tracker.get(session), 'context-overflow', 'the trigger is visible while the call runs')
      return null
    },
  }
  const resolvingHandle = wrapCompaction(resolving, tracker)
  await resolving.compactIfNeeded({ session }, 'context-overflow', undefined)
  assert.equal(tracker.get(session), undefined, 'cleared after resolve')
  resolvingHandle.dispose()

  const failing = { async compactIfNeeded() { throw new Error('boom') } }
  const failingHandle = wrapCompaction(failing, tracker)
  await assert.rejects(() => failing.compactIfNeeded({ session }, 'context-overflow', undefined), /boom/)
  assert.equal(tracker.get(session), undefined, 'cleared after reject')
  failingHandle.dispose()

  const throwing = { compactIfNeeded() { throw new Error('sync boom') } }
  const throwingHandle = wrapCompaction(throwing, tracker)
  assert.throws(() => throwing.compactIfNeeded({ session }, 'context-overflow', undefined), /sync boom/)
  assert.equal(tracker.get(session), undefined, 'cleared after a synchronous throw')
  throwingHandle.dispose()

  ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(session.surface.nodes.includes(seq), true, 'a bare pass after those calls sees no trigger and keeps the unread result')
  assert.equal(toolResultText(session, 'call-bash'), 'x'.repeat(100))
  handle.dispose()
})

test('a direct compactPressure call that bypasses compactIfNeeded still keeps unread results', async () => {
  const ctx = serviceContext()
  const pruner = new ToolResultPruner(ctx, SMALL)
  const tracker = createTriggerTracker()
  const handle = wrapPruner(pruner, { log: false }, undefined, tracker)
  const engine = standInEngine(pruner)
  const engineHandle = wrapCompaction(engine, tracker)
  const session = await createUnpublishedSession(ctx, { id: 'model-switch' })
  const seq = appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))

  await engine.compactPressure({ session })

  assert.equal(session.surface.nodes.includes(seq), true)
  assert.equal(toolResultText(session, 'call-bash'), 'x'.repeat(100))
  assert.equal(handle.unreadKept, 1)
  engineHandle.dispose()
  handle.dispose()
})

test('unread always keeps the result under context-overflow, and unread off restores the plain pruner', async () => {
  for (const [unread, pruned] of [['always', false], ['off', true]]) {
    const ctx = serviceContext()
    const pruner = new ToolResultPruner(ctx, SMALL)
    const tracker = createTriggerTracker()
    const handle = wrapPruner(pruner, { log: false, unread }, undefined, tracker)
    const engine = standInEngine(pruner)
    const engineHandle = wrapCompaction(engine, tracker)
    const session = await createUnpublishedSession(ctx, { id: `unread-${unread}` })
    appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))

    await engine.compactIfNeeded({ session }, 'context-overflow', undefined)

    assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), pruned, `unread ${unread}`)
    assert.equal(handle.kept, pruned ? 0 : 1)
    engineHandle.dispose()
    handle.dispose()
  }
})

test('observe mode counts unread results without keeping them', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  const handle = wrapPruner(ctx.get('toolResultPruner'), { mode: 'observe' }, log.logger)
  const session = await createUnpublishedSession(ctx, { id: 'observe-unread' })
  appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))

  const result = ctx.get('toolResultPruner').pruneSession(session)

  assert.equal(handle.wouldKeep, 1)
  assert.equal(handle.unreadWouldKeep, 1)
  assert.equal(handle.unreadKept, 0)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-bash'), true)
  assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), true)
  assert.equal(log.warn.length, 1)
  assert.match(log.warn[0], /unread bash at seq/)
  assert.match(log.warn[0], /would be pruned/)
  handle.dispose()
})

test('a step with a tool call still lacking its result does not mark the earlier result unread', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false })
  const session = await createUnpublishedSession(ctx, { id: 'unbalanced' })
  appendAssistantStep(session, 1, [
    { type: 'tool-call', id: 'call-a', name: 'bash', arguments: '{"command":"ls"}' },
    { type: 'tool-call', id: 'call-b', name: 'bash', arguments: '{"command":"pwd"}' },
  ])
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-a', name: 'bash', arguments: '{"command":"ls"}' })
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-b', name: 'bash', arguments: '{"command":"pwd"}' })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: 'call-a', content: [{ type: 'text', text: 'y'.repeat(100) }], isError: false }),
  }, { surfaceOp: 'append' })

  assert.deepEqual(unreadResultSeqs(session), [], 'the step is still open, so it is not an unread step')
  const result = ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-a'), true)
  assert.equal(handle.unreadKept, 0)
  assert.equal(handle.kept, 0)
  handle.dispose()
})

test('wrapCompaction refuses an object without compactIfNeeded and requires a tracker', () => {
  assert.throws(() => wrapCompaction({}, createTriggerTracker()), /compaction engine has no compactIfNeeded/)
  assert.throws(() => wrapCompaction(undefined, createTriggerTracker()), /compaction engine has no compactIfNeeded/)
  assert.throws(() => wrapCompaction({ compactIfNeeded() {} }), /needs a trigger tracker/)
  assert.throws(() => wrapCompaction({ compactIfNeeded() {} }, {}), /needs a trigger tracker/)
})

test('a second wrapCompaction does not stack and disposing it changes nothing', async () => {
  const ctx = serviceContext()
  const pruner = new ToolResultPruner(ctx, SMALL)
  const tracker = createTriggerTracker()
  const handle = wrapPruner(pruner, { log: false }, undefined, tracker)
  const engine = standInEngine(pruner)
  const first = wrapCompaction(engine, tracker)
  const wrapped = engine.compactIfNeeded
  const second = wrapCompaction(engine, tracker)
  second.dispose()
  assert.equal(engine.compactIfNeeded, wrapped, 'the first wrapper stays installed')
  const session = await createUnpublishedSession(ctx, { id: 'second-engine-wrap' })
  appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))
  await engine.compactIfNeeded({ session }, 'context-overflow', undefined)
  assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), true, 'the first wrapper still records the trigger')
  first.dispose()
  assert.equal(Object.hasOwn(engine, 'compactIfNeeded'), false)
  handle.dispose()
})

test('apply wraps a compaction engine on the context and dispose restores both', async () => {
  const ctx = serviceContext()
  const pruner = new ToolResultPruner(ctx, SMALL)
  const engine = standInEngine(pruner)
  const remove = ctx.provide('compaction', engine)
  const handle = apply(ctx, { log: false })
  assert.equal(handle.engineWrapped, true)

  const session = await createUnpublishedSession(ctx, { id: 'apply-engine' })
  appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))
  await engine.compactIfNeeded({ session }, 'context-overflow', undefined)
  assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), true, 'overflow lets the unread result be pruned')
  assert.equal(handle.unreadKept, 0)

  handle.dispose()
  assert.equal(Object.hasOwn(engine, 'compactIfNeeded'), false, 'dispose restores the engine method')
  assert.equal(handle.engineWrapped, false)
  if (typeof remove === 'function') remove()
})

test('apply picks up a compaction engine registered after mount through ctx.inject', async () => {
  const ctx = serviceContext()
  const pruner = new ToolResultPruner(ctx, SMALL)
  const handle = apply(ctx, { log: false })
  assert.equal(handle.engineWrapped, false)

  const engine = standInEngine(pruner)
  const remove = ctx.provide('compaction', engine)
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(handle.engineWrapped, true, 'the pending inject scope ran when the service appeared')
  const session = await createUnpublishedSession(ctx, { id: 'apply-late-engine' })
  appendToolStep(session, 1, 'call-bash', 'bash', '{"command":"ls"}', 'x'.repeat(100))
  await engine.compactIfNeeded({ session }, 'context-overflow', undefined)
  assert.equal(toolResultText(session, 'call-bash').includes(MARKER.trim()), true)
  handle.dispose()
  assert.equal(Object.hasOwn(engine, 'compactIfNeeded'), false)
  if (typeof remove === 'function') remove()
})
