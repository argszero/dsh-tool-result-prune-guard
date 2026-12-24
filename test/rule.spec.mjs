import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  argumentStrings,
  createTriggerTracker,
  DEFAULTS,
  instanceOf,
  matchProtected,
  MODES,
  resolveSettings,
  UNREAD_MODES,
} from '../lib/index.js'

test('default settings protect the skill tool and SKILL.md paths', () => {
  const settings = resolveSettings()
  assert.equal(settings.mode, 'enforce')
  assert.equal(settings.unread, 'pressure')
  assert.equal(settings.log, true)
  assert.equal(settings.tools.has('skill'), true)
  assert.equal(settings.paths.some(pattern => pattern.test('/repo/.agents/skills/demo/SKILL.md')), true)
  assert.equal(settings.paths.some(pattern => pattern.test('C:\\skills\\demo\\SKILL.md')), true)
  assert.equal(settings.paths.some(pattern => pattern.test('/repo/src/SKILLS.md')), false)
  assert.equal(settings.paths.some(pattern => pattern.test('/repo/src/skill.md')), false)
  assert.equal(DEFAULTS.contentPatterns.length, 0)
  assert.deepEqual([...MODES], ['enforce', 'observe', 'off'])
  assert.deepEqual([...UNREAD_MODES], ['pressure', 'always', 'off'])
})

test('a config object may override every setting independently', () => {
  const settings = resolveSettings({
    mode: 'observe',
    unread: 'always',
    tools: ['read', 'workflow'],
    paths: ['workflows/'],
    contentPatterns: ['^# Instructions'],
    log: false,
  })
  assert.equal(settings.mode, 'observe')
  assert.equal(settings.unread, 'always')
  assert.equal(settings.log, false)
  assert.equal(settings.tools.has('skill'), false, 'a supplied tools list replaces the default')
  assert.equal(settings.tools.has('workflow'), true)
  assert.equal(settings.paths[0].test('docs/workflows/deploy.md'), true)
  assert.equal(settings.contentPatterns[0].test('# Instructions\nnever edit'), true)
  assert.equal(resolveSettings({ unread: 'off' }).unread, 'off')
})

test('invalid configuration is refused at activation', () => {
  assert.equal(resolveSettings(null).mode, 'enforce')
  assert.throws(() => resolveSettings([]), /config must be an object/)
  assert.throws(() => resolveSettings('enforce'), /config must be an object/)
  assert.throws(() => resolveSettings({ threshold: 1 }), /unknown config key "threshold"/)
  assert.throws(() => resolveSettings({ mode: 'guard' }), /mode must be one of/)
  assert.throws(() => resolveSettings({ unread: 'never' }), /unread must be one of/)
  assert.throws(() => resolveSettings({ unread: true }), /unread must be one of/)
  assert.throws(() => resolveSettings({ tools: 'skill' }), /tools must be an array/)
  assert.throws(() => resolveSettings({ tools: [''] }), /tools must be an array/)
  assert.throws(() => resolveSettings({ paths: ['('] }), /invalid regular expression/)
  assert.throws(() => resolveSettings({ contentPatterns: [42] }), /contentPatterns entries must be non-empty strings/)
  assert.throws(() => resolveSettings({ log: 'yes' }), /log must be a boolean/)
})

test('argumentStrings surfaces every string value in a tool call arguments JSON', () => {
  assert.deepEqual(argumentStrings('{"file_path":"/repo/SKILL.md","offset":1}'), ['/repo/SKILL.md'])
  assert.deepEqual(
    argumentStrings('{"paths":["a/x.md",{"deep":"b/SKILL.md"}],"count":2}'),
    ['a/x.md', 'b/SKILL.md'],
  )
  assert.deepEqual(argumentStrings('not json'), ['not json'])
  assert.deepEqual(argumentStrings(''), [])
  assert.deepEqual(argumentStrings(undefined), [])
  assert.deepEqual(argumentStrings('{"n":1,"flag":true}'), [])
})

test('matchProtected reports the first rule that matches', () => {
  const settings = resolveSettings()
  assert.equal(matchProtected({ name: 'skill', arguments: '{"name":"demo"}' }, { content: [] }, settings), 'tool')
  assert.equal(
    matchProtected({ name: 'read', arguments: '{"file_path":"/repo/SKILL.md"}' }, { content: [] }, settings),
    'path',
  )
  assert.equal(
    matchProtected({ name: 'read', arguments: '{"file_path":"/repo/main.ts"}' }, { content: [] }, settings),
    undefined,
  )
  assert.equal(matchProtected(undefined, { content: [{ type: 'text', text: '/repo/SKILL.md' }] }, settings), undefined,
    'without a tool/call neither tool nor path can match')
})

test('contentPatterns match only as a fallback over text blocks', () => {
  const settings = resolveSettings({ tools: [], paths: [], contentPatterns: ['never edit production'] })
  const message = {
    content: [
      { type: 'text', text: 'Intro\n' },
      { type: 'image', attachment: {} },
      { type: 'text', text: 'Rule: never edit production directly' },
    ],
  }
  assert.equal(matchProtected({ name: 'read', arguments: '{"file_path":"/x.md"}' }, message, settings), 'content')
  assert.equal(
    matchProtected({ name: 'read', arguments: '{}' }, { content: [{ type: 'text', text: 'nothing' }] }, settings),
    undefined,
  )
})

test('a regex with lastIndex state does not make repeated matches flap', () => {
  // Patterns compiled by resolveSettings carry no global flag, so a repeated
  // test on the same string gives the same answer every time.
  const settings = resolveSettings()
  const call = { name: 'read', arguments: '{"file_path":"/repo/SKILL.md"}' }
  assert.equal(matchProtected(call, { content: [] }, settings), 'path')
  assert.equal(matchProtected(call, { content: [] }, settings), 'path')
})

test('instanceOf walks a view chain and stops at a plain object', () => {
  const real = { pruneSession() {} }
  const inner = { [Symbol.for('cordis.original')]: real }
  const outer = { [Symbol.for('cordis.original')]: inner }
  assert.equal(instanceOf(outer), real)
  assert.equal(instanceOf(real), real)
  assert.equal(instanceOf({ name: 'x' }).name, 'x')
})

test('a trigger tracker keeps one trigger per session object and ignores non-object keys', () => {
  const tracker = createTriggerTracker()
  const a = {}
  const b = {}
  assert.equal(tracker.get(a), undefined)
  tracker.set(a, 'context-overflow')
  tracker.set(b, 'pressure')
  assert.equal(tracker.get(a), 'context-overflow')
  assert.equal(tracker.get(b), 'pressure')
  tracker.delete(a)
  assert.equal(tracker.get(a), undefined)
  assert.equal(tracker.get(b), 'pressure', 'deleting one session leaves the other')
  for (const bad of [undefined, null, 'session', 42]) {
    assert.equal(tracker.get(bad), undefined)
    tracker.set(bad, 'pressure')
    tracker.delete(bad)
  }
})
