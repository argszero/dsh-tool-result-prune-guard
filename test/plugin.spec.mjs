/**
 * Behaviour under test: protected tool results stay model-visible through a
 * pressure-pruner pass, while every other over-budget result is pruned exactly
 * as the real `@deepseek-ai/dsh-compaction-tool-result-pruner` prunes it.
 *
 * Discussion #16296 reports the defect: during automatic pressure handling,
 * the pruner cut a skill definition (40,715 -> 5,159 chars) and a workflow
 * document (17,286 -> 5,159 chars) to head + marker + tail, so constraints in
 * the middle stopped reaching the model.
 *
 * These tests run the real pruner service, the real token meter and a real
 * Session over the published 0.3.0-rc.4 packages; nothing in the host is
 * stubbed except the logger.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'

import { apply, wrapPruner } from '../lib/index.js'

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

/** Append one complete tool step as the agent loop would, returning the tool/result seq. */
function appendToolStep(session, turn, callId, name, args, text) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name, arguments: args }],
      source: { kind: 'model', provider: 'test-model', model: 'test-model' },
    }),
  }, { surfaceOp: 'append' })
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
// The defect the plugin answers, measured without the plugin
// ---------------------------------------------------------------------------

test('control: without the plugin the real pruner removes the prohibition in the middle', async () => {
  const ctx = serviceContext()
  const pruner = new ToolResultPruner(ctx, SMALL)
  const { session, skillSeq, instruction } = await guardedSession(ctx, 'control')
  const result = pruner.pruneSession(session)
  assert.equal(result.pruned.some(entry => entry.callId === 'call-skill'), true)
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), false)
  assert.equal(toolResultText(session, 'call-skill').includes(MARKER.trim()), true)
  assert.equal(result.charsRemoved > 0, true, 'the middle really was dropped from ' + instruction.length + ' chars')
})

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

test('enforce keeps the skill result intact while still pruning an ordinary result', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  const handle = wrapPruner(ctx.get('toolResultPruner'), {}, log.logger)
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
  assert.match(log.info[0], /kept 1 instruction-bearing tool result/)
  assert.match(log.info[0], /skill at seq/)
  handle.dispose()
})

test('a path-matching read result is protected while another read result is pruned', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const handle = wrapPruner(ctx.get('toolResultPruner'), { tools: ['skill'], log: false })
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
  assert.equal(handle.calls, 1)
  handle.dispose()
})

test('observe mode counts and warns but leaves the surface exactly as the pruner left it', async () => {
  const ctx = serviceContext()
  new ToolResultPruner(ctx, SMALL)
  const log = recordingLogger()
  const handle = wrapPruner(ctx.get('toolResultPruner'), { mode: 'observe' }, log.logger)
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
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false })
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
  const handle = wrapPruner(ctx.get('toolResultPruner'), { log: false })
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
  const { session, skillSeq } = await guardedSession(ctx, 'apply')
  ctx.get('toolResultPruner').pruneSession(session)
  assert.equal(toolResultText(session, 'call-skill').includes('PROHIBITED-ACTION-XYZ-SENTINEL'), true)
  handle.dispose()

  const offCtx = serviceContext()
  new ToolResultPruner(offCtx, SMALL)
  assert.equal(apply(offCtx, { mode: 'off' }), undefined)
  const offSession = await createUnpublishedSession(offCtx, { id: 'apply-off' })
  const seq = appendToolStep(offSession, 1, 'call-skill', 'skill', '{"name":"demo"}', 'Z'.repeat(100))
  offCtx.get('toolResultPruner').pruneSession(offSession)
  assert.equal(toolResultText(offSession, 'call-skill').includes(MARKER.trim()), true, 'off leaves the core pruner alone')
})

test('an object without pruneSession is refused at wrap time', () => {
  assert.throws(() => wrapPruner({}, {}), /pruner has no pruneSession/)
  assert.throws(() => wrapPruner(undefined, {}), /pruner has no pruneSession/)
})
