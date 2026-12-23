import { describe, expect, mock, test, tier } from 'claude-code/testing'
import type { Engine, Plugin, TestBody } from 'claude-code/testing'
import type { CommandRunInput, ConfigSetInput, ModelForkResult, On, PromptSubmitInput, RenderPropsOf, SessionStartInput, TurnCompleteInput, TurnUsage } from 'claude-code'

import { statusIcons } from '../hooks/status-icons'
import { autoWarmFrom, fmtDuration, freshState, parseDuration, pingFloorFrom, resetForClear, seedFromResume } from '../hooks/register'

tier('user')

const MIN = 60 * 1000
const HOUR = 60 * MIN
const START = 1_000_000

const session: SessionStartInput = { surface: null, isInteractive: true, cwd: '/work' }

const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 200000, cache_creation_input_tokens: 500, model: 'claude-fable-5-1', ...over,
})

// TurnCompleteInput is a union on `reason`; the tests only drive the answered arm.
type AnsweredTurn = Exclude<TurnCompleteInput, { reason: 'refusal' }>
let turns = 0
const turn = (over: Partial<AnsweredTurn> = {}): TurnCompleteInput => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't' + ++turns, reason: 'answer', usage: usage(), ...over,
})

const run = (command: 'keepwarm' | 'cache-tax', args: string): CommandRunInput => ({
  command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
})

const prompt = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })
const themeChange = (value: string): ConfigSetInput => ({ key: 'theme', value, previous: 'dark', provider: { plugin: 'engine', tier: 'core' }, origin: { kind: 'composer' } })

type ForkAnswer = null | ModelForkResult | { read: number; write: number; out?: number; input?: number }

// The world beneath the mod: its store, the engine's answers, and a fork that
// replies from a script so each test decides what the cache looked like.
function world(on: On, forkAnswers: ForkAnswer[], opts: { store?: Map<string, unknown>; commands?: string[]; live?: { tokens?: number }; startedAt?: () => number; sid?: string | (() => string); model?: string | (() => string); version?: { version: string; builtAt?: string }; modelGate?: () => Promise<void>; usageGate?: () => Promise<void>; stepGate?: () => Promise<void>; compactGate?: () => Promise<void>; compactSkip?: string; bandText?: string; theme?: { value: string }; noColor?: boolean; denyTheme?: boolean; writtenTheme?: string; gate?: () => Promise<void>; steps?: TurnUsage[]; storeGate?: (op: 'get' | 'set' | 'delete', key: string) => Promise<void> } = {}) {
  if (opts.store) {
    const store = opts.store
    // A read takes its value first and is delivered after the gate, as a reply can arrive late.
    on('store.get', async ($, e) => { const value = store.get(e.key); await opts.storeGate?.('get', e.key); return { value } })
    on('store.set', async ($, e) => { await opts.storeGate?.('set', e.key); store.set(e.key, e.value); return { value: undefined } })
    on('store.delete', async ($, e) => { await opts.storeGate?.('delete', e.key); store.delete(e.key); return { value: undefined } })
    on('store.keys', () => ({ value: [...store.keys()] }))
  } else mock.store(on, {})
  const reads = { theme: 0, env: 0 }
  on('env.get', ($, e) => { reads.env++; return { value: e.name === 'NO_COLOR' && opts.noColor ? '1' : undefined } })
  on('config.list', () => {
    reads.theme++
    return { value: [{ key: 'theme', label: 'Theme', kind: 'choice', value: opts.theme?.value ?? 'dark', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }] }
  })
  on('config.set', ($, e) => opts.denyTheme ? { deny: 'theme locked' } : { value: opts.writtenTheme ?? e.value })
  const forks: number[] = []
  const status: Array<string | undefined> = []
  const logs: string[] = []
  const entered: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.end', ($, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: typeof opts.sid === 'function' ? opts.sid() : opts.sid ?? 'S1' }))
  on('session.version', () => ({ value: opts.version ?? { version: '1.2.3', builtAt: 'test-build' } }))
  on('session.model', async () => { await opts.modelGate?.(); return { value: (typeof opts.model === 'function' ? opts.model() : opts.model) ?? 'claude-fable-5-1' } })
  on('session.usage', async () => { await opts.usageGate?.(); return { value: { startedAt: opts.startedAt?.() ?? START, context: { window: 1000000, tokens: opts.live?.tokens }, rateLimits: [] } } })
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: (opts.commands ?? []).map(name => ({ name, description: '', source: 'plugin' as const })) }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('turn.step', async function* ($, e) {
    const u = opts.steps?.shift() ?? null
    await opts.stepGate?.()
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage: u }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: u }
  })
  on('prompt.submit', ($, e) => { entered.push(e.text); return { text: e.text } })
  on('session.compact', async ($, e) => {
    await opts.compactGate?.()
    return opts.compactSkip === undefined ? { messages: e.messages } : { skip: opts.compactSkip }
  })
  on('classic.SessionStart', () => ({}))
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: [opts.bandText ?? ''] }))
  on('model.fork', async () => {
    forks.push(forks.length)
    if (opts.gate) await opts.gate()
    const a = forkAnswers.shift()
    // Older Claude Code releases returned null instead of a failure object.
    if (a === null || a === undefined) return { value: null as unknown as ModelForkResult }
    if ('isAnswered' in a) return { value: a }
    const value: ModelForkResult = { isAnswered: true, text: 'warm', usage: { input_tokens: a.input ?? 2, output_tokens: a.out ?? 1, cache_read_input_tokens: a.read, cache_creation_input_tokens: a.write } }
    return { value }
  })
  return { forks, status, logs, entered, reads }
}

const warm: ForkAnswer = { read: 200000, write: 0 }

describe('warm pings across a restart', () => {
  const record = { at: START + 50 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build' }
  const resume = { session_id: 'S1', source: 'resume' as const, seconds_since_last_response: 62 * 60, context_tokens: 52000, prompt_cache_likely_expired: true }

  test('only an answered warm ping records the cache clock, model and build', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [warm, { read: 0, write: 52000 }], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(store.get('warm:S1')).toEqual(record)
    await clock.advance(50 * MIN)
    expect(store.has('warm:S1')).toBe(false)
  })

  test('the first returning message at minute 62 uses the confirmed warm ping', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left')
    expect(w.logs).toEqual([])
    expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 51885, cache_creation_input_tokens: 1816 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('0 cold writes paid')
    expect(store.get('deadline:S1')).toBe(START + 3 * HOUR)
  })

  test('switching models after resume restores the guard on the first send', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    let model = record.model
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    world(on, [], { store, model: () => model })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left')
    model += '[1m]'
    expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold/)
    expect(store.get('acked:S1')).toBe(START)
  })

  test('the CLI can deliver the classic resume before session.start', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    const w = world(on, [], { store })
    await $.classic.SessionStart(resume)
    await $.session.start(session)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left')
    expect(w.logs).toEqual([])
  })

  test('a delayed response timestamp still matches the same real turn', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    world(on, [], { store: new Map<string, unknown>([['warm:S1', { ...record, responseAt: START + 1500 }], ['deadline:S1', START + 3 * HOUR]]) })
    await $.classic.SessionStart(resume)
    await $.session.start(session)
    expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
  })

  test('a slow receipt read cannot postpone the cold guard or override off', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const entered = latch(), release = latch()
    const store = new Map<string, unknown>([['warm:S1', record], ['deadline:S1', START + 3 * HOUR]])
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'get' && key === 'warm:S1') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    const resuming = $.classic.SessionStart(resume)
    await entered.wait
    await $.command.run(run('keepwarm', 'off'))
    const send = await $.prompt.submit(prompt('continue'))
    release.open()
    await resuming
    expect(send.drop).toMatch(/went cold/)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('COLD')
  })

  test('compaction completes while its optional store deletion is blocked or fails', async ($, on) => {
    mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    world(on, [], { store: new Map(), storeGate: async (op, key) => {
      if (op === 'delete' && key === 'warm:S1') {
        entered.open()
        await release.wait
        throw new Error('receipt store unavailable')
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    const compact = $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await entered.wait
    await compact
    release.open()
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('reset by compaction')
  })

  for (const event of ['clear', 'compaction'] as const) {
    test(`a receipt write that finishes during ${event} cannot restore the old ping`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      const entered = latch(), release = latch()
      world(on, [warm], { store, storeGate: async (op, key) => {
        if (op === 'set' && key === 'warm:S1') {
          entered.open()
          await release.wait
        }
      } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      const ping = clock.advance(50 * MIN)
      await entered.wait
      const change = event === 'clear' ? $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
        : $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
      // Observe the invalidation while the old write is still held.
      const invalidated = event === 'clear' ? /keepwarm is off/ : /after compaction/
      let status = ''
      for (let n = 0; n < 20 && !invalidated.test(status); n++) status = (await $.command.run(run('keepwarm', 'status'))).text ?? ''
      release.open()
      await Promise.all([change, ping])
      expect(status).toMatch(invalidated)
      expect(store.has('warm:S1')).toBe(false)
    })
  }

  for (const [reason, value] of [
    ['different model', { ...record, model: 'claude-fable-5-1[1m]' }],
    ['different build', { ...record, build: '1.2.3@other' }],
    ['different last turn', { ...record, responseAt: START - MIN }],
    ['future ping', { ...record, at: START + 63 * MIN }],
    ['expired ping', { ...record, at: START + MIN }],
    ['incomplete receipt', { at: record.at }],
  ] as const) {
    test(`resume ignores a receipt with ${reason}`, async ($, on) => {
      mock.clock(on, { now: START + 62 * MIN })
      const store = new Map<string, unknown>([['warm:S1', value], ['deadline:S1', START + 3 * HOUR]])
      const w = world(on, [], { store })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs.at(-1)).toMatch(/^resuming cold/)
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold/)
    })
  }
})

function latch() {
  let open = () => {}
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

// The window is still in the store, but Claude Code was closed for longer than the cache lives: nothing could ping.
describe('a restart that cut warming off', () => {
  const AWAY = 4 * HOUR + 27 * MIN
  const record = { at: START + 50 * MIN, responseAt: START, model: 'claude-fable-5-1', build: '1.2.3@test-build' }
  const resume = { session_id: 'S1', source: 'resume' as const, seconds_since_last_response: AWAY / 1000, context_tokens: 200000, prompt_cache_likely_expired: true }
  const price = 'The first message re-writes 200,000 tokens, about $4.00'
  const hint = '/clear and paste a summary if you only need the conclusions.'
  const closed = 'and none could be sent while Claude Code was closed, so the cache went cold.'
  const pinged = `resuming cold: keepwarm's last ping went out 3h37m ago ${closed} ${price}, and pings start again after it. ${hint}`
  const unpinged = `resuming cold: no keepwarm ping is on record since the last response 4h27m ago ${closed} ${price}, and pings start again after it. ${hint}`
  const plain = `resuming cold. ${price}. ${hint}`
  const cutRow = 'keepwarm 1h33m left · warming was cut off by a restart, first ping 50m after the next turn · 200k tokens · 1h rewrite up to $4.00'
  const restoredStore = (ping?: unknown) => new Map<string, unknown>([['deadline:S1', START + 6 * HOUR], ...(ping ? [['warm:S1', ping] as const] : [])])

  for (const [name, ping] of [
    ['this build', record],
    ['the build before an update', { ...record, build: '1.2.2@older-build' }],
  ] as const) {
    test(`a resume into a restored window says when the last ping of ${name} went out, in place of the plain line`, async ($, on) => {
      const clock = mock.clock(on, { now: START + AWAY })
      const w = world(on, [], { store: restoredStore(ping) })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs).toEqual([pinged])
      expect(w.status.at(-1)).toBe(cutRow)
      const card = (await $.command.run(run('cache-tax', ''))).text
      expect(card).toMatch(/state       COLD, last request 4h27m ago/)
      expect(card).toMatch(/keepwarm    on, 1h33m left · warming was cut off by a restart, first ping 50m after the next turn/)
      // The note explains the loss and removes none of it: the guard still asks, and nothing is forked before a turn.
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold 3h27m ago/)
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(0)
      expect(w.logs.filter(l => /nothing to fork/.test(l))).toEqual([])
    })
  }

  for (const [name, ping] of [
    ['no ping on record', undefined],
    ['only the ping of an earlier turn on record', { ...record, at: START - 70 * MIN, responseAt: START - 2 * HOUR }],
    ['a record with no response time', { at: record.at }],
  ] as const) {
    test(`with ${name}, the line says none went out since the last response`, async ($, on) => {
      mock.clock(on, { now: START + AWAY })
      const w = world(on, [], { store: restoredStore(ping) })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs).toEqual([unpinged])
      expect(w.status.at(-1)).toBe(cutRow)
    })
  }

  test('a context under the guard size gets the line without a price', async ($, on) => {
    mock.clock(on, { now: START + AWAY })
    const w = world(on, [], { store: restoredStore() })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, context_tokens: 20000 })
    expect(w.logs).toEqual([`resuming cold: no keepwarm ping is on record since the last response 4h27m ago ${closed} Pings start again after your next message.`])
    expect(w.status.at(-1)).toMatch(/· warming was cut off by a restart, first ping 50m after the next turn/)
  })

  test('the classic resume ahead of session.start finds the window in the store, and the row says so once it is restored', async ($, on) => {
    mock.clock(on, { now: START + AWAY })
    const w = world(on, [], { store: restoredStore(record) })
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([pinged])
    await $.session.start(session)
    expect(w.status.at(-1)).toBe(cutRow)
    expect(w.logs.length).toBe(1)
  })

  test('the row above the prompt carries the note beside the cold state', async ($, on) => {
    mock.clock(on, { now: START + AWAY })
    world(on, [], { store: restoredStore(record) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.classic.SessionStart(resume)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.text).toBe('cold')
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/cold · keepwarm 1h33m left · warming was cut off by a restart, first ping 50m after the next turn/)
  })

  for (const [name, entries] of [
    ['no window in the store', []],
    ['a window that ended while Claude Code was closed', [['deadline:S1', START + 2 * HOUR]]],
    ['always on and the old window ended', [['always', true], ['deadline:S1', START + 2 * HOUR]]],
  ] as const) {
    test(`with ${name}, nothing was cut off and the plain line stands`, async ($, on) => {
      mock.clock(on, { now: START + AWAY })
      const w = world(on, [], { store: new Map<string, unknown>(entries) })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs).toEqual([plain])
      expect(w.status.filter(text => /cut off/.test(text ?? ''))).toEqual([])
    })
  }

  test('a ping on record inside the hour for another model is no restart cut-off', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const w = world(on, [], { store: restoredStore({ ...record, model: 'claude-fable-5-1[1m]' }) })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, seconds_since_last_response: 62 * 60 })
    expect(w.logs).toEqual([plain])
    expect(w.status.at(-1)).toMatch(/· cold now, first ping 50m after the next turn/)
  })

  test('a restart inside the hour keeps the nothing-to-fork line, and the cold row after it is the plain one', async ($, on) => {
    const clock = mock.clock(on, { now: START + 40 * MIN })
    const w = world(on, [{ isAnswered: false, reason: 'nothing-to-fork' }], { store: restoredStore() })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, seconds_since_last_response: 40 * 60, prompt_cache_likely_expired: false })
    expect(w.logs).toEqual([])
    await clock.advance(10 * MIN)
    expect(w.logs.length).toBe(1)
    expect(w.logs[0]).toMatch(/nothing to fork yet/)
    await clock.advance(HOUR)
    expect(w.logs.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/· cold now, first ping 50m after the next turn/)
  })

  for (const stepped of [true, false]) {
    test(`the first turn back ${stepped ? 'clears the note at its request' : 'on a host that raises no step clears the note at its end'}, and the next cold stretch is plain cold`, async ($, on) => {
      const clock = mock.clock(on, { now: START + AWAY })
      const w = world(on, [{ isAnswered: false, reason: 'nothing-to-fork' }], { store: restoredStore(record) })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.status.at(-1)).toBe(cutRow)
      if (stepped) for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
      await $.turn.complete(turn({ turnId: 'back' }))
      expect(w.status.at(-1)).toMatch(/left · ping in 50m · /)
      // No ping lands, so an hour on the cache is cold again, this time with Claude Code open all along.
      await clock.advance(61 * MIN)
      expect(w.forks.length).toBe(1)
      expect(w.status.at(-1)).toMatch(/· cold now, first ping 50m after the next turn/)
    })
  }

  test('/keepwarm off drops the note, and a window armed afterwards is plain cold', async ($, on) => {
    mock.clock(on, { now: START + AWAY })
    const w = world(on, [], { store: restoredStore(record) })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect(w.status.at(-1)).toBe(cutRow)
    await $.command.run(run('keepwarm', 'off'))
    expect(w.status.at(-1)).toBe(undefined)
    await $.command.run(run('keepwarm', '3h'))
    expect(w.status.at(-1)).toBe('keepwarm 3h00m left · cold now, first ping 50m after the next turn · 200k tokens · 1h rewrite up to $4.00')
  })

  test('an in-process resume afterwards starts from the plain line, whatever window it carries', async ($, on) => {
    const clock = mock.clock(on, { now: START + AWAY })
    let sid = 'S1'
    const w = world(on, [], { store: restoredStore(record), sid: () => sid })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([pinged])
    await clock.advance(10 * MIN)
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ ...resume, session_id: 'S2', seconds_since_last_response: 7200 })
    expect(w.logs).toEqual([pinged, plain])
    expect(w.status.at(-1)).toBe('keepwarm 1h23m left · cold now, first ping 50m after the next turn · 200k tokens · 1h rewrite up to $4.00')
  })

  test('a classic resume that arrives after the first request back finds nothing restored', async ($, on) => {
    mock.clock(on, { now: START + AWAY })
    const w = world(on, [], { store: restoredStore(record) })
    await $.session.start(session)
    for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([plain])
    expect(w.status.filter(text => /cut off/.test(text ?? ''))).toEqual([])
  })

  test('/clear and an in-process resume reset what the restart left', () => {
    const s = freshState()
    expect(s.restored).toBe(null)
    s.restored = true
    s.cutOff = true
    resetForClear(s)
    expect(s.restored).toBe(false)
    expect(s.cutOff).toBe(false)
  })

  for (const event of ['off', 'clear'] as const) {
    test(`${event === 'off' ? 'a /keepwarm off' : 'a /clear'} while the resume is still reading the store leaves no line and no note`, async ($, on) => {
      mock.clock(on, { now: START + AWAY })
      const entered = latch(), release = latch()
      const w = world(on, [], { store: restoredStore(record), storeGate: async (op, key) => {
        if (op === 'get' && key === 'warm:S1') { entered.open(); await release.wait }
      } })
      await $.session.start(session)
      const resuming = $.classic.SessionStart(resume)
      await entered.wait
      if (event === 'off') await $.command.run(run('keepwarm', 'off'))
      else await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      release.open()
      await resuming
      expect(w.logs).toEqual([])
      if (event === 'clear') {
        expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
        return
      }
      // The clock the resume seeded stays: the guard still asks, and a window armed now is cold, not cut off.
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold 3h27m ago/)
      await $.command.run(run('keepwarm', '3h'))
      expect(w.status.at(-1)).toMatch(/· cold now, first ping 50m after the next turn/)
    })
  }
})

// The record names the build that sent the ping. Across an update it vouches for the cache only once that very pair of
// builds has been seen to keep the request prefix, which the first response after such a resume shows.
describe('a warm ping across a Claude Code update', () => {
  const OLDER = '1.2.2@older-build'
  const THIS = '1.2.3@test-build'
  const record = { at: START + 50 * MIN, responseAt: START, model: 'claude-fable-5-1', build: OLDER }
  const resume = { session_id: 'S1', source: 'resume' as const, seconds_since_last_response: 62 * 60, context_tokens: 200000, prompt_cache_likely_expired: true }
  const price = 'The first message re-writes 200,000 tokens, about $4.00'
  const hint = '/clear and paste a summary if you only need the conclusions.'
  const hedged = `resuming cold. ${price}. A keepwarm ping went out 12m ago under another Claude Code build, so the cache may still be warm if the update left the request prefix unchanged, and this estimate may be too high. ${hint}`
  const kept = usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 500 })
  const broke = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
  const stored = (pairs?: unknown, ping: unknown = record) => new Map<string, unknown>([['warm:S1', ping], ['deadline:S1', START + 3 * HOUR], ...(pairs === undefined ? [] : [['carried', pairs] as const])])
  // The first request back and its turn; a refused send is sent again, as a person would.
  const back = async ($: Parameters<TestBody>[0], u: TurnUsage) => {
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.turn.complete(turn({ turnId: 'back', usage: u }))
  }

  test('with nothing seen of the pair the guard still asks, and the one resume line says the estimate may be too high', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([hedged])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       COLD, last request 1h02m ago/)
    expect(w.status.at(-1)).toMatch(/· cold now, first ping 50m after the next turn/)
    expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold 2m ago/)
    expect(store.has('carried')).toBe(false)
  })

  test('a first response that reads the context from the cache records the pair', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored()
    const w = world(on, [], { store, steps: [kept] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await back($, kept)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
    expect(w.logs.at(-1)).toMatch(/^No cold rewrite was detected in the reported usage/)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('0 cold writes paid')
  })

  test('a pair seen to keep the prefix restores the ping across the update, with no line and no question', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    let writes = 0
    const store = stored([[OLDER, THIS]])
    const w = world(on, [], { store, steps: [kept], storeGate: async (op, key) => { if (op !== 'get' && key === 'carried') writes++ } })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('warm, 48m left (estimated from the last warm ping before restart)')
    expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
    await back($, kept)
    // The store already says what this response showed.
    expect(writes).toBe(0)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('only this very pair counts: the builds the other way round, or either with another, are nothing seen', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const w = world(on, [], { store: stored([[THIS, OLDER], [OLDER, '1.2.4@newer-build'], ['1.2.1@oldest-build', THIS]]) })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([hedged])
    expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold 2m ago/)
  })

  for (const [name, pairs] of [
    ['a word', 'yes'],
    ['a pair of one', [[OLDER]]],
    ['a record', { [OLDER]: THIS }],
  ] as const) {
    test(`${name} stored where the pairs belong is nothing seen`, async ($, on) => {
      mock.clock(on, { now: START + 62 * MIN })
      const w = world(on, [], { store: stored(pairs) })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs).toEqual([hedged])
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold 2m ago/)
    })
  }

  test('a pair relied on goes when the first response re-writes the context, and the cold write is scored', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const other = ['1.2.0@a', '1.2.1@b']
    const store = stored([[OLDER, THIS], other])
    const w = world(on, [], { store, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
    await back($, broke)
    expect(store.get('carried')).toEqual([other])
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
  })

  test('the last pair to go takes the stored list with it', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored([[OLDER, THIS]])
    world(on, [], { store, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await back($, broke)
    expect(store.has('carried')).toBe(false)
  })

  for (const [name, u] of [
    ['re-writes the context', broke],
    ['reads under half of it and writes nothing', usage({ cache_read_input_tokens: 60000, cache_creation_input_tokens: 0 })],
    ['reports no cache tokens', usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })],
  ] as const) {
    test(`a first response that ${name} records no pair`, async ($, on) => {
      mock.clock(on, { now: START + 62 * MIN })
      const store = stored()
      world(on, [], { store, steps: [u] })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      await back($, u)
      expect(store.has('carried')).toBe(false)
    })
  }

  for (const relied of [false, true]) {
    test(`a first request after the other build's ping is an hour old proves nothing${relied ? ' against a pair relied on' : ''}`, async ($, on) => {
      const clock = mock.clock(on, { now: START + 62 * MIN })
      const store = stored(relied ? [[OLDER, THIS]] : undefined)
      const u = relied ? broke : kept
      world(on, [], { store, steps: [u] })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      await clock.advance(49 * MIN)
      await back($, u)
      expect(store.get('carried')).toEqual(relied ? [[OLDER, THIS]] : undefined)
    })
  }

  test('only the first request back is read: a later one that re-writes the context leaves the pair relied on', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored([[OLDER, THIS]])
    world(on, [], { store, steps: [kept, broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await back($, kept)
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 5 })) void c
    await $.turn.complete(turn({ turnId: 'next', usage: broke }))
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a host that raises no step gives no per-request receipt, so nothing is recorded', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored()
    world(on, [], { store, steps: [kept] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await $.turn.complete(turn({ usage: kept }))
    // The next turn's request is not the first one back, however warm it reads.
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 5 })) void c
    expect(store.has('carried')).toBe(false)
  })

  test('the list keeps the eight pairs seen last', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const older = Array.from({ length: 8 }, (_, n) => [`1.1.${n}@a`, `1.1.${n + 1}@a`])
    const store = stored(older)
    world(on, [], { store, steps: [kept] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await back($, kept)
    expect(store.get('carried')).toEqual([...older.slice(1), [OLDER, THIS]])
  })

  test('a host that calls the cache expired inside the hour keeps its own line, not the one about another build', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    const w = world(on, [], { store: stored(undefined, { ...record, at: START + 30 * MIN }) })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, seconds_since_last_response: 40 * 60 })
    expect(w.logs).toEqual([`resuming cold. ${price}. ${hint}`])
  })

  test('/clear takes the pair off trial: the next conversation\'s first request proves nothing', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    let sid = 'S1'
    const store = stored()
    // The new conversation's prefix is read from the cache, as a shared system prompt can be.
    const fresh = usage({ cache_read_input_tokens: 20000, cache_creation_input_tokens: 0 })
    world(on, [], { store, sid: () => sid, live: { tokens: 20000 }, steps: [fresh] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    for await (const c of $.turn.step({ turnId: 'new', index: 0, model: 'claude-fable-5-1', messageCount: 1 })) void c
    await $.turn.complete(turn({ turnId: 'new', usage: fresh }))
    expect(store.has('carried')).toBe(false)
  })

  test('a ping for another model is not on trial, whatever the builds', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored([[OLDER, THIS]], { ...record, model: 'claude-fable-5-1[1m]' })
    const w = world(on, [], { store, steps: [kept] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    expect(w.logs).toEqual([`resuming cold. ${price}. ${hint}`])
    await back($, kept)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a model switched before the first send takes the pair off trial: the re-write is the model\'s', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    let model = record.model
    const store = stored([[OLDER, THIS]])
    world(on, [], { store, model: () => model, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    model += '[1m]'
    expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold/)
    await back($, broke)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a slash command that starts the first turn after a model switch settles nothing either', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    let model = record.model
    const store = stored([[OLDER, THIS]])
    world(on, [], { store, model: () => model, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    model += '[1m]'
    expect((await $.prompt.submit(prompt('/review'))).drop).toBe(undefined)
    for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1[1m]', messageCount: 3 })) void c
    await $.turn.complete(turn({ turnId: 'back', usage: broke }))
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a restart inside the hour puts the pair on trial without a line, and a warm first response records it', async ($, on) => {
    mock.clock(on, { now: START + 55 * MIN })
    const store = stored()
    const w = world(on, [], { store, steps: [kept] })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, seconds_since_last_response: 55 * 60, prompt_cache_likely_expired: false })
    expect(w.logs).toEqual([])
    await back($, kept)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  for (const op of ['get', 'set'] as const) {
    test(`a failed ${op === 'get' ? 'read' : 'write'} of the pairs breaks neither the guard nor the turn`, async ($, on) => {
      const clock = mock.clock(on, { now: START + 62 * MIN })
      const store = stored()
      const w = world(on, [warm], { store, steps: [kept], storeGate: async (o, key) => {
        if (o === op && key === 'carried') throw new Error('pairs unavailable')
      } })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs).toEqual([hedged])
      expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/went cold 2m ago/)
      await back($, kept)
      expect(store.has('carried')).toBe(false)
      // Warming goes on from the turn as ever.
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
    })
  }

  for (const event of ['off', 'clear'] as const) {
    test(`${event === 'off' ? 'a /keepwarm off' : 'a /clear'} while the pairs are still being read restores nothing, and a send meanwhile is guarded`, async ($, on) => {
      mock.clock(on, { now: START + 62 * MIN })
      const entered = latch(), release = latch()
      const store = stored([[OLDER, THIS]])
      const w = world(on, [], { store, steps: [broke], storeGate: async (op, key) => {
        if (op === 'get' && key === 'carried') { entered.open(); await release.wait }
      } })
      await $.session.start(session)
      const resuming = $.classic.SessionStart(resume)
      await entered.wait
      // The guard was seeded from the real response before the read began.
      const send = await $.prompt.submit(prompt('continue'))
      if (event === 'off') await $.command.run(run('keepwarm', 'off'))
      else await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      release.open()
      await resuming
      expect(send.drop).toMatch(/went cold 2m ago/)
      expect(w.logs).toEqual([])
      const card = (await $.command.run(run('cache-tax', ''))).text
      expect(card).toMatch(event === 'off' ? /state       COLD, last request 1h02m ago/ : /state       no request yet this session/)
      // Nothing was relied on, so a re-write on the next request takes no pair away.
      for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
      expect(store.get('carried')).toEqual([[OLDER, THIS]])
    })
  }

  test('the first step back returns while the pairs are still being read, and the pair is stored behind it', async ($, on) => {
    mock.clock(on, { now: START + 62 * MIN })
    const store = stored()
    const entered = latch(), release = latch()
    let held = false
    world(on, [], { store, steps: [kept], storeGate: async (op, key) => {
      if (held && op === 'get' && key === 'carried') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    held = true
    let done = false
    const stepping = (async () => {
      for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
      done = true
    })()
    await entered.wait
    for (let i = 0; i < 200 && !done; i++) await Promise.resolve()
    expect(done).toBe(true)
    expect(store.has('carried')).toBe(false)
    release.open()
    await stepping
    await $.turn.complete(turn({ turnId: 'back', usage: kept }))
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })
})

describe('the last request across a Claude Code update', () => {
  const OLDER = '1.2.2@older-build'
  const THIS = '1.2.3@test-build'
  const kept = usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 500 })
  const broke = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
  const other = ['1.2.0@a', '1.2.1@b']
  // The older build's last request went out two minutes before the response it answered with, at START; an update
  // closed Claude Code before any ping, and the conversation is resumed forty minutes after that response.
  const sent = { at: START - 2 * MIN, responseAt: START, cached: 200000, build: OLDER }
  const resume = { session_id: 'S1', source: 'resume' as const, seconds_since_last_response: 40 * 60, context_tokens: 200000, prompt_cache_likely_expired: false }
  // The first request back and its turn; a refused send is sent again, as a person would.
  const back = async ($: Parameters<TestBody>[0], u: TurnUsage) => {
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.turn.complete(turn({ turnId: 'back', usage: u }))
  }

  test('a turn stores which build sent its last main request, when, and what that request left cached', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const agent = usage({ cache_read_input_tokens: 9000, cache_creation_input_tokens: 100 })
    world(on, [], { store, version: { version: '1.2.2', builtAt: 'older-build' }, steps: [usage({ cache_read_input_tokens: 150000 }), kept, agent], stepGate: () => clock.advance(MIN) })
    await $.session.start(session)
    expect((await $.prompt.submit(prompt('go'))).drop).toBe(undefined)
    for await (const c of $.turn.step({ turnId: 't', index: 0, model: 'claude-fable-5-1', messageCount: 1 })) void c
    for await (const c of $.turn.step({ turnId: 't', index: 1, model: 'claude-fable-5-1', messageCount: 3 })) void c
    // A subagent's request is not the conversation's.
    for await (const c of $.turn.step({ turnId: 't', index: 0, agentId: 'a1', model: 'claude-fable-5-1', messageCount: 1 })) void c
    await $.turn.complete(turn({ turnId: 't', usage: kept }))
    expect(store.get('built:S1')).toEqual({ at: START + MIN, responseAt: START + 3 * MIN, cached: 200500, build: OLDER })
  })

  for (const [name, entries] of [
    ['no warm ping on record', []],
    ['a warm ping of an earlier break on record', [['warm:S1', { at: START - 70 * MIN, responseAt: START - 2 * HOUR, model: 'claude-fable-5-1', build: OLDER }]]],
  ] as const) {
    test(`with ${name}, a return inside the hour under a new build that reads what the last request cached records the pair`, async ($, on) => {
      mock.clock(on, { now: START + 40 * MIN })
      const store = new Map<string, unknown>([['deadline:S1', START + 3 * HOUR], ['built:S1', sent], ...entries])
      const w = world(on, [], { store, steps: [kept] })
      await $.session.start(session)
      await $.classic.SessionStart(resume)
      expect(w.logs).toEqual([])
      expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
      await back($, kept)
      expect(store.get('carried')).toEqual([[OLDER, THIS]])
      expect(store.get('built:S1')).toEqual({ at: START + 40 * MIN, responseAt: START + 40 * MIN, cached: 200500, build: THIS })
    })
  }

  test('a return inside the hour that re-writes what the last request cached takes the pair off the list', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    const store = new Map<string, unknown>([['built:S1', sent], ['carried', [[OLDER, THIS], other]]])
    world(on, [], { store, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await back($, broke)
    expect(store.get('carried')).toEqual([other])
  })

  test('a ping of the older build goes on trial ahead of the last request: inside the hour itself, it settles a pair the request no longer can', async ($, on) => {
    // The ping at minute 50 is twenty minutes old at the return; the request behind the response, seventy-two.
    mock.clock(on, { now: START + 70 * MIN })
    const store = new Map<string, unknown>([
      ['deadline:S1', START + 3 * HOUR],
      ['warm:S1', { at: START + 50 * MIN, responseAt: START, model: 'claude-fable-5-1', build: OLDER }],
      ['built:S1', sent],
    ])
    world(on, [], { store, steps: [kept] })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, seconds_since_last_response: 70 * 60, prompt_cache_likely_expired: true })
    await back($, kept)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a pair the list already holds is not written again when the return reads the cache', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    let writes = 0
    const store = new Map<string, unknown>([['built:S1', sent], ['carried', [[OLDER, THIS]]]])
    world(on, [], { store, steps: [kept], storeGate: async (op, key) => { if (op !== 'get' && key === 'carried') writes++ } })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    await back($, kept)
    expect(writes).toBe(0)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  for (const [name, record, wait] of [
    ['the record of an earlier response', { ...sent, at: START - 12 * MIN, responseAt: START - 10 * MIN }, 0],
    ['a record of this very build', { ...sent, build: THIS }, 0],
    ['a last request more than an hour before the return', { ...sent, at: START - 25 * MIN }, 0],
    ['a first request back after the hour has passed', sent, 25 * MIN],
    ['a record with nothing cached', { ...sent, cached: 0 }, 0],
    ['a record sent after its own response', { ...sent, at: START + MIN }, 0],
    ['a record without its build', { at: sent.at, responseAt: sent.responseAt, cached: sent.cached }, 0],
    ['a word', 'yes', 0],
  ] as const) {
    for (const held of [true, false]) {
      test(`${name} settles nothing: ${held ? 'a pair held stays through a re-write' : 'a read of the cache stores no pair'}`, async ($, on) => {
        const clock = mock.clock(on, { now: START + 40 * MIN })
        const store = new Map<string, unknown>([['built:S1', record], ...(held ? [['carried', [[OLDER, THIS]]] as const] : [])])
        const u = held ? broke : kept
        world(on, [], { store, steps: [u] })
        await $.session.start(session)
        await $.classic.SessionStart(resume)
        if (wait) await clock.advance(wait)
        await back($, u)
        expect(store.get('carried')).toEqual(held ? [[OLDER, THIS]] : undefined)
      })
    }
  }

  test('what the last request cached is the measure, not the resumed context: a long last answer is no re-write', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    // The resumed context counts the last answer's 30,000 tokens, which that request could not have cached.
    const store = new Map<string, unknown>([['built:S1', sent]])
    const u = usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 31000 })
    world(on, [], { store, steps: [u] })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, context_tokens: 230000 })
    await back($, u)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a resume that names another model puts nothing on trial, even for a first turn a slash command starts', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    const store = new Map<string, unknown>([['built:S1', sent], ['carried', [[OLDER, THIS]]]])
    world(on, [], { store, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart({ ...resume, model: 'claude-opus-5-5' })
    expect((await $.prompt.submit(prompt('/review'))).drop).toBe(undefined)
    for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.turn.complete(turn({ turnId: 'back', usage: broke }))
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a model switched before the first send back puts nothing on trial: its re-write is the model\'s doing', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    let model = 'claude-fable-5-1'
    const store = new Map<string, unknown>([['built:S1', sent], ['carried', [[OLDER, THIS]]]])
    world(on, [], { store, model: () => model, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    model = 'claude-opus-5-5'
    await back($, broke)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a model switched before a slash command that starts the first turn back puts nothing on trial either', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    let model = 'claude-fable-5-1'
    const store = new Map<string, unknown>([['built:S1', sent], ['carried', [[OLDER, THIS]]]])
    world(on, [], { store, model: () => model, steps: [broke] })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    model = 'claude-opus-5-5'
    expect((await $.prompt.submit(prompt('/review'))).drop).toBe(undefined)
    for await (const c of $.turn.step({ turnId: 'back', index: 0, model: 'claude-opus-5-5', messageCount: 3 })) void c
    await $.turn.complete(turn({ turnId: 'back', usage: broke }))
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
  })

  test('a model lookup that fails at the first step back settles nothing, and the step goes on', async ($, on) => {
    mock.clock(on, { now: START + 40 * MIN })
    let failing = false
    const store = new Map<string, unknown>([['built:S1', sent], ['carried', [[OLDER, THIS]]]])
    world(on, [], { store, steps: [broke], modelGate: async () => { if (failing) throw new Error('model down') } })
    await $.session.start(session)
    await $.classic.SessionStart(resume)
    failing = true
    await back($, broke)
    expect(store.get('carried')).toEqual([[OLDER, THIS]])
    expect(store.get('built:S1')).toEqual({ at: START + 40 * MIN, responseAt: START + 40 * MIN, cached: 200000, build: THIS })
  })

  for (const [name, end] of [
    ['/clear', async ($: Parameters<TestBody>[0]) => {
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      await $.classic.SessionStart({ source: 'clear' })
    }],
    ['an in-process resume', async ($: Parameters<TestBody>[0]) => {
      await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S2' } })
    }],
    ['a compaction', async ($: Parameters<TestBody>[0]) => {
      await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    }],
  ] as const) {
    test(`${name} forgets the last request: the cache holds another prefix now`, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      world(on, [], { store, steps: [kept] })
      await $.session.start(session)
      for await (const c of $.turn.step({ turnId: 't', index: 0, model: 'claude-fable-5-1', messageCount: 1 })) void c
      await $.turn.complete(turn({ turnId: 't', usage: kept }))
      expect(store.has('built:S1')).toBe(true)
      await end($)
      expect(store.has('built:S1')).toBe(false)
    })
  }

  test('at start, every other session\'s last request an hour old goes, unreadable ones too, and nothing waits on it', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([
      ['built:old', { ...sent, at: START - HOUR }],
      ['built:fresh', { ...sent, at: START - HOUR + MIN }],
      ['built:junk', 'yes'],
      ['built:S1', { ...sent, at: START - 3 * HOUR }],
      ['deadline:other', START - MIN],
    ])
    const release = latch()
    world(on, [], { store, storeGate: async (op, key) => { if (op === 'get' && key === 'built:old') await release.wait } })
    await $.session.start(session)
    expect(store.has('built:old')).toBe(true)
    release.open()
    for (let i = 0; i < 200 && store.has('built:old'); i++) await Promise.resolve()
    expect([...store.keys()].sort()).toEqual(['built:S1', 'built:fresh', 'deadline:other'])
  })
})

describe('overlapping keepwarm settings', () => {
  test('a turn finishing while off is being saved cannot re-enable always', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const entered = latch(), release = latch()
    world(on, [], { store, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'always') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    const off = $.command.run(run('keepwarm', 'off'))
    await entered.wait
    await $.turn.complete(turn())
    release.open()
    await off
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })
  for (const scenario of ['off then arm', 'arm then clear', 'always then off'] as const) {
    test(scenario, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      const entered = latch(), release = latch(), competing = latch()
      let hold = false
      let watchSecond = false
      world(on, [], { store, storeGate: async (op, key) => {
        const first = scenario === 'off then arm' ? op === 'delete' && key === 'deadline:S1'
          : op === 'set' && key === (scenario === 'arm then clear' ? 'deadline:S1' : 'always')
        if (hold && first) {
          hold = false
          entered.open()
          await release.wait
        }
        if (watchSecond && ((scenario === 'off then arm' && op === 'set' && key === 'every:S1') ||
            (scenario === 'arm then clear' && op === 'delete' && key === 'acked:S1') ||
            (scenario === 'always then off' && op === 'delete' && key === 'every:S1'))) competing.open()
      } })
      await $.session.start(session)
      await $.command.run(run('keepwarm', '1h'))
      hold = true
      const first = $.command.run(run('keepwarm', scenario === 'off then arm' ? 'off' : scenario === 'arm then clear' ? '2h' : 'always'))
      await entered.wait
      watchSecond = true
      const second = scenario === 'arm then clear' ? $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
        : $.command.run(run('keepwarm', scenario === 'off then arm' ? '2h every 3m' : 'off'))
      await competing.wait
      release.open()
      await Promise.all([first, second])
      if (scenario === 'off then arm') {
        expect(store.get('deadline:S1')).toBe(START + 2 * HOUR)
        expect(store.get('every:S1')).toBe(3 * MIN)
      } else expect([...store.keys()]).toEqual([])
    })
  }
})

for (const [read, label] of [[999499, '999k'], [999500, '1.0M'], [1000000, '1.0M']] as const) {
  test(`a warm read of ${read} tokens displays as ${label}`, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read, write: 0 }])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toContain(`last ping read ${label} `)
  })
}
// A ping that finds nothing to fork leaves the window waiting, with a wake at the cold mark and no further fork.
const nothing: ForkAnswer = { isAnswered: false, reason: 'nothing-to-fork' }
const noTokens = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const busy: ForkAnswer = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: noTokens }

const bandProps: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 75,
  scroll: { offset: 0, bodyRows: 10 }, view: {},
}

describe('cache indicator', () => {
  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: idle countdown refreshes without commands or extra pings`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [warm])
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '6h'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      await clock.advance(11 * MIN)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/keepwarm 5h49m left · ping in 39m/)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toContain('201k tokens · 1h rewrite up to $4.01')
      expect(w.forks.length).toBe(0)
      await clock.advance(39 * MIN)
      expect(w.forks.length).toBe(1)
      await clock.advance(MIN)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/keepwarm 5h09m left · ping in 49m · last ping read 200k/)
      expect(w.forks.length).toBe(1)
    })
  }

  test('the plain status countdown refreshes while idle and stops with its window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    const afterArming = w.status.length
    await clock.advance(11 * MIN)
    expect(w.status.length - afterArming).toBe(11)
    expect(w.status.at(-1)).toBe('keepwarm 5h49m left · ping in 39m · 201k tokens · 1h rewrite up to $4.01')
    await $.command.run(run('keepwarm', 'off'))
    const afterOff = w.status.length
    await clock.advance(2 * MIN)
    expect(w.status.length).toBe(afterOff)
    await $.command.run(run('keepwarm', '2m'))
    await clock.advance(MIN)
    expect(w.status.at(-1)).toBe('keepwarm 1m left · ping in 36m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(MIN)
    expect(w.status.at(-1)).toBe(undefined)
    const afterExpiry = w.status.length
    await clock.advance(2 * MIN)
    expect(w.status.length).toBe(afterExpiry)
    await $.command.run(run('keepwarm', '6h'))
    await $.classic.SessionStart({ source: 'clear' })
    const afterClear = w.status.length
    await clock.advance(2 * MIN)
    expect(w.status.length).toBe(afterClear)
    expect(w.forks.length).toBe(0)
  })

  test('refreshing during API backoff preserves the retry delay', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy, busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(52 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h08m left · API busy, ping retry 2 of 3 · 201k tokens · 1h rewrite up to $4.01')
    expect(w.forks.length).toBe(2)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(3)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('redraws reuse session preferences and theme changes repaint immediately', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start({ ...session, surface: 'desktop', isInteractive: true })
    await $.command.run(run('keepwarm', '90m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'desktop', component: 'AbovePrompt', props: bandProps })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '2h'))
    expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    expect(w.reads).toEqual({ theme: 1, env: 1 })
    await $.config.set(themeChange('light'))
    expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.light.warm.svg)
    await $.config.set(themeChange('dark'))
    expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.warm.svg)
    expect(w.reads).toEqual({ theme: 1, env: 1 })
    expect(w.forks.length).toBe(0)
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: a denied theme change preserves the existing cold color`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [nothing], { denyTheme: true })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      await clock.advance(HOUR)
      expect((await $.config.set(themeChange('light'))).deny).toBe('theme locked')
      await clock.advance(MIN)
      if (surface === 'terminal') expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.color).toBe('#d97757')
      else expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.dark.cold.svg)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#d97757')
    })

    test(`${surface}: the written theme wins over the requested value`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [nothing], { writtenTheme: 'light' })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      await clock.advance(HOUR)
      await $.config.set(themeChange('dark'))
      if (surface === 'terminal') expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.color).toBe('#c15f3c')
      else expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(statusIcons.light.cold.svg)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#c15f3c')
    })
  }

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: icon follows state and theme without terminal images`, async ($, on) => {
      const clock = mock.clock(on, { now: 10 * HOUR })
      const theme = { value: 'dark' }
      const w = world(on, [nothing], { theme })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.command.run(run('keepwarm', '3h'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      const icon = () => ui.find(surface === 'terminal' ? { type: 'Text', text: /^\[>\]$/ } : { type: 'Svg' })
      const check = async (state: 'neutral' | 'warm' | 'cold', light: boolean) => {
        expect(await ui.find({ type: 'Image' })).toBe(undefined)
        if (surface === 'terminal') {
          expect(await ui.find({ type: 'Svg' })).toBe(undefined)
          expect((await icon())?.props.bold).toBe(true)
          expect((await icon())?.props.color).toBe(state === 'warm' ? 'success' : state === 'cold' ? (light ? '#c15f3c' : '#d97757') : undefined)
        } else {
          expect((await icon())?.props.source).toBe(statusIcons[light ? 'light' : 'dark'][state].svg)
          expect((await icon())?.props.alt).toBe('Cache Tax')
        }
      }
      await check('neutral', false)
      await $.turn.complete(turn())
      await check('warm', false)
      await clock.advance(HOUR)
      await check('cold', false)
      await $.config.set(themeChange('light'))
      await check('cold', true)
      expect((await ui.find({ type: 'Text', text: /^cold$/ }))?.props.color).toBe('#c15f3c')
      expect(w.forks.length).toBe(1)
      await $.command.run(run('keepwarm', 'off'))
      expect(await icon()).toBe(undefined)
    })

    test(`${surface}: NO_COLOR uses a bold text icon and uncolored state`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { noColor: true })
      await $.session.start({ ...session, surface, isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ type: 'Image' })).toBe(undefined)
      expect(await ui.find({ type: 'Svg' })).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: /^\[>\]$/ }))?.props.bold).toBe(true)
      expect((await ui.find({ type: 'Text', text: /^warm$/ }))?.props.color).toBe(undefined)
    })
  }

  for (const surface of ['terminal', 'desktop'] as const) {
    test(`${surface}: unknown, warm, cold and warm again agree with the card`, async ($, on) => {
      const clock = mock.clock(on, { now: 10 * HOUR })
      const w = world(on, [nothing], { bandText: 'other mod' })
      await $.session.start({ ...session, surface, isInteractive: true })
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
      expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
      await $.command.run(run('keepwarm', '3h'))
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/unknown.*waiting for the first turn/)
      await $.turn.complete(turn())
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/warm.*ping in 50m/)
      await clock.advance(HOUR)
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/cold.*cold now/)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       COLD/)
      expect(w.forks.length).toBe(1)
      expect((await ui.find({ text: /^other mod$/ }))?.text).toBe('other mod')
      await $.turn.complete(turn())
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       warm/)
      expect(w.status.filter(Boolean)).toEqual([])
      await $.command.run(run('keepwarm', 'off'))
      expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
      expect(w.forks.length).toBe(1)
    })
  }

  test('cold resume, compaction and clear reset the row without a ping', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const w = world(on, [], { store: new Map([['deadline:S1', 13 * HOUR]]) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/unknown.*after compaction/)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
    await $.turn.complete(turn())
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    await $.classic.SessionStart({ source: 'clear' })
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('window expiry removes the row and surveys retain their band', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { bandText: 'survey' })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '10m'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    const survey = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: { ...bandProps, hasSurvey: true } })
    expect(await survey.find({ text: 'cache-tax' })).toBe(undefined)
    expect((await survey.find({ text: 'survey' }))?.text).toBe('survey')
    await clock.advance(10 * MIN)
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    expect(w.forks.length).toBe(0)
  })

  test('a warm resume restores green and ignores subagent cache activity', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const w = world(on, [nothing], { store: new Map<string, unknown>([['deadline:S1', 13 * HOUR]]) })
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 30 * 60, context_tokens: 200000 })
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    await $.turn.complete(turn({ agentId: 'worker' }))
    await $.session.compact({ trigger: 'manual', agentId: 'worker', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await clock.advance(30 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('#d97757')
    expect(w.forks.length).toBe(1)
  })

  for (const surface of ['vscode', 'mobile', null] as const) {
    test(`${surface ?? 'headless'} keeps the plain status fallback`, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, surface })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      expect(w.status.at(-1)).toBe('keepwarm 1h30m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
      expect(w.status.at(-1)).not.toMatch(/\x1b/)
      expect(w.forks.length).toBe(0)
    })
  }

  test('a warm ping keeps the green row and a cold read stops it neutrally', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, { read: 0, write: 200000 }])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await clock.advance(50 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe('success')
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/last ping read 200k/)
    await clock.advance(50 * MIN)
    expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
    expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/stopped.*cache was already gone/)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(2)
  })

  for (const failure of [
    { isAnswered: false, reason: 'api-error', status: 400, error: 'invalid_request', usage: noTokens },
    { isAnswered: false, reason: 'empty-reply', usage: usage() },
    { isAnswered: false, reason: 'aborted', usage: usage() },
  ] satisfies ModelForkResult[]) {
    test(`structured fork failure ${failure.reason} stops without retrying`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [failure])
      await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h every 1m'))
      const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
      await clock.advance(MIN)
      expect((await ui.find({ type: 'Text', text: /^(warm|cold|unknown|stopped)$/ }))?.props.color).toBe(undefined)
      expect((await ui.find({ type: 'Text', text: 'cache-tax' }))?.text).toMatch(/stopped/)
      await clock.advance(2 * HOUR)
      expect(w.forks.length).toBe(1)
    })
  }
})

describe('parse and format', () => {
  test('durations', async () => {
    expect(parseDuration('6h')).toBe(6 * HOUR)
    expect(parseDuration('90m')).toBe(90 * MIN)
    expect(parseDuration('2h30m')).toBe(150 * MIN)
    expect(parseDuration('soon')).toBe(null)
    expect(fmtDuration(150 * MIN)).toBe('2h30m')
    expect(fmtDuration(7 * MIN)).toBe('7m')
    expect(fmtDuration((15 * 24 + 9) * 60 * MIN)).toBe('15d 9h')
  })
})

describe('guard', () => {
  test('refuses a cold send once with the price, then lets the resend through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/cache-tax: the prompt cache went cold 2h00m ago\. Sending this re-writes up to 200,502 tokens at \$20\/MTok = \$4\.01/)
    expect(w.entered).toEqual([])
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('a resend from a new process, as claude -p starts per turn, goes through', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    // The refused send's process stored its ack; this one rebuilds the last request time a second later.
    const store = new Map<string, unknown>([['acked:S1', 8 * HOUR + 1000]])
    const w = world(on, [], { store })
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    const resend = await $.prompt.submit(prompt('hi'))
    expect(resend.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(store.has('acked:S1')).toBe(false)
  })

  test('a refusal is stored for the next process', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/cache-tax: the prompt cache went cold/)
    expect(store.get('acked:S1')).toBe(8 * HOUR)
  })

  test('a refusal after a long response stores when that response ended, which a resumed process rebuilds', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    for await (const c of $.turn.step({ turnId: 'long', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await clock.advance(2 * MIN)
    await $.turn.complete(turn({ turnId: 'long', durationMs: 2 * MIN }))
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/cache-tax: the prompt cache went cold/)
    const now = START + 2 * MIN + 3 * HOUR
    // claude -p's next process: seconds_since_last_response counts from the response's end, not the request's start.
    expect(store.get('acked:S1')).toBe(now - 3 * 3600 * 1000)
  })

  test('an API error without a response preserves the stored refusal identity', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000 })
    for await (const c of $.turn.step({ turnId: 'failed', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await clock.advance(2 * MIN)
    await $.turn.complete(turn({ turnId: 'failed', reason: 'error', isAborted: false, durationMs: 2 * MIN, usage: undefined }))
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    expect(store.get('acked:S1')).toBe(8 * HOUR)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 4 * 3600 + 120, context_tokens: 200000 })
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(store.has('acked:S1')).toBe(false)
  })

  test('/clear forgets the stored refusal', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    await $.prompt.submit(prompt('hi'))
    expect(store.has('acked:S1')).toBe(true)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    expect(store.has('acked:S1')).toBe(false)
  })

  test('lets slash commands, warm sends and small contexts through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(30 * MIN)
    await $.prompt.submit(prompt('warm one'))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('/clear'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 20000 }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('small one'))
    expect(w.entered).toEqual(['warm one', '/clear', 'small one'])
  })

  test('warn mode shows the price and sends', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    const r = await $.command.run(run('cache-tax', 'guard warn'))
    expect(r.text).toMatch(/guard set to warn/)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/Sending anyway/)
  })

  test('with a dollar floor, a cheaper cold send goes through with its price and is scored', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm, warm, warm], { store })
    await $.session.start(session)
    const r = await $.command.run(run('cache-tax', 'guard refuse 5'))
    expect(r.text).toMatch(/guard set to ask at \$5\.00 or more/)
    expect(store.get('guard')).toBe(5)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/guard       ask first at \$5\.00 or more/)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/= \$4\.01.* Sending anyway, since it is under your \$5\.00 floor/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 2k tokens paid/)
  })

  for (const [tokens, usd] of [[250000, '5.00'], [300000, '6.00']] as const) {
    test(`with a $5 floor, a $${usd} cold send is refused once, then the resend goes through`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { live: { tokens } })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 5'))
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(`= $${usd}`)
      expect(w.entered).toEqual([])
      expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
      expect(w.entered).toEqual(['hi'])
    })
  }

  test('with a dollar floor, a model with no price row is still refused', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: 'some-new-model' })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 5'))
    await $.turn.complete(turn({ usage: usage({ model: 'some-new-model' }) }))
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/= n\/a/)
    expect(w.entered).toEqual([])
  })

  for (const [before, after, refused] of [['claude-haiku-5-5', 'claude-fable-5-1', true], ['claude-fable-5-1', 'claude-haiku-5-5', false]] as const) {
    test(`with a dollar floor, a switch from ${before} to ${after} is priced at the model now selected`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let model: string = before
      const w = world(on, [], { model: () => model })
      await $.session.start(session)
      await $.command.run(run('cache-tax', 'guard refuse 1'))
      await $.turn.complete(turn({ usage: usage({ model: before }) }))
      model = after
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit(prompt('hi'))
      if (refused) {
        expect(r.drop).toMatch(/= \$4\.01/)
        expect(w.entered).toEqual([])
      } else {
        expect(r.drop).toBe(undefined)
        expect(w.logs.at(-1)).toMatch(/Sending anyway, since it is under your \$1\.00 floor/)
      }
    })
  }

  test('the dollar floor is restored from the store, and plain refuse or warn replaces it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 5]])
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    for (const bad of ['refuse 0', 'refuse -1', 'refuse five', 'warn 5', 'refuse 5 0']) {
      expect((await $.command.run(run('cache-tax', `guard ${bad}`))).text).toMatch(/takes default, warn, refuse, refuse with a dollar floor such as refuse 5, or test/)
    }
    expect(store.get('guard')).toBe(5)
    await $.command.run(run('cache-tax', 'guard refuse'))
    expect(store.get('guard')).toBe('refuse')
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('again'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual(['hi'])
  })

  test('a paid cold write is scored and arms keepwarm for three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)\. Keepwarm armed for up to 3h00m/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 3h00m left · ping in 50m/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/session     1 cold write paid, \$4\.01/)
    expect(card.text).toMatch(/keepwarm    on, 2h10m left/)
  })

  test('context comes from the live window, not the turn\'s summed usage', async ($, on) => {
    mock.clock(on, { now: START })
    const live: { tokens?: number } = {}
    const w = world(on, [], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    live.tokens = 100000
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 500000, cache_creation_input_tokens: 2000 }) }))
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/context     100,000 tokens/)
    expect(card.text).toMatch(/0 cold writes paid/)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('/clear forgets the context, the clock and the tally', async () => {
    const s = freshState()
    s.ctx = 200000
    s.lastRequestAt = START - 2 * HOUR
    s.ackedAt = s.lastRequestAt
    s.misses = [{ at: START, tokens: 200000, usd: 4 }]
    let cancelled = false
    s.pending = { cancel: () => { cancelled = true } }
    resetForClear(s)
    expect(s.ctx).toBe(0)
    expect(s.lastRequestAt).toBe(0)
    expect(s.ackedAt).toBe(0)
    expect(s.misses).toEqual([])
    expect(s.pending).toBe(null)
    expect(cancelled).toBe(true)
  })

  test('an unguarded full miss is scored too', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/1 cold write paid/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 3h00m left/)
  })

  test('stays quiet after a compaction until the first new turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'old', toolUses: [] }] })
    await $.prompt.submit(prompt('after compact'))
    expect(w.entered).toEqual(['after compact'])
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/reset by compaction/)
  })

  test('a cold resume seeds the guard before any turn and returns the estimate line', async () => {
    const s = freshState()
    const now = START
    const line = seedFromResume(s, { source: 'resume', model: 'claude-fable-5-1', context_tokens: 396113, seconds_since_last_response: 3 * 3600, prompt_cache_likely_expired: true, estimated_cache_write_usd: 7.92 }, now)
    expect(line).toMatch(/resuming cold\. The first message re-writes 396,113 tokens, about \$7\.92/)
    expect(s.ctx).toBe(396113)
    expect(s.lastRequestAt).toBe(now - 3 * HOUR)
    expect(seedFromResume(freshState(), { source: 'startup' }, now)).toBe(null)
    expect(seedFromResume(freshState(), { source: 'resume', context_tokens: 20000, prompt_cache_likely_expired: true }, now)).toBe(null)
  })

  test('warns once when the hook form is installed beside it', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { commands: ['cache-tax:status'] })
    await $.session.start(session)
    expect(w.logs.at(-1)).toMatch(/hook form .* is also installed/)
  })
})

describe('keepwarm', () => {
  test('pings 50 minutes after the last request, then again, and reports the read', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm])
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', '6h'))
    expect(r.text).toMatch(/keepwarm on for 6h00m/)
    await $.turn.complete(turn())
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm 5h10m left · ping in 50m · last ping read 200k \$0\.05/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a new turn resets the countdown', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('stops when a ping reads cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 0, write: 180000 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm stopped: the ping read 0 and wrote 180k tokens \(\$3\.60\)/)
    await clock.advance(120 * MIN)
    expect(w.forks.length).toBe(1)
    const s = await $.command.run(run('keepwarm', 'status'))
    expect(s.text).toMatch(/stopped/)
  })

  test('stops when the engine returns null, a cold snapshot or an API error', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [null])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/either the snapshot was cold or the API call failed/)
  })

  test('the window ends on its own, forgetting the every knob, and off cancels', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm, warm, warm], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '3m every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toBe(undefined)
    expect(store.has('every:S1')).toBe(false)
    expect(store.has('deadline:S1')).toBe(false)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(2)
    const off = await $.command.run(run('keepwarm', 'off'))
    expect(off.text).toBe('keepwarm is off')
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('the every knob lasts one window only', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(2 * MIN)
    expect(w.forks.length).toBe(2)
    await $.command.run(run('keepwarm', 'off'))
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(2)
    await $.command.run(run('keepwarm', '1h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(3)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(3)
  })

  test('a bare /keepwarm arms six hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', ''))
    expect(r.text).toMatch(/^keepwarm on for 6h00m, a ping 50m after each idle stretch/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('always is remembered, arms every session start, and off ends it for good', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true], ['deadline:S1', START - MIN], ['every:S1', MIN]])
    const w = world(on, [warm], { store })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(store.has('every:S1')).toBe(false)
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(1)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/keepwarm    on, 5h10m left · ping in 50m · last ping read 200k \$0\.05 \(always\)/)
    const off = await $.command.run(run('keepwarm', 'off'))
    expect(off.text).toBe('keepwarm is off, and always is off for every session from its next turn')
    expect(store.has('always')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('/keepwarm always sets the switch and arms now', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toMatch(/^keepwarm always on: every session is armed for up to 6h00m after its last turn/)
    expect(store.get('always')).toBe(true)
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
  })

  test('always rolls the window forward with each turn, so a long session never outlives it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    // A turn five and a half hours in: a fixed window would end 30m later, before the first ping.
    await clock.advance(5 * HOUR + 30 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 11 * HOUR + 30 * MIN)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('the ping figure counts output tokens at the model\'s rate, Sonnet 5 priced as itself', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 0, out: 1000 }], { model: 'claude-sonnet-5' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5' }) }))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h10m left · ping in 50m · last ping read 200k $0.05 · 201k tokens · 1h rewrite up to $0.80')
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/cold cost   \$0\.80 to re-write it \(warm turn \$0\.04\)/)
    expect(card.text).toMatch(/break-even  up to 20 pings at the read rate cost one cold write, about 16h40m of idle at one ping per 50m/)
  })

  test('a partial write, a zero read, or a full write stops the loop; a ping\'s own few tokens do not', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 500 }, { read: 75000, write: 70000 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h every 1m'))
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/^keepwarm 5h59m left · ping in 1m · last ping read 200k/)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 75k and wrote 70k tokens/)
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a ping that reads nothing stops the loop too', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 0, write: 0 }, warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 0 and wrote 0 tokens/)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the ping figure counts uncached input at the base rate', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 200000, write: 0, input: 50000, out: 1000 }], { model: 'claude-sonnet-5' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-sonnet-5' }) }))
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toBe('keepwarm 5h10m left · ping in 50m · last ping read 200k $0.15 · 201k tokens · 1h rewrite up to $0.80')
  })

  test('the card states the break-even for Fable 5.1', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/break-even  up to 80 pings at the read rate cost one cold write, about 2d 18h of idle at one ping per 50m/)
  })

  test('/keepwarm on a cold session schedules no fork before a turn, and does after one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(15 * 24 * HOUR)
    const r = await $.command.run(run('keepwarm', ''))
    expect(r.text).toBe('keepwarm on for 6h00m. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · cold now, first ping 50m after the next turn · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(0)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch(/keepwarm    on, 4h59m left · cold now, first ping 50m after the next turn/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toBe('keepwarm 4h59m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('the always switch on a cold resume schedules no fork before a turn, and does after one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'off'))
    await clock.advance(15 * 24 * HOUR)
    // The test kit cannot raise classic.SessionStart, so the cold state comes from the turn above and a second start arms the switch over it.
    store.set('always', true)
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · cold now, first ping 50m after the next turn · 201k tokens · 1h rewrite up to $4.01')
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(0)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toBe('keepwarm always on: every session is armed for up to 6h00m after its last turn; /keepwarm off turns it off for good. The cache is cold now, so the first ping comes 50m after the next turn; pings may stop sooner at the idle spending limit')
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(0)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a cold window expires and its testing period does not reach the next auto-window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '90m every 1m'))
    await clock.advance(90 * MIN)
    expect(w.forks.length).toBe(0)
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.has('every:S1')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a turn after sleep clears the expired period before the overdue timer runs', async ($, on) => {
    let now = START
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 2 * HOUR
    await $.command.run(run('keepwarm', '90m every 1m'))
    now += 91 * MIN
    expect(store.get('every:S1')).toBe(MIN)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.has('every:S1')).toBe(false)
    expect(store.get('deadline:S1')).toBe(now + 3 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 3h00m left · ping in 50m · 200k tokens · 1h rewrite up to $4.00')
    expect(w.forks.length).toBe(0)
  })

  test('subagent turns do not touch the timer', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(40 * MIN)
    await $.turn.complete(turn({ agentId: 'a1' }))
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
  })
})

describe('store per session', () => {
  test('another session\'s window does not arm this one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:other', START + HOUR], ['every:other', MIN]])
    const w = world(on, [warm], { store, sid: 'mine' })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe(undefined)
    const r = await $.command.run(run('keepwarm', 'status'))
    expect(r.text).toBe('keepwarm is off')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    expect(store.get('deadline:other')).toBe(START + HOUR)
    expect(store.get('every:other')).toBe(MIN)
  })

  test('this session\'s own window is restored on start', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:mine', START + 2 * HOUR], ['every:mine', MIN]])
    const w = world(on, [warm], { store, sid: 'mine' })
    await $.session.start(session)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a window that lapsed less than a week ago is left for its own session', async ($, on) => {
    const now = START + 30 * 24 * HOUR
    mock.clock(on, { now })
    const store = new Map<string, unknown>([['deadline:recent', now - HOUR], ['every:recent', MIN]])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:recent', 'every:recent'])
  })

  test('/keepwarm off deletes only this session\'s keys', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:other', START + HOUR], ['every:other', MIN], ['always', true], ['guard', 'warn']])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h every 1m'))
    expect(store.get('deadline:mine')).toBe(START + HOUR)
    expect(store.get('every:mine')).toBe(MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect(store.has('deadline:mine')).toBe(false)
    expect(store.has('every:mine')).toBe(false)
    expect(store.has('always')).toBe(false)
    expect(store.get('deadline:other')).toBe(START + HOUR)
    expect(store.get('every:other')).toBe(MIN)
    expect(store.get('guard')).toBe('warn')
  })

  test('legacy bare keys are cleared on start; other sessions\' keys, live or dead, and the global switches stay', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([
      ['deadline:old1', START - 8 * 24 * HOUR], ['every:old1', MIN],
      ['deadline:old2', 0],
      ['deadline', 0], ['every', MIN],
      ['deadline:live', START + HOUR], ['every:live', 2 * MIN],
      ['guard', 'warn'],
    ])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:old1', 'every:old1', 'deadline:old2', 'deadline:live', 'every:live', 'guard'])
  })

  test('this session\'s own dead window is cleared on start', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:mine', START - MIN], ['every:mine', MIN], ['deadline:other', START - MIN], ['every:other', MIN]])
    world(on, [], { store, sid: 'mine' })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['deadline:other', 'every:other'])
  })
})

describe('prices', () => {
  for (const [model, cold, warmTurn, pings] of [
    ['claude-opus-5-6', '1.60', '0.04', 40],
    ['claude-opus-5-5', '1.60', '0.04', 40],
    ['claude-opus-5', '2.00', '0.10', 20],
    ['claude-sonnet-5-6', '0.80', '0.02', 40],
    ['claude-sonnet-5-5', '0.80', '0.02', 40],
    ['claude-haiku-5-5', '0.20', '0.01', 20],
    ['claude-fable-5-2', '3.20', '0.04', 80],
    ['claude-mythos-5-2', '3.20', '0.04', 80],
    ['claude-mythos-5-1', '4.00', '0.05', 80],
    ['claude-opus-4-1-20250805', '6.00', '0.30', 20],
    ['claude-opus-4-20250514', '6.00', '0.30', 20],
    ['claude-opus-4@20250514', '6.00', '0.30', 20],
    ['claude-opus-4-1@20250805', '6.00', '0.30', 20],
    ['anthropic.claude-opus-4-1-20250805-v1:0', '6.00', '0.30', 20],
    ['claude-opus-4-1', '6.00', '0.30', 20],
    ['claude-opus-4-5-20251101', '2.00', '0.10', 20],
    ['claude-opus-4-5@20251101', '2.00', '0.10', 20],
    ['anthropic.claude-opus-4-5-20251101-v1:0', '2.00', '0.10', 20],
    ['claude-opus-4-8', '2.00', '0.10', 20],
    ['claude-3-5-haiku-20241022', '0.32', '0.02', 20],
    ['claude-sonnet-4-6', '1.20', '0.06', 20],
    ['claude-sonnet-4-5@20250929', '1.20', '0.06', 20],
    ['claude-haiku-4-5-20251001', '0.40', '0.02', 20],
    ['claude-opus-5-5[1m]', '1.60', '0.04', 40],
    ['us.anthropic.claude-opus-5-5', '1.60', '0.04', 40],
    ['global.anthropic.claude-sonnet-4-6-v1:0', '1.20', '0.06', 20],
    ['Claude Fable 5.2', '3.20', '0.04', 80],
  ] as const) {
    test(`${model} at 200k tokens is priced from its own row`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [], { live: { tokens: 200000 } })
      await $.session.start(session)
      await $.turn.complete(turn({ usage: usage({ model }) }))
      const card = await $.command.run(run('cache-tax', ''))
      expect(card.text).toMatch(`cold cost   $${cold} to re-write it (warm turn $${warmTurn})`)
      expect(card.text).toMatch(`break-even  up to ${pings} pings`)
    })
  }

  for (const model of ['claude-fable-5-3', 'claude-opus-5-7', 'claude-opus-4-9', 'claude-sonnet-6', 'claude-sonnet-4-7', 'claude-haiku-6',
    'claude-haiku-5-5-extra', 'claude-opus-5-5-extra', 'not-claude-opus-5-5', 'claude-3-haiku-20240307', 'anthropic.claude-opus-5-5-v1-extra']) {
    test(`${model}, a version the table does not list, borrows no other row`, async ($, on) => {
      mock.clock(on, { now: START })
      const w = world(on, [], { live: { tokens: 200000 } })
      await $.session.start(session)
      await $.turn.complete(turn({ usage: usage({ model }) }))
      await $.turn.complete(turn({ usage: usage({ model }) }))
      const card = await $.command.run(run('cache-tax', ''))
      expect(card.text).toMatch('cold cost   n/a to re-write it (warm turn n/a)')
      expect(card.text).not.toMatch('break-even')
      expect(w.logs).toEqual([`cache-tax: no price row for ${model} yet, so dollar figures show n/a. Token counts are unaffected.`])
    })
  }

  test('a cold write on a model with no price row is counted and never totalled as $0.00', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3' }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-3', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, no price row$/m)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-2' }) }))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-fable-5-2', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     2 cold writes paid, \$3\.20 and 1 with no price row$/m)
  })

  test('Haiku 5.5 up to 100k tokens takes the short-prompt row', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 100000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toMatch('cold cost   $0.02 to re-write it (warm turn $0.00)')
  })
})

describe('compaction readiness', () => {
  const messages = [{ role: 'user' as const, text: 'summary', toolUses: [] }]
  const summary = () => usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })
  const request = async ($: Engine, index = 0, messageCount = 3, agentId?: string) => {
    for await (const chunk of $.turn.step({ turnId: 'active', index, model: 'claude-fable-5-1', messageCount, agentId })) void chunk
  }

  test('off during the first request clock read prevents automatic rearming', async ($, on) => {
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    on('clock.now', async () => {
      if (hold) {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      return { value: START }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const cold = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })
    world(on, [], { steps: [cold] })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = request($)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: cold }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  test('off while a paid request waits preserves its receipt without rearming', async ($, on) => {
    mock.clock(on, { now: START })
    let calls = 0
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { live: { tokens: 200000 }, steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })], stepGate: async () => {
      if (++calls === 2) await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await request($)
    const pending = request($, 1)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 200500 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  test('an aborted turn with a successful summary request does not suppress the next cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [summary(), summary()], live: { tokens: 30000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.compact({ trigger: 'auto', messages })
    await request($)
    await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
    await clock.advance(2 * HOUR)
    await request($)
    await $.turn.complete(turn({ usage: summary() }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  for (const kind of ['precompute', 'skipped', 'subagent'] as const) {
    test(`${kind} compaction leaves the existing prefix and ping schedule intact`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [warm], { compactSkip: kind === 'skipped' ? 'not needed' : undefined })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(10 * MIN)
      await $.session.compact({ trigger: kind === 'precompute' ? 'precompute' : 'auto', messages, agentId: kind === 'subagent' ? 'child' : undefined })
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       warm/)
      await clock.advance(40 * MIN)
      expect(w.forks.length).toBe(1)
    })
  }

  for (const trigger of ['manual', 'auto', 'plugin'] as const) {
    test(`${trigger} compaction resumes warming after a response without waiting for the whole turn`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [{ read: 30000, write: 0 }], { steps: [summary()] })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await $.session.compact({ trigger, messages })
      await request($)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       warm/)
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      await $.turn.complete(turn({ usage: summary() }))
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
    })
  }

  test('a shorter transcript resumes on its response when the compaction hook was hidden', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 30000, write: 0 }], { steps: [usage(), summary()] })
    await $.session.start(session)
    await request($, 0, 40)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await request($, 0, 3)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn({ usage: summary() }))
    expect(w.logs).toEqual([])
  })

  test('a failed post-compaction request and turn do not establish a warm prefix', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await $.session.compact({ trigger: 'auto', messages })
    await request($)
    await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/reset by compaction/)
  })

  test('a subagent response cannot establish the main prefix after compaction', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { steps: [summary()] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await $.session.compact({ trigger: 'auto', messages })
    await request($, 0, 3, 'child')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })

  for (const interrupt of ['off', 'clear', 'compact'] as const) {
    test(`${interrupt} during a post-compaction response drops its stale readiness`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [warm], { steps: [summary()], stepGate: () => new Promise<void>(resolve => { release = resolve; opened() }) })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await $.session.compact({ trigger: 'auto', messages })
      const pending = request($)
      await waiting
      if (interrupt === 'off') {
        await $.command.run(run('keepwarm', 'off'))
        await $.command.run(run('keepwarm', '3h'))
      }
      else if (interrupt === 'clear') await $.session.end({ sessionId: 'S1', reason: 'clear', resume: { id: 'S1' } })
      else await $.session.compact({ trigger: 'auto', messages })
      release()
      await pending
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(0)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
    })
  }

  test('a compaction completed after a conversation ended cannot reset the replacement', async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    world(on, [], { sid: () => sid, compactGate: () => new Promise<void>(resolve => { release = resolve; opened() }) })
    await $.session.start(session)
    await $.turn.complete(turn())
    const pending = $.session.compact({ trigger: 'auto', messages })
    await waiting
    await $.session.end({ sessionId: 'S1', reason: 'clear', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear', session_id: sid })
    await $.turn.complete(turn())
    release()
    await pending
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       warm/)
  })
})

describe('keepwarm input', () => {
  for (const saved of [null, Infinity, Number.MAX_SAFE_INTEGER, START + 169 * HOUR]) {
    test(`discards an invalid stored deadline ${saved}`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['deadline:S1', saved], ['every:S1', MIN]])
      const w = world(on, [warm], { store })
      await $.session.start(session)
      await $.turn.complete(turn())
      expect(store.has('deadline:S1')).toBe(false)
      expect(store.has('every:S1')).toBe(false)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
      await clock.advance(HOUR)
      expect(w.forks.length).toBe(0)
    })
  }

  test('restores the longest valid stored deadline', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 168 * HOUR]])
    world(on, [], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 168 * HOUR)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/keepwarm 7d 0h left/)
  })

  test('restores a bounded deadline from a fractional millisecond clock', async ($, on) => {
    mock.clock(on, { now: START + 0.5 })
    const deadline = START + 0.5 + 168 * HOUR
    const store = new Map<string, unknown>([['deadline:S1', deadline]])
    world(on, [], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(deadline)
  })

  test('a short window explains when its current timing cannot reach a ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    const short = await $.command.run(run('keepwarm', '30m'))
    expect(short.text).toMatch(/window ends before a ping is due/)
    await clock.advance(30 * MIN)
    expect(w.forks.length).toBe(0)
    const later = await $.command.run(run('keepwarm', '30m'))
    expect(later.text).toMatch(/a ping 50m after each idle stretch/)
    await clock.advance(20 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('duration arithmetic rejects infinite and unsafe results', async () => {
    expect(parseDuration('9'.repeat(310) + 'h')).toBe(null)
    expect(parseDuration('999999999999h')).toBe(null)
    expect(parseDuration('150119987580m')).toBe(null)
    expect(parseDuration('150119987579m')).toBe(150119987579 * MIN)
    expect(parseDuration('168h')).toBe(168 * HOUR)
  })

  for (const args of ['6h every 1m off', '90m banana', '6h every 2m 5m', '6h always',
    '6h every', '6h every 1m every 2m', 'off always', 'status off',
    '169h', '168h1m', '999999999999h', '9'.repeat(310) + 'h']) {
    test(`rejects ${args.length > 40 ? 'overflow' : args} without changing an armed window`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      const writes: string[] = []
      const w = world(on, [warm], { store, storeGate: async (op, key) => { if (op !== 'get') writes.push(`${op}:${key}`) } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', 'always 24h'))
      const before = [...store]
      writes.length = 0
      const reply = await $.command.run(run('keepwarm', args))
      expect(reply.text).toBe(args.startsWith('off ') ? 'off takes no other words; keepwarm is unchanged'
        : args.startsWith('status ') ? 'status takes no other words; keepwarm is unchanged'
        : 'keepwarm takes a window from 1m to 168h, such as 6h or 90m, or always, off, or status; keepwarm is unchanged')
      expect([...store]).toEqual(before)
      expect(writes).toEqual([])
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/24h00m left · ping in 50m/)
      await clock.advance(49 * MIN)
      expect(w.forks.length).toBe(0)
      await clock.advance(MIN)
      expect(w.forks.length).toBe(1)
    })
  }

  test('overflow before the first turn stores no deadline and schedules no ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    const reply = await $.command.run(run('keepwarm', '9'.repeat(310) + 'h'))
    expect(reply.text).toMatch(/^keepwarm takes a window/)
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('one-off window boundaries and whitespace remain usable', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1m'))
    expect(store.get('deadline:S1')).toBe(START + MIN)
    await $.command.run(run('keepwarm', '  168h  every\t59m  '))
    expect(store.get('deadline:S1')).toBe(START + 168 * HOUR)
    expect(store.get('every:S1')).toBe(59 * MIN)
  })

  for (const args of ['3h every 60m', '3h every 90m', '3h every 2h']) {
    test(`${args} is refused, since it would only fire on a cold cache`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('every takes a period from 1m to 59m')
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    })
  }

  test('every 59m pings before the cache goes cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 59m'))
    await clock.advance(59 * MIN)
    expect(w.forks.length).toBe(1)
  })

  for (const args of ['0m', '0h', '0h0m']) {
    test(`a ${args} window is refused`, async ($, on) => {
      mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('keepwarm takes a window from 1m to 168h, such as 6h or 90m, or always, off, or status; keepwarm is unchanged')
    })
  }

  test('a stored period of an hour or more falls back to 50m', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { store: new Map<string, unknown>([['deadline:S1', START + 3 * HOUR], ['every:S1', 90 * MIN]]) })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })
})

describe('always after /clear', () => {
  test('arms a fresh window under the new session id', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [warm], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('without always, /clear leaves keepwarm off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '3h'))
    await $.turn.complete(turn())
    await $.classic.SessionStart({ source: 'clear' })
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })
})

describe('guard by origin', () => {
  for (const second of ['fails', 'answers'] as const) {
    test(`the send opt-in waits until stored guard preferences are loaded, when the read at the send ${second}`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let release = () => {}
      let opened = () => {}
      let reads = 0
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [], { store: new Map([['guard', 'refuse']]), storeGate: async (op, key) => {
        if (op !== 'get' || key !== 'guard') return
        if (reads++ === 0) await new Promise<void>(resolve => { release = resolve; opened() })
        else if (second === 'fails') throw new Error('store down')
      } })
      const starting = $.session.start({ ...session, isInteractive: false })
      await waiting
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const result = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
      release()
      await starting
      expect(result.drop).toMatch(/^cache-tax:/)
      expect(w.entered).toEqual([])
    })
  }

  for (const initial of ['refuse', 5]) {
    test(`guard default clears ${initial} and restores the headless option`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['guard', initial]])
      const w = world(on, [], { store })
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.command.run(run('cache-tax', 'guard default'))
      expect(store.has('guard')).toBe(false)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toBe(undefined)
      expect(w.entered).toEqual(['hi'])
    })
  }

  for (const interactive of [false, true]) {
    test(`an SDK host can answer the guard dialog (interactive ${interactive})`, { options: { headless: 'guard' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      const asked = answering(on, 'Send anyway ($4.01)')
      await $.session.start({ ...session, isInteractive: interactive })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toBe(undefined)
      expect(asked.length).toBe(1)
      expect(w.entered).toEqual(['hi'])
    })
  }

  test('the send option still asks an interactive SDK-origin prompt', { options: { headless: 'send' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toMatch(/^cache-tax:/)
    expect(asked.length).toBe(1)
    expect(w.entered).toEqual([])
  })

  for (const persisted of [false, true]) {
    test(`an explicit refuse at any price overrides send (persisted ${persisted})`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>(persisted ? [['guard', 'refuse']] : [])
      const w = world(on, [], { store })
      await $.session.start({ ...session, isInteractive: false })
      if (!persisted) await $.command.run(run('cache-tax', 'guard refuse'))
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toMatch(/Headless prompts: send is overridden by guard refuse/)
      expect(w.entered).toEqual([])
    })
  }
  for (const headless of [undefined, 'guard', 'unknown']) {
    test(`headless ${String(headless)} preserves refusal and logs the reason`, { options: headless === undefined ? {} : { headless } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
      expect(r.drop).toMatch(/cache-tax: the prompt cache went cold/)
      expect(w.logs.at(-1)).toBe(r.drop)
      expect(w.entered).toEqual([])
    })
  }

  for (const kind of ['composer', 'bridge', 'unclassified'] as const) {
    test(`headless send keeps ${kind} prompts guarded`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind } })).drop).toMatch(/^cache-tax:/)
      expect(w.entered).toEqual([])
    })
  }

  for (const [floor, model, refused] of [[4, 'claude-fable-5-1', true], [5, 'claude-fable-5-1', false], [5, 'unknown', true]] as const) {
    test(`headless send honors floor ${floor} on ${model}`, { options: { headless: 'send' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [], { model })
      await $.session.start({ ...session, isInteractive: false })
      await $.turn.complete(turn({ usage: usage({ model }) }))
      await $.command.run(run('cache-tax', `guard refuse ${floor}`))
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
      expect(Boolean(r.drop)).toBe(refused)
      expect(w.entered.length).toBe(refused ? 0 : 1)
    })
  }

  test('an opted-in headless run keeps the stored refusal resend path', { options: { headless: 'send' } }, async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>([['guard', 4], ['acked:S1', 8 * HOUR]])
    const w = world(on, [], { store })
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000 })
    expect((await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(store.has('acked:S1')).toBe(false)
  })

  test('an opted-in cold headless SDK prompt is sent and scored', { options: { headless: 'send' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start({ ...session, isInteractive: false })
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const r = await $.prompt.submit({ ...prompt('hi'), origin: { kind: 'sdk' } })
    expect(r.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.at(-1)).toMatch(/Sending anyway, since Headless prompts is set to send/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid/)
  })

  for (const kind of ['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'observer'] as const) {
    test(`a cold ${kind} prompt is sent and scored, and the next typed prompt is still refused`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit({ text: 'agent finished', wait: false, origin: { kind } })
      expect(r.drop).toBe(undefined)
      expect(w.entered).toEqual(['agent finished'])
      expect(w.logs.at(-1)).toMatch(new RegExp(`Sending anyway, since this ${kind} prompt cannot be sent again`))
      await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid/)
      await $.command.run(run('keepwarm', 'off'))
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax: the prompt cache went cold/)
    })
  }

  for (const origin of [
    { kind: 'bridge' }, { kind: 'sdk' }, { kind: 'unclassified' }, { kind: 'slack-ping' },
    { kind: 'channel', server: 'telegram' }, { kind: 'auto-continuation' },
  ] satisfies PromptSubmitInput['origin'][]) {
    test(`a cold ${origin.kind} prompt, which a person may have sent, is refused like a typed one`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      expect((await $.prompt.submit({ text: 'hi', wait: false, origin })).drop).toMatch(/^cache-tax:/)
    })
  }
})

describe('ping failures', () => {
  test('after a restart with nothing to fork, the window waits for the next turn instead of stopping', async ($, on) => {
    const clock = mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>([['deadline:S1', 13 * HOUR]])
    const w = world(on, [{ isAnswered: false, reason: 'nothing-to-fork' }, warm], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 40 * 60, context_tokens: 200000 })
    await clock.advance(10 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h50m left · nothing to fork yet, first ping after the next turn · 200k tokens · 1h rewrite up to $4.00')
    expect(w.logs.filter(l => /nothing to fork yet/.test(l)).length).toBe(1)
    expect(store.get('deadline:S1')).toBe(13 * HOUR)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logs.filter(l => /nothing to fork yet/.test(l)).length).toBe(1)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  for (const status of [429, 529, 500, null]) {
    test(`an API error ${status} is retried and the loop goes on once a ping lands`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [{ isAnswered: false, reason: 'api-error', status, error: 'rate_limit', usage: noTokens }, warm, warm])
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '3h'))
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(1)
      expect(w.status.at(-1)).toBe('keepwarm 2h10m left · API busy, ping retry 1 of 3 · 201k tokens · 1h rewrite up to $4.01')
      await clock.advance(MIN)
      expect(w.forks.length).toBe(2)
      expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
      await clock.advance(50 * MIN)
      expect(w.forks.length).toBe(3)
    })
  }

  test('a lasting 429 stops after three retries, before the cache goes cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy, busy, busy, busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(57 * MIN)
    expect(w.forks.length).toBe(4)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 3 retries')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(4)
  })

  test('a retry that would land within a minute of the cache going cold is not tried', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 58m'))
    await clock.advance(58 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429)')
  })
})

describe('stale and late ping results', () => {
  // The tsconfig loads no DOM or Node types; the runtime has a real setTimeout to let a released fork finish.
  const realTimer = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }
  const settle = () => new Promise<void>(r => { realTimer.setTimeout(r, 20) })
  const gated = () => {
    let release = () => {}
    return { gate: () => new Promise<void>(r => { release = r }), release: () => release() }
  }

  test('a 429 that lands after a compaction schedules no retry', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const g = gated()
    const w = world(on, [busy], { gate: g.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    g.release()
    await settle()
    await clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h05m left · waiting for the first turn after compaction')
  })

  test('a 429 that lands after /clear with always on leaves the new window alone', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const g = gated()
    const w = world(on, [busy], { store, sid: () => sid, gate: g.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    g.release()
    await settle()
    expect(store.get('deadline:S2')).toBe(START + 50 * MIN + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
  })

  test('nothing to fork that lands after a turn does not hold the next ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const g = gated()
    const w = world(on, [nothing, warm], { gate: async () => { if (w.forks.length === 1) await g.gate() } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.turn.complete(turn())
    g.release()
    await settle()
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a retry whose timer fires inside the last minute is not sent', async ($, on) => {
    let now = START
    const timers: Array<() => void> = []
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const w = world(on, [busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm 2h10m left · API busy, ping retry 1 of 3 · 201k tokens · 1h rewrite up to $4.01')
    // The host slept through the retry's one-minute slot and wakes 30 seconds before the cache goes cold.
    now += 9.5 * 60 * 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toBe('keepwarm stopped: the API call failed (429) after 1 retry')
  })
})

describe('price edge cases', () => {
  test('Claude Haiku 3.5 by display name takes the Haiku 3.5 row', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'Claude Haiku 3.5' }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch('cold cost   $0.32 to re-write it (warm turn $0.02)')
  })

  test('without step usage, a Haiku 5.5 comeback is priced at the tier of the context it re-sent', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 99000 }) }))
    await clock.advance(2 * HOUR)
    // Two requests summed: the 99k comeback write under 100k, then a step that crossed it.
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 100500 }) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, \$0\.02/)
  })
})

describe('cold-write receipt evidence', () => {
  test('a refused ping with zero usage adds no receipt before a billed retry', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [busy, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(50 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('0 ping receipts, ~$0.00')
    await clock.advance(MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('1 ping receipt, ~$0.05')
  })

  test('the session card totals main turns once, excludes subagents and resets on clear', async ($, on) => {
    mock.clock(on, { now: START })
    const stepUsage = usage({ cache_read_input_tokens: 120, cache_creation_input_tokens: 20 })
    world(on, [], { steps: [stepUsage, stepUsage] })
    await $.session.start(session)
    for (const index of [0, 1]) {
      for await (const event of $.turn.step({ turnId: 'multi', index, model: stepUsage.model, messageCount: 3 })) void event
    }
    await $.turn.complete(turn({ turnId: 'multi', usage: usage({ cache_read_input_tokens: 240, cache_creation_input_tokens: 40 }) }))
    await $.turn.complete(turn({ usage: stepUsage }))
    await $.turn.complete(turn({ agentId: 'child', usage: stepUsage }))
    const cardText = async () => (await $.command.run(run('cache-tax', ''))).text
    expect(await cardText()).toContain('main cache  360 tokens read, 60 written')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect(await cardText()).toContain('main cache  360 tokens read, 60 written')
    await $.classic.SessionStart({ source: 'clear' })
    expect(await cardText()).toContain('main cache  0 tokens read, 0 written')
  })

  test('clearing during the main turn usage read cannot credit the new conversation', async ($, on) => {
    mock.clock(on, { now: START })
    const entered = latch(), release = latch()
    let hold = false
    world(on, [], { usageGate: async () => { if (hold) { entered.open(); await release.wait } } })
    await $.session.start(session)
    hold = true
    const finishing = $.turn.complete(turn())
    await entered.wait
    hold = false
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    release.open()
    await finishing
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('main cache  0 tokens read, 0 written')
  })

  for (const action of ['turn', 'off', 'clear'] as const) {
    test(`a warming receipt arriving after ${action} belongs to its original conversation`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const entered = latch(), release = latch()
      world(on, [warm], { gate: async () => { entered.open(); await release.wait } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '90m'))
      const ping = clock.advance(50 * MIN)
      await entered.wait
      if (action === 'turn') await $.turn.complete(turn())
      if (action === 'off') await $.command.run(run('keepwarm', 'off'))
      if (action === 'clear') await $.classic.SessionStart({ source: 'clear' })
      release.open()
      await ping
      const card = (await $.command.run(run('cache-tax', ''))).text
      expect(card).toContain(action === 'clear' ? '0 ping receipts, ~$0.00' : '1 ping receipt, ~$0.05')
    })
  }

  test('the card prices a billed failed fork and keeps unknown rates out of the total', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = 'claude-fable-5-1'
    world(on, [{ isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 } }, warm], { model: () => model })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(50 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('1 ping receipt, ~$0.05')
    model = 'unpriced-test-model'
    await $.turn.complete(turn({ usage: usage({ model }) }))
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(50 * MIN)
    expect((await $.command.run(run('cache-tax', ''))).text).toContain('2 ping receipts, ~$0.05 plus 1 unpriced')
  })

  const step = async ($: Parameters<TestBody>[0], index: number) => {
    for await (const c of $.turn.step({ turnId: 'comeback', index, model: 'claude-fable-5-1', messageCount: 4 })) void c
  }

  for (const perRequest of [false, true]) {
    for (const written of [500, 60000, 200000]) {
      test(`${perRequest ? 'per-request' : 'aggregate'}: a guarded resend reading the prefix does not score ${written} new tokens`, async ($, on) => {
        const clock = mock.clock(on, { now: START })
        const receipt = usage({ cache_creation_input_tokens: written })
        const store = new Map<string, unknown>()
        const w = world(on, [warm], { store, steps: perRequest ? [receipt] : [] })
        await $.session.start(session)
        await $.turn.complete(turn())
        await clock.advance(3 * HOUR)
        expect((await $.prompt.submit(prompt('continue'))).drop).toMatch(/Send it again/)
        expect((await $.prompt.submit(prompt('continue'))).drop).toBe(undefined)
        if (perRequest) await step($, 0)
        await $.turn.complete(turn({ usage: receipt }))
        expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
        expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
        expect(store.has('deadline:S1')).toBe(false)
        expect(w.logs).toEqual(['No cold rewrite was detected in the reported usage. No automatic warming window was opened; /keepwarm to arm one.'])
        await clock.advance(50 * MIN)
        expect(w.forks.length).toBe(0)
      })
    }

    test(`${perRequest ? 'per-request' : 'aggregate'}: a partial rewrite counts only the uncached prior context`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const receipt = usage({ cache_read_input_tokens: 160000, cache_creation_input_tokens: 60000 })
      const w = world(on, [], { live: { tokens: 200000 }, steps: perRequest ? [receipt] : [] })
      await $.session.start(session)
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('continue'))
      await $.prompt.submit(prompt('continue'))
      if (perRequest) await step($, 0)
      await $.turn.complete(turn({ usage: receipt }))
      expect(w.logs.at(-1)).toMatch(/^cold write of 40k tokens paid \(\$0\.80\)/)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid/)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 3h00m left/)
    })
  }

  test('an unguarded full cache hit with a large paste is not a rewrite', async ($, on) => {
    mock.clock(on, { now: START })
    const receipt = usage({ cache_creation_input_tokens: 200000 })
    const w = world(on, [], { steps: [receipt] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await $.turn.complete(turn({ usage: receipt }))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })

  test('later cache reads cannot hide the first request rewriting the prefix', async ($, on) => {
    mock.clock(on, { now: START })
    const cold = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 220000 })
    const w = world(on, [], { live: { tokens: 200000 }, steps: [cold, usage({ cache_creation_input_tokens: 60000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await step($, 1)
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 280000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid/)
  })

  test('each rewrite uses its own model and prompt tier, and a warm unpriced step adds nothing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const first = usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 0, cache_creation_input_tokens: 99000 })
    const second = usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: 50000, cache_creation_input_tokens: 60000 })
    const w = world(on, [], { live: { tokens: 99000 }, steps: [first, second, usage({ model: 'unpriced' })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await step($, 0)
    await step($, 1)
    await step($, 2)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 250000, cache_creation_input_tokens: 159500 }) }))
    // 99k at $0.20/MTok, then 49k at $1/MTok. The rest is new content.
    expect(w.logs.at(-1)).toMatch(/^cold write of 148k tokens paid \(\$0\.07\)/)
  })

  test('a rewrite without a price row is not repriced using the final model', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage({ model: 'unpriced', cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(n\/a\)/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid, no price row/)
  })

  test('a step completing after clear cannot add its receipt to the next conversation', async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { sid: () => sid, steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })], stepGate: async () => {
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    const pending = step($, 0)
    await held
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.command.run(run('keepwarm', 'status'))
    await $.turn.complete(turn())
    release()
    await pending
    await $.turn.complete(turn())
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })

  test('clear during the context read drops the old completion and its automatic window', async ($, on) => {
    mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { usageGate: async () => {
      if (hold) {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await held
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    release()
    await pending
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/context     0 tokens/)
  })

  for (const mode of ['manual', 'always', 'disabled', 'stopped'] as const) {
    test(`a guarded hit reports the ${mode} warming state without promising an automatic window`, { options: { autoWarm: mode === 'disabled' ? 'off' : 'on' } }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      await $.session.start(session)
      await $.turn.complete(turn())
      if (mode === 'stopped') await $.command.run(run('keepwarm', '3h'))
      await clock.advance(3 * HOUR)
      await $.prompt.submit(prompt('continue'))
      await $.prompt.submit(prompt('continue'))
      if (mode === 'manual') await $.command.run(run('keepwarm', '90m'))
      else if (mode === 'always') await $.command.run(run('keepwarm', 'always 2h'))
      await $.turn.complete(turn())
      const outcome = mode === 'manual' ? 'The existing keepwarm window remains armed for up to 1h30m; it was not extended for a cold write.'
        : mode === 'always' ? 'Always keeps keepwarm armed for up to 2h00m.'
          : mode === 'stopped' ? 'Keepwarm remains stopped: the engine did not send the ping, either the snapshot was cold or the API call failed. No automatic warming window was opened.'
            : 'Auto keepwarm is off; keepwarm stays off.'
      expect(w.logs.at(-1)).toBe(`No cold rewrite was detected in the reported usage. ${outcome}`)
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(mode === 'disabled' ? /^keepwarm is off$/ : mode === 'stopped' ? /^keepwarm stopped:/ : mode === 'always' ? /^keepwarm 2h00m left/ : /^keepwarm 1h30m left/)
    })
  }

  for (const seatBeforeRelease of [false, true]) {
    test(`clear during the automatic window clock read cannot arm ${seatBeforeRelease ? 'the replacement session' : 'the unseated conversation'}`, async ($, on) => {
      let hold = false
      let reads = 0
      let sid = 'S1'
      let release = () => {}
      let opened = () => {}
      const held = new Promise<void>(resolve => { opened = resolve })
      on('clock.now', async () => {
        if (hold && ++reads === 2) {
          hold = false
          await new Promise<void>(resolve => { release = resolve; opened() })
        }
        return { value: START }
      })
      on('clock.after', () => new Promise<{ value: void }>(() => {}))
      on('clock.every', () => new Promise<{ value: void }>(() => {}))
      const store = new Map<string, unknown>()
      const w = world(on, [], { store, sid: () => sid })
      await $.session.start(session)
      await $.turn.complete(turn())
      hold = true
      const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
      await held
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      sid = 'S2'
      if (seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
      release()
      await pending
      if (!seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
      expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
      expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
      expect(store.has('deadline:S1')).toBe(false)
      expect(store.has('deadline:S2')).toBe(false)
      expect(w.logs).toEqual([])
    })
  }

  for (const stage of ['period reset', 'period write', 'deadline write'] as const) {
    for (const seatBeforeRelease of [false, true]) {
      test(`clear during the automatic window ${stage} cannot arm ${seatBeforeRelease ? 'the replacement session' : 'the unseated conversation'}`, async ($, on) => {
        const clock = mock.clock(on, { now: START })
        let sid = 'S1'
        let hold = false
        let release = () => {}
        let opened = () => {}
        const held = new Promise<void>(resolve => { opened = resolve })
        const store = new Map<string, unknown>(stage === 'period write' ? [['deadline:S1', START + HOUR], ['every:S1', MIN]] : [])
        const deadlineWrites: string[] = []
        const clearing = latch()
        const w = world(on, [warm], { store, sid: () => sid, storeGate: async (op, key) => {
          if (op === 'delete' && key === 'acked:S1') clearing.open()
          if (op === 'set' && key.startsWith('deadline:')) deadlineWrites.push(key)
          const target = stage === 'deadline write' ? op === 'set' && key === 'deadline:S1'
            : op === (stage === 'period write' ? 'set' : 'delete') && key === 'every:S1'
          if (hold && target) {
            hold = false
            await new Promise<void>(resolve => { release = resolve; opened() })
          }
        } })
        await $.session.start(session)
        await $.turn.complete(turn())
        hold = true
        const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
        await held
        const end = $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
        await clearing.wait
        sid = 'S2'
        if (seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
        release()
        await Promise.all([end, pending])
        if (!seatBeforeRelease) await $.classic.SessionStart({ source: 'clear', session_id: sid })
        expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
        expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
        expect(deadlineWrites.filter(key => key !== 'deadline:S1')).toEqual([])
        expect(store.has('deadline:')).toBe(false)
        expect(store.has('deadline:S2')).toBe(false)
        expect(w.logs).toEqual([])
        await $.turn.complete(turn())
        await clock.advance(50 * MIN)
        expect(w.forks).toEqual([])
      })
    }
  }

  test('a stale automatic deadline write cannot erase a replacement manual window with the same deadline', async ($, on) => {
    const clearing = latch()
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'delete' && key === 'acked:S1') clearing.open()
      if (hold && op === 'set' && key === 'deadline:S1') {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await held
    const end = $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    await clearing.wait
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear', session_id: sid })
    await $.command.run(run('keepwarm', '3h'))
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    release()
    await Promise.all([end, pending])
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 3h00m left/)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks).toEqual([0])
  })
})

describe('per-request pricing and window extension', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const haiku = (read: number, write: number) => usage({ model: 'claude-haiku-5-5', cache_read_input_tokens: read, cache_creation_input_tokens: write })
  const step = async ($: Parameters<TestBody>[0], index: number) => {
    for await (const c of $.turn.step({ turnId: 'comeback', index, model: 'claude-haiku-5-5', messageCount: 2 })) void c
  }

  test('a Haiku 5.5 comeback request over 100k is priced at the long tier though the context before was under it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [haiku(0, 101000)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: haiku(0, 99000) }))
    await clock.advance(2 * HOUR)
    await step($, 0)
    await $.turn.complete(turn({ usage: haiku(0, 101000) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, \$0\.10/)
  })

  test('a long warm turn whose requests together write half the context is no cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { steps: Array.from({ length: 30 }, () => usage({ cache_creation_input_tokens: 5000 })) })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(37 * MIN)
    for (let i = 0; i < 30; i++) await step($, i)
    // Thirty requests that each read the 200k context and write 5k of new tool output sum to 150k, three quarters of it.
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 30 * 200000, cache_creation_input_tokens: 150000 }) }))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })

  test('a Haiku 5.5 comeback does not count later new content at the long tier as a rewrite', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { steps: [haiku(0, 99000), haiku(99000, 60000)] })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn({ usage: haiku(0, 99000) }))
    await clock.advance(2 * HOUR)
    await step($, 0)
    await step($, 1)
    // The 99k rewrite costs $0.0198. The later 60k is new content beside a full cache hit.
    await $.turn.complete(turn({ usage: haiku(99000, 159000) }))
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     1 cold write paid, \$0\.02/)
  })

  test('a ping out when /keepwarm extends the window still counts', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.command.run(run('keepwarm', '6h'))
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('pings in flight', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  // Holds the first fork until released; later forks answer at once.
  const holdFirst = (w: () => { forks: number[] }) => {
    let release = () => {}
    const gate = async () => { if (w().forks.length === 1) await new Promise<void>(r => { release = r }) }
    return { gate, release: () => release() }
  }

  test('extending the window while a ping is out sends no second ping, and a cold reply then stops it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [{ read: 0, write: 200000 }, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(5 * 1000)
    expect(w.forks.length).toBe(1)
    h.release()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/keepwarm stopped: the ping read 0 and wrote 200k/)
  })

  test('a main request while a ping is out supersedes its cold reply', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [{ read: 0, write: 200000 }, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await clock.advance(MIN)
    for await (const c of $.turn.step({ turnId: 'next', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    h.release()
    await settle()
    expect(w.status.at(-1)).not.toMatch(/stopped/)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a turn aborted before any request keeps the reply of a ping that was out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const h = holdFirst(() => w)
    const w = world(on, [warm, warm], { gate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await clock.advance(MIN)
    await $.turn.complete(turn({ isAborted: true, usage: undefined }))
    h.release()
    await settle()
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
    // The next ping counts from the ping's own read, not from the aborted turn.
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('ping timing races', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a timer that fires while another ping waits on the clock never sends a second fork', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) await h
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    // Ping B's fork stays out until released, so it is in flight when A resumes.
    let releaseFork = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { releaseFork = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A's clock read is held; the extension's own reads go through.
    hold = new Promise<void>(r => { releaseClock = r })
    timers.at(-1)?.()
    await settle()
    await $.command.run(run('keepwarm', '6h'))
    now += 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    releaseClock()
    await settle()
    expect(w.forks.length).toBe(1)
    releaseFork()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
  })

  test('a superseded reply followed by an early timer still leaves the window armed', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [warm, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    // A long tool call: the turn's first request lands, and the turn does not complete.
    for await (const c of $.turn.step({ turnId: 'long', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    release()
    await settle()
    await clock.advance(2 * 1000)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })
})

describe('retry after a window extension', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a 429 that lands after /keepwarm extends the window waits the full retry delay', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let release = () => {}
    const w = world(on, [busy, warm], { gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { release = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await clock.advance(50 * MIN)
    await $.command.run(run('keepwarm', '6h'))
    release()
    await settle()
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
    // The extension's one-second timer is gone; only the one-minute retry remains.
    await clock.advance(30 * 1000)
    expect(w.forks.length).toBe(1)
    await clock.advance(30 * 1000)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/last ping read 200k/)
  })
})

describe('one timer at a time', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a 429 that lands while /keepwarm is reading the clock leaves one live timer', async ($, on) => {
    let now = START
    let holdNext = false
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      if (holdNext) {
        holdNext = false
        await new Promise<void>(r => { releaseClock = r })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    // The extension writes its deadline, then arms; holding the next clock read pauses it inside arm().
    let watch = false
    class Store extends Map<string, unknown> {
      override set(key: string, value: unknown) {
        if (watch && key === 'deadline:S1') holdNext = true
        return super.set(key, value)
      }
    }
    let releaseFork = () => {}
    const w = world(on, [busy, busy, busy, warm], { store: new Store(), gate: async () => { if (w.forks.length === 1) await new Promise<void>(r => { releaseFork = r }) } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    const before = timers.length
    watch = true
    const extension = $.command.run(run('keepwarm', '6h'))
    await settle()
    releaseFork()
    await settle()
    releaseClock()
    await extension
    await settle()
    // Two timers were set since the first ping: the retry's, then the extension's. Fire the extension's at
    // one second and the retry's at its minute, a beat apart, as the host would; only a live timer may send.
    expect(timers.length - before).toBe(2)
    now += 1000
    timers[before + 1]?.()
    await settle()
    expect(w.forks.length).toBe(2)
    now += MIN
    timers[before]?.()
    await settle()
    expect(w.forks.length).toBe(2)
  })
})

describe('a paused ping yields to a newer schedule', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a ping paused on the clock does not send after a newer ping set a retry', async ($, on) => {
    let now = START
    let holdNext = false
    let releaseClock = () => {}
    const timers: Array<() => void> = []
    on('clock.now', async () => {
      if (holdNext) {
        holdNext = false
        await new Promise<void>(r => { releaseClock = r })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(r => { timers.push(() => r({ value: undefined })) }))
    const w = world(on, [busy, busy, busy, busy])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A pauses on its clock read.
    holdNext = true
    timers.at(-1)?.()
    await settle()
    // The extension sets timer B; B pings, gets a 429 and schedules a one-minute retry.
    await $.command.run(run('keepwarm', '6h'))
    now += 1000
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
    releaseClock()
    await settle()
    expect(w.forks.length).toBe(1)
    expect(w.status.at(-1)).toMatch(/API busy, ping retry 1 of 3/)
  })
})

describe('/clear overlapping /keepwarm', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('a window armed while /clear is still running keeps a timer', async ($, on) => {
    let now = START
    let hold: Promise<void> | null = null
    const holdNextRead = () => {
      let release = () => {}
      hold = new Promise<void>(r => { release = r })
      return () => release()
    }
    const timers: Array<() => void> = []
    const waits: number[] = []
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) await h
      return { value: now }
    })
    on('clock.after', ($, e) => new Promise<{ value: void }>(r => { waits.push(e.ms); timers.push(() => r({ value: undefined })) }))
    const w = world(on, [warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    now += 50 * MIN
    // Ping A fires and pauses on its clock read.
    const releaseA = holdNextRead()
    timers.at(-1)?.()
    await settle()
    // /clear stops the old window and pauses on its last clock read.
    const releaseClear = holdNextRead()
    const clearing = $.classic.SessionStart({ source: 'clear' })
    await settle()
    // /keepwarm arms a new window meanwhile; then /clear finishes.
    await $.command.run(run('keepwarm', '6h'))
    const beforeClearEnds = timers.length
    releaseClear()
    await clearing
    await settle()
    // /clear reset the state before it first awaited, so the window armed meanwhile kept its timer: the wake at the
    // deadline, since the new conversation has no request yet. Nothing is cancelled or set again when /clear ends.
    expect(timers.length).toBe(beforeClearEnds)
    expect(waits.at(-1)).toBe(6 * HOUR)
    // A wakes, finds the schedule changed and a timer in place, and sends nothing.
    releaseA()
    await settle()
    expect(w.forks.length).toBe(0)
    expect(timers.length).toBe(beforeClearEnds)
    // The first turn of the new conversation starts the pings as usual.
    await $.turn.complete(turn())
    now += 50 * MIN
    timers.at(-1)?.()
    await settle()
    expect(w.forks.length).toBe(1)
  })
})

describe('always covers any break up to six hours', () => {
  const alwaysOn = () => new Map<string, unknown>([['always', true]])

  test('a window that stopped comes back on the next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [{ read: 0, write: 200000 }, warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.status.at(-1)).toMatch(/^keepwarm stopped: the ping read 0/)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 50 * MIN + 6 * HOUR)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/ping in 50m · last ping read 200k/)
  })

  test('a shorter window and a testing period give way to six hours at 50m on the next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m every 2m'))
    expect(store.get('every:S1')).toBe(2 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
    expect(store.has('every:S1')).toBe(false)
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('an expired window with a testing period rolls at 50m, not at its old period', async ($, on) => {
    let now = START
    on('clock.now', () => ({ value: now }))
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = alwaysOn()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m every 1m'))
    now += 91 * MIN
    await $.turn.complete(turn())
    expect(store.has('every:S1')).toBe(false)
    expect(store.get('deadline:S1')).toBe(now + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
  })

  test('the window rolls in the conversation after /clear too', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    let sid = 'S1'
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S2')).toBe(START + 11 * HOUR)
  })

  test('without always a turn never moves the deadline', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(80 * MIN)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 90 * MIN)
    await clock.advance(10 * MIN)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.forks.length).toBe(0)
  })
})

describe('/keepwarm off during a rolling turn', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })

  test('off wins over the window a finishing turn was opening', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let holdEveryDelete = false
    const stopping = latch()
    let release = () => {}
    const storeGate = async (op: 'get' | 'set' | 'delete', key: string) => {
      if (op === 'delete' && key === 'always') stopping.open()
      if (holdEveryDelete && op === 'delete' && key === 'every:S1') {
        holdEveryDelete = false
        await new Promise<void>(r => { release = r })
      }
    }
    const w = world(on, [warm, warm], { store, storeGate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    // /keepwarm off starts while the rolling window's period write is still in flight.
    holdEveryDelete = true
    const finishing = $.turn.complete(turn())
    await settle()
    const off = $.command.run(run('keepwarm', 'off'))
    await stopping.wait
    release()
    expect((await off).text).toMatch(/^keepwarm is off/)
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.has('always')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })
})

describe('always, from the PR review', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const alwaysOn = () => new Map<string, unknown>([['always', true]])

  test('a longer window is kept, with its testing period reset to 50m', async ($, on) => {
    mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    const r = await $.command.run(run('keepwarm', '48h every 2m'))
    expect(r.text).toMatch(/Always is on, so your next turn makes it at least 6h00m at one ping per 50m$/)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
    expect(store.has('every:S1')).toBe(false)
  })

  test('a 48h window without a testing period is untouched by a turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
  })

  test('a turn that failed before any response does not open a window over a cold cache', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    // Back after the six-hour window ended; the first request fails for good, with no usage.
    await clock.advance(7 * HOUR)
    const before = w.forks.length
    await $.turn.complete(turn({ usage: undefined }))
    expect(store.has('deadline:S1')).toBe(false)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(before)
  })

  test('the cold-write receipt prints with always on, and the guard promises six hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { store: alwaysOn() })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will be armed for up to 6h00m, but may stop sooner at the idle spending limit\./)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
  })

  test('without always the receipt still offers three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will be armed for up to 3h00m, but may stop sooner at the idle spending limit\./)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)\. Keepwarm armed for up to 3h00m/)
  })

  test('/keepwarm off in another session stops this one rolling at its next turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = alwaysOn()
    world(on, [], { store })
    await $.session.start(session)
    // Another session ran /keepwarm off: the shared switch is gone from the store.
    store.delete('always')
    await clock.advance(5 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 6 * HOUR)
  })

  test('/keepwarm off that lands while the roll reads the clock wins', async ($, on) => {
    let now = START
    let skip = -1
    let release = () => {}
    on('clock.now', async () => {
      if (skip === 0) {
        skip = -1
        await new Promise<void>(r => { release = r })
      } else if (skip > 0) skip--
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = alwaysOn()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    now += 10 * MIN
    // The finishing turn reads the clock once, then the roll reads it again: hold that second read.
    skip = 1
    const finishing = $.turn.complete(turn())
    await settle()
    expect((await $.command.run(run('keepwarm', 'off'))).text).toMatch(/^keepwarm is off/)
    release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.forks.length).toBe(0)
  })
})

describe('the shared always switch across a turn', () => {
  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  const holdOnce = (op: 'get' | 'set' | 'delete', key: string) => {
    let armed = false
    let release = () => {}
    const gate = async (o: 'get' | 'set' | 'delete', k: string) => {
      if (armed && o === op && k === key) {
        armed = false
        await new Promise<void>(r => { release = r })
      }
    }
    return { gate, arm: () => { armed = true }, release: () => release() }
  }

  test('/keepwarm off while the turn reads the switch is not undone by the old value', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const h = holdOnce('get', 'always')
    const w = world(on, [warm], { store, storeGate: h.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * MIN)
    h.arm()
    const finishing = $.turn.complete(turn())
    await settle()
    await $.command.run(run('keepwarm', 'off'))
    h.release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('/keepwarm off during a cold-writing turn also stops its three-hour auto-warm', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    const h = holdOnce('get', 'always')
    const w = world(on, [warm], { store, storeGate: h.gate })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    const before = w.forks.length
    h.arm()
    const finishing = $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    await settle()
    await $.command.run(run('keepwarm', 'off'))
    h.release()
    await finishing
    await settle()
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(before)
  })

  test('always turned back on in another session reaches a session that saw it off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    world(on, [], { store })
    await $.session.start(session)
    store.delete('always')
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect((await $.command.run(run('cache-tax', ''))).text).not.toMatch(/\(always\)/)
    store.set('always', true)
    await clock.advance(HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 8 * HOUR)
  })
})

describe('/keepwarm off while a turn is running', () => {
  test('a cold write landing after the off does not reopen three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [warm], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    await $.prompt.submit(prompt('hi'))
    // The paid resend's request is out when /keepwarm off runs, and its turn finishes after.
    for await (const c of $.turn.step({ turnId: 'comeback', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.command.run(run('keepwarm', 'off'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('without an off the same cold write still arms three hours', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    for await (const c of $.turn.step({ turnId: 'comeback', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.get('deadline:S1')).toBe(START + 2 * HOUR + 3 * HOUR)
  })
})

describe('a managed plugin above the user tier', () => {
  // Team and Enterprise accounts seat a builtin plugin at the prepend tier whose classic.* and session.compact hooks
  // continue beneath the user tier, so the mod's own hooks on those events never run.
  const managed: Plugin = {
    name: 'managed-sec',
    tier: 'prepend',
    register(on) {
      on('classic.SessionStart', ($, e, next) => next.to(e, 'append'))
      on('session.compact', ($, e, next) => next.to(e, 'append'))
    },
  }
  const end = ($: Parameters<TestBody>[0], sessionId: string, reason: 'clear' | 'resume' = 'clear') => $.session.end({ reason, sessionId, resume: { id: sessionId } })
  const step = async ($: Parameters<TestBody>[0], turnId: string, index: number, messageCount: number) => {
    for await (const c of $.turn.step({ turnId, index, model: 'claude-fable-5-1', messageCount })) void c
  }

  test('/clear reaches the mod through session.end: keepwarm stops, the tally empties and the new id is used', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    let started = START
    const w = world(on, [warm], { store, sid: () => sid, startedAt: () => started })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(store.get('deadline:S1')).toBe(START + 5 * HOUR)
    await end($, 'S1')
    sid = 'S2'
    started = clock.now()
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    const card = (await $.command.run(run('cache-tax', ''))).text
    expect(card).toMatch(/state       no request yet this session/)
    expect(card).toMatch(/session     0 cold writes paid/)
    await $.command.run(run('keepwarm', '2h'))
    expect(store.get('deadline:S2')).toBe(START + 4 * HOUR + 50 * MIN)
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('always after /clear arms the new conversation under its own id', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    let started = START
    const w = world(on, [warm], { store, sid: () => sid, startedAt: () => started })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1')
    sid = 'S2'
    started = clock.now()
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.has('deadline:S1')).toBe(false)
    await $.prompt.submit(prompt('hello'))
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('a /clear delivered twice, through session.end and the classic start, arms always once', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    let started = START
    let sets = 0
    const w = world(on, [warm], { store, sid: () => sid, startedAt: () => started, storeGate: async (op, key) => { if (op === 'set' && key === 'deadline:S2') sets++ } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1')
    sid = 'S2'
    started = clock.now()
    await $.classic.SessionStart({ source: 'clear' })
    expect(sets).toBe(1)
    expect(store.has('deadline:S1')).toBe(false)
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 6h00m left · waiting for the first turn')
    await $.prompt.submit(prompt('hi'))
    expect(sets).toBe(1)
    // The end of a conversation already left changes nothing.
    await end($, 'S1')
    expect(store.get('deadline:S2')).toBe(START + 6 * HOUR)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a resumed session whose fields never arrive warns once with the price instead of refusing', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       unknown, resumed without the time of its last response/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs).toEqual(['resumed with up to 200,000 tokens of context and no time of its last response, so the cache may be cold. If it is, this message re-writes them at $20/MTok = $4.00.'])
    await $.prompt.submit(prompt('again'))
    expect(w.logs.length).toBe(1)
    // The write it paid is still scored off the context the engine reported.
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
  })

  test('a session first launched under an hour ago cannot be cold, so nothing is said', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START + 30 * MIN })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 1800, context_tokens: 200000 })
    await $.prompt.submit(prompt('hi'))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       no request yet this session/)
  })

  test('a resumed transcript too young to be cold is warned about once it is old enough', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START + 30 * MIN })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 1800, context_tokens: 200000 })
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       resumed without the time of its last response, warm for up to 30m more/)
    await clock.advance(HOUR)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       unknown, resumed without the time of its last response/)
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.length).toBe(1)
    expect(w.logs[0]).toMatch(/^resumed with up to 200,000 tokens/)
  })

  test('with the resume fields delivered the guard prices the cold send and nothing is said twice', async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    const w = world(on, [], { live: { tokens: 200000 } })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect(w.logs.length).toBe(1)
    expect(w.logs[0]).toMatch(/^resuming cold/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1h00m ago/)
    expect(w.logs.length).toBe(1)
  })

  test('an in-process resume moves the guard to the new transcript and keeps the window', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    let started = START
    const live = { tokens: 200000 }
    const w = world(on, [], { store, sid: () => sid, startedAt: () => started, live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '3h'))
    await end($, 'S1', 'resume')
    sid = 'S2'
    started = clock.now() - 30 * MIN
    live.tokens = 80000
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 1800, context_tokens: 80000 })
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe('keepwarm 3h00m left · waiting for the first turn · 80k tokens · 1h rewrite up to $1.60')
    const card = (await $.command.run(run('cache-tax', ''))).text
    expect(card).toMatch(/context     80,000 tokens/)
    expect(card).toMatch(/session     0 cold writes paid/)
  })

  test('a restored window arms at session.start without the classic event', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 10 * MIN]])
    const w = world(on, [], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'startup' })
    expect(w.status.at(-1)).toBe('keepwarm 10m left · waiting for the first turn')
    await clock.advance(10 * MIN)
    expect(w.status.at(-1)).toBe(undefined)
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('the classic start arriving after session.start leaves one timer and one ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 3 * HOUR]])
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'startup' })
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a compaction that never reaches the mod is read off the next request\'s shorter transcript', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 'after', 0, 3)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       reset by compaction/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 }) }))
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })

  test('a summary written after a warm request in the same turn is no cold write', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage(), usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 })] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await step($, 'long', 0, 42)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 'long', 1, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 150500 }) }))
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })

  test('a rewind of a few messages is not a compaction', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await step($, 'rewound', 0, 38)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/state       warm/)
  })

  test('a cold write and a compaction in the same turn still score the write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 10000 })] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await step($, 'comeback', 0, 42)
    await step($, 'comeback', 1, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 210000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
  })

  test('a classic clear after a command already seated the new conversation leaves its window alone', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1')
    sid = 'S2'
    await $.command.run(run('keepwarm', '2h'))
    expect(store.get('deadline:S2')).toBe(START + 2 * HOUR)
    await $.classic.SessionStart({ session_id: 'S2', source: 'clear' })
    expect(store.get('deadline:S2')).toBe(START + 2 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
  })

  test('a model switched at an in-process resume prices the new transcript', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START + 3 * HOUR })
    let sid = 'S1'
    let model = 'claude-fable-5-1'
    const w = world(on, [], { sid: () => sid, model: () => model, live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await end($, 'S1', 'resume')
    sid = 'S2'
    model = 'claude-haiku-5-5'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.at(-1)).toBe('resumed with up to 200,000 tokens of context and no time of its last response, so the cache may be cold. If it is, this message re-writes them at $1/MTok = $0.20.')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^claude-haiku-5-5\n/)
  })

  test('a classic resume ahead of the old conversation\'s end keeps the seeded clock', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    const w = world(on, [], { sid: () => sid, live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    sid = 'S2'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect(w.logs.at(-1)).toMatch(/^resuming cold/)
    await end($, 'S1', 'resume')
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1h00m ago/)
    expect(w.logs.length).toBe(1)
  })

  test('a window carried through a resume moves to the new id, so off and the old session find the right keys', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h every 2m'))
    expect(store.get('deadline:S1')).toBe(START + 3 * HOUR)
    await end($, 'S1', 'resume')
    sid = 'S2'
    await $.prompt.submit(prompt('hi'))
    expect([...store.keys()].sort()).toEqual(['deadline:S2', 'every:S2'])
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    expect(store.get('every:S2')).toBe(2 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect([...store.keys()]).toEqual([])
  })

  const settle = () => new Promise<void>(r => { (globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }).setTimeout(r, 20) })
  // Holds every delete of one key until released, in order, so two ends of the same conversation can be interleaved.
  const holdDeletes = (key: string) => {
    const waiting: Array<() => void> = []
    return {
      gate: async (op: 'get' | 'set' | 'delete', k: string) => { if (op === 'delete' && k === key) await new Promise<void>(r => { waiting.push(r) }) },
      release: () => waiting.shift()?.(),
      held: () => waiting.length,
    }
  }

  test('a session.end that lands while the classic resume is still deleting the old keys cannot wipe the seeded clock', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    const held = holdDeletes('deadline:S1')
    const w = world(on, [], { store: new Map<string, unknown>(), sid: () => sid, live: { tokens: 200000 }, storeGate: held.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    sid = 'S2'
    const resuming = $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    await settle()
    expect(held.held()).toBe(1)
    const ending = end($, 'S1', 'resume')
    await settle()
    held.release()
    await resuming
    held.release()
    await ending
    expect(w.logs.length).toBe(1)
    expect(w.logs[0]).toMatch(/^resuming cold/)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold 1h00m ago/)
    expect(w.logs.length).toBe(1)
  })

  test('an end cut short in its store cleanup has already dropped the old timer and id', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    const held = holdDeletes('deadline:S1')
    const w = world(on, [warm], { store, sid: () => sid, storeGate: held.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    const ending = end($, 'S1', 'resume')
    await settle()
    expect(held.held()).toBe(1)
    sid = 'S2'
    // The old conversation's ping is due while its end is still waiting on the store; the transcript it would fork is gone.
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    await $.prompt.submit(prompt('hi'))
    expect(store.get('deadline:S2')).toBe(START + 3 * HOUR)
    held.release()
    await ending
    expect(store.has('deadline:S1')).toBe(false)
  })

  test('a /keepwarm while the old conversation is still ending waits for the host to report the next id', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    let model = 'claude-fable-5-1'
    const held = holdDeletes('deadline:S1')
    const w = world(on, [], { store, sid: () => sid, model: () => model, storeGate: held.gate })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '1h'))
    const ending = end($, 'S1')
    await settle()
    expect(held.held()).toBe(1)
    // The host still answers the old id: the window waits in memory, nothing is written under that id.
    expect((await $.command.run(run('keepwarm', '2h'))).text).toMatch(/^keepwarm on for 2h00m/)
    expect(store.get('deadline:S1')).toBe(START + HOUR)
    held.release()
    await ending
    expect(store.size).toBe(0)
    sid = 'S2'
    model = 'claude-haiku-5-5'
    await $.prompt.submit(prompt('hi'))
    expect([...store.keys()]).toEqual(['deadline:S2'])
    expect(store.get('deadline:S2')).toBe(START + 2 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 2h00m left · waiting for the first turn')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/^claude-haiku-5-5\n/)
  })

  test('a guarded cold send compacted before its first request pays the summary, not a cold write', { plugins: [managed] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 })] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    await $.prompt.submit(prompt('hi'))
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 'comeback', 0, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 150000 }) }))
    expect(w.logs).toEqual(['No cold rewrite was detected in the reported usage. No automatic warming window was opened; /keepwarm to arm one.'])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })

  test('a second compaction in one turn does not turn the first summary into a cold write', { plugins: [managed] }, async ($, on) => {
    mock.clock(on, { now: START })
    const summary = usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 120000 })
    const w = world(on, [], { steps: [usage(), usage(), summary, usage(), summary] })
    await $.session.start(session)
    await step($, 'first', 0, 40)
    await $.turn.complete(turn())
    await step($, 'long', 0, 42)
    await step($, 'long', 1, 3)
    await step($, 'long', 2, 15)
    await step($, 'long', 3, 3)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 200000, cache_creation_input_tokens: 241000 }) }))
    expect(w.logs).toEqual([])
    expect(w.status.at(-1)).toBe(undefined)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/session     0 cold writes paid/)
  })
})

describe('always with a window of its own', () => {
  const always24h = () => new Map<string, unknown>([['always', 24 * HOUR]])

  test('/keepwarm always 24h stores the window and arms it now', async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always 24h'))
    expect(r.text).toMatch(/^keepwarm always on: every session is armed for up to 24h00m after its last turn/)
    expect(store.get('always')).toBe(24 * HOUR)
    expect(store.get('deadline:S1')).toBe(START + 24 * HOUR)
    expect(w.status.at(-1)).toBe('keepwarm 24h00m left · waiting for the first turn')
  })

  test('a stored window arms every session start at its own length', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    world(on, [], { store })
    await $.session.start(session)
    expect(store.get('deadline:S1')).toBe(START + 24 * HOUR)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/keepwarm    on, 24h00m left .*\(always\)/)
  })

  test('each turn rolls the window to at least the stored length', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = always24h()
    const w = world(on, [warm, warm], { store })
    await $.session.start(session)
    await clock.advance(20 * HOUR)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 44 * HOUR)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a break longer than six hours stays warm', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = always24h()
    const w = world(on, Array(30).fill(warm), { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(12 * HOUR)
    // Fourteen pings in twelve hours: a six-hour window would have stopped after seven.
    expect(w.forks.length).toBe(14)
    expect(store.get('deadline:S1')).toBe(START + 24 * HOUR)
  })

  test('/clear arms the new conversation at the stored length', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    let sid = 'S1'
    world(on, [warm], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    expect(store.get('deadline:S2')).toBe(START + 24 * HOUR)
  })

  test('bare /keepwarm always goes back to six hours', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    world(on, [], { store })
    await $.session.start(session)
    const r = await $.command.run(run('keepwarm', 'always'))
    expect(r.text).toMatch(/up to 6h00m after its last turn/)
    expect(store.get('always')).toBe(true)
  })

  test('the guard promises the stored length', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [], { store: always24h() })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/keepwarm will be armed for up to 24h00m, but may stop sooner at the idle spending limit\./)
  })

  test('off forgets the stored window', async ($, on) => {
    mock.clock(on, { now: START })
    const store = always24h()
    world(on, [], { store })
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'off'))
    expect(store.has('always')).toBe(false)
  })

  for (const args of ['always 30m', 'always 169h', 'always banana', 'always 0h', 'always 24h every 2m', 'always 24h 6h']) {
    test(`/keepwarm ${args} is refused and changes nothing`, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>()
      world(on, [], { store })
      await $.session.start(session)
      const r = await $.command.run(run('keepwarm', args))
      expect(r.text).toBe('always takes one window from 1h to 168h, such as always 24h')
      expect(store.has('always')).toBe(false)
      expect(store.has('deadline:S1')).toBe(false)
    })
  }

  for (const value of ['24h', 0, -HOUR, 30 * MIN, 200 * HOUR, Infinity, NaN]) {
    test(`a stored always of ${String(value)} is not a window, so keepwarm stays off`, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['always', value]])
      world(on, [], { store })
      await $.session.start(session)
      expect(store.has('deadline:S1')).toBe(false)
    })
  }
})


// The dialog beneath the mod: answers with a label, or null to dismiss it, and records each question and its options.
function answering(on: On, answer: string | null) {
  const asked: Array<{ question: string; options: string[] }> = []
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    const q = e.questions[0]!
    asked.push({ question: q.question, options: q.options.map(o => o.label) })
    if (answer === null) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [q.question]: answer } } }
  })
  return asked
}

describe('ask before a cold send', () => {
  test('Send anyway lets the same prompt through and scores the cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const r = await $.prompt.submit(prompt('hi'))
    expect(r.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(asked.length).toBe(1)
    expect(asked[0]!.question).toBe(`cache-tax: the prompt cache went cold 2h00m ago. Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Don't send saves $4.01; after Send anyway, keepwarm is armed for up to 3h00m. The cache read alone is about $0.05 per ping. Pings may stop sooner at the idle spending limit, leaving the cache to go cold. Send it anyway?`)
    expect(asked[0]!.options).toEqual(['Send anyway ($4.01)', "Don't send"])
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)\. Keepwarm armed for up to 3h00m/)
  })

  test("Don't send drops it unpaid, and the resend asks again", async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toBe('cache-tax: not sent, nothing paid ($4.01 saved). Send it again to be asked again, or /clear and start from a note.')
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toMatch(/^cache-tax: not sent, nothing paid/)
    expect(w.entered).toEqual([])
    expect(asked.length).toBe(2)
  })

  test('a dismissed dialog refuses once, and the resend goes through without asking', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/Send it again to pay it/)
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(asked.length).toBe(1)
  })

  test('warm sends are not asked about', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(30 * MIN)
    await $.prompt.submit(prompt('warm one'))
    expect(w.entered).toEqual(['warm one'])
    expect(asked.length).toBe(0)
  })

  test('guard test asks once on a warm session, priced at its context, and scores nothing', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    const r = await $.command.run(run('cache-tax', 'guard test'))
    expect(r.text).toMatch(/next prompt you send asks as if the cache were cold/)
    await $.prompt.submit(prompt('one'))
    await $.turn.complete(turn())
    await $.prompt.submit(prompt('two'))
    expect(w.entered).toEqual(['one', 'two'])
    expect(asked.map(a => a.question)).toEqual([`cache-tax test, as if the cache were cold: Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Don't send saves $4.01; after Send anyway, keepwarm is armed for up to 3h00m. The cache read alone is about $0.05 per ping. Pings may stop sooner at the idle spending limit, leaving the cache to go cold. Send it anyway?`])
    expect(asked[0]!.options).toEqual(['Send anyway ($4.01)', "Don't send"])
    const card = await $.command.run(run('cache-tax', 'status'))
    expect(card.text).toMatch(/session     0 cold writes paid/)
  })

  test('an unpriced model has no savings figure or idle spending limit in its messages', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [], { model: 'some-future-model' })
    const asked = answering(on, null)
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'some-future-model' }) }))
    await clock.advance(3 * HOUR)
    expect((await $.command.run(run('keepwarm', '1h'))).text).not.toMatch(/idle spending limit/)
    const refused = await $.prompt.submit(prompt('hi'))
    expect(refused.drop).toMatch(/keepwarm will be armed for up to 3h00m\./)
    expect(refused.drop).not.toMatch(/idle spending limit/)
    expect(asked[0]!.options).toEqual(['Send anyway', "Don't send"])
    expect(asked[0]!.question).toMatch(/at the cache-write rate = n\/a\. Don't send pays nothing; after Send anyway, keepwarm is armed for up to 3h00m\. Send it anyway\?$/)
    await $.prompt.submit(prompt('hi'))
    expect(w.entered).toEqual(['hi'])
    await $.turn.complete(turn({ usage: usage({ model: 'some-future-model', cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 201k tokens paid (n/a). Keepwarm armed for up to 3h00m. /keepwarm off to stop.')
    expect((await $.command.run(run('keepwarm', '1h'))).text).not.toMatch(/idle spending limit/)
    expect((await $.command.run(run('keepwarm', 'always'))).text).not.toMatch(/idle spending limit/)
  })

  test('a disabled Ping floor keeps the uncapped guard and cold-write wording', { options: { pingFloor: 0 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch(/keepwarm holds the cache for 3h00m at about \$0\.05 a ping, so the next break does not cost \$4\.01 again\./)
    expect(asked[0]!.question).not.toMatch(/idle spending limit/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 201k tokens paid ($4.01). Keeping the cache warm for 3h00m so it is not paid again today; /keepwarm off to stop.')
  })

  test("guard test with Don't send drops the prompt", async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard test'))
    const r = await $.prompt.submit(prompt('one'))
    expect(r.drop).toBe('cache-tax test: not sent.')
    expect(w.entered).toEqual([])
  })

  for (const [floor, asks] of [[5, false], [4, true]] as const) {
    test(`with a $${floor} floor, a $4.01 cold send is ${asks ? '' : 'not '}asked about`, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const w = world(on, [])
      const asked = answering(on, "Don't send")
      await $.session.start(session)
      await $.command.run(run('cache-tax', `guard refuse ${floor}`))
      await $.turn.complete(turn())
      await clock.advance(3 * HOUR)
      const r = await $.prompt.submit(prompt('hi'))
      expect(asked.length).toBe(asks ? 1 : 0)
      expect(r.drop).toBe(asks ? 'cache-tax: not sent, nothing paid ($4.01 saved). Send it again to be asked again, or /clear and start from a note.' : undefined)
      expect(w.entered).toEqual(asks ? [] : ['hi'])
    })
  }

  test('guard test waits for a prompt a person sent, so a notification is neither asked about nor dropped', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit({ text: 'agent finished', wait: false, origin: { kind: 'task-notification' } })).drop).toBe(undefined)
    expect(asked.length).toBe(0)
    expect((await $.prompt.submit(prompt('mine'))).drop).toBe('cache-tax test: not sent.')
    expect(asked.length).toBe(1)
    expect(w.entered).toEqual(['agent finished'])
  })

  test('/clear disarms a pending guard test', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    await $.prompt.submit(prompt('fresh'))
    expect(asked.length).toBe(0)
    expect(w.entered).toEqual(['fresh'])
  })

  test('guard test into a cache that really is cold scores the write it pays', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid/)
  })

  test('guard test into a cold cache scores a partial rewrite as the cold write it is', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.command.run(run('cache-tax', 'guard test'))
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 160000, cache_creation_input_tokens: 40000 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 40k tokens paid/)
  })

  test('guard test answered after the cache went cold meanwhile scores the write it pays', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    let answer = (_: string) => {}
    let opened = () => {}
    const open = new Promise<void>(r => { opened = r })
    on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
      const q = e.questions[0]!
      const a = await new Promise<string>(r => { answer = r; opened() })
      return { result: { questions: e.questions, answers: { [q.question]: a } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(59 * MIN)
    await $.command.run(run('cache-tax', 'guard test'))
    const pending = $.prompt.submit(prompt('hi'))
    await open
    await clock.advance(2 * MIN)
    answer('Send anyway ($4.01)')
    expect((await pending).drop).toBe(undefined)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 160000, cache_creation_input_tokens: 40000 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 40k tokens paid/)
  })

  test('a /clear while guard test reads the clock after the answer sends nothing', async ($, on) => {
    let hold: Promise<void> | null = null
    let releaseClock = () => {}
    let readHeld = () => {}
    const reading = new Promise<void>(r => { readHeld = r })
    on('clock.now', async () => {
      const h = hold
      hold = null
      if (h) { readHeld(); await h }
      return { value: START }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const w = world(on, [])
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
      const q = e.questions[0]!
      // The mod's next clock read, the one after the answer, is held.
      hold = new Promise<void>(r => { releaseClock = r })
      return { result: { questions: e.questions, answers: { [q.question]: 'Send anyway ($4.01)' } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('cache-tax', 'guard test'))
    const pending = $.prompt.submit(prompt('hi'))
    await reading
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    releaseClock()
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
  })

  test('guard test prices the send at the model selected now', async ($, on) => {
    mock.clock(on, { now: START })
    let model = 'claude-haiku-5-5'
    world(on, [], { model: () => model })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    model = 'claude-fable-5-1'
    await $.command.run(run('cache-tax', 'guard test'))
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.options).toEqual(['Send anyway ($4.01)', "Don't send"])
  })

  test('an answer that arrives after a resume moved the process sends, scores and stores nothing', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let sid = 'S1'
    const w = world(on, [], { store, sid: () => sid })
    let answer = (_: string | null) => {}
    let opened = () => {}
    const open = new Promise<void>(r => { opened = r })
    const asked: string[] = []
    on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
      const q = e.questions[0]!
      asked.push(q.question)
      const a = await new Promise<string | null>(r => { answer = r; opened() })
      if (a === null) return { deny: 'dismissed' }
      return { result: { questions: e.questions, answers: { [q.question]: a } } }
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const pending = $.prompt.submit(prompt('hi'))
    await open
    expect(asked.length).toBe(1)
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    answer(null)
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
    expect(store.has('acked:S2')).toBe(false)
    expect(store.has('acked:S1')).toBe(false)
  })

  test('a dismissed dialog stores the refusal, so a resend from a new process goes through', async ($, on) => {
    mock.clock(on, { now: 10 * HOUR })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    answering(on, null)
    await $.session.start({ ...session, isInteractive: false })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 7200, context_tokens: 200000, prompt_cache_likely_expired: true })
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    expect(store.get('acked:S1')).toBe(8 * HOUR)
  })
})

describe('the Auto keepwarm option', () => {
  const off = { options: { autoWarm: 'off' } }

  test('is on unless it is off or smart', async () => {
    expect(autoWarmFrom(undefined)).toBe('on')
    expect(autoWarmFrom({})).toBe('on')
    expect(autoWarmFrom({ autoWarm: 'on' })).toBe('on')
    expect(autoWarmFrom({ autoWarm: 'off' })).toBe('off')
    expect(autoWarmFrom({ autoWarm: 'smart' })).toBe('smart')
    expect(autoWarmFrom({ autoWarm: 'Smart' })).toBe('on')
  })

  test('off: a paid cold write is scored but does not arm keepwarm, and the refusal says so', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it, and keepwarm stays off \(\/keepwarm to arm it\)\. Or \/clear/)
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid \(\$4\.01\)/)
    expect(w.logs.at(-1)).not.toMatch(/Keeping the cache warm/)
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', 'status'))).text).toMatch(/session     1 cold write paid, \$4\.01/)
  })

  test('off: the question says keepwarm stays off after Send anyway', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on, [])
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(asked[0]!.question).toMatch(/Don't send saves \$4\.01; after Send anyway, keepwarm stays off \(\/keepwarm to arm it\)\. Send it anyway\?$/)
  })

  test('off: a window armed by hand is promised until its deadline, and keeps pinging after a paid cold write', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm, warm, warm])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '90m'))
    await clock.advance(20 * MIN)
    const forks = w.forks.length
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(asked.at(-1)?.question).toMatch(/after Send anyway, keepwarm is armed for up to 1h10m/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid/)
    expect(w.logs.at(-1)).not.toMatch(/Keeping the cache warm/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(forks + 1)
  })

  test('off: always still renews for six hours after a paid cold write and keeps pinging', off, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm, warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'always'))
    await $.command.run(run('cache-tax', 'guard warn'))
    await clock.advance(7 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.at(-1)).toMatch(/Sending anyway; keepwarm will be armed for up to 6h00m, but may stop sooner/)
    const forks = w.forks.length
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.status.at(-1)).toMatch(/^keepwarm 6h00m left/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(forks + 1)
  })
})

describe('always with a window of its own, beside the guard question', () => {
  for (const options of [{}, { autoWarm: 'off' }] as Record<string, string>[]) {
    test(`the question promises the always window (autoWarm ${JSON.stringify(options)})`, { options }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      world(on, [warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm, warm])
      const asked = answering(on, "Don't send")
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', 'always 24h'))
      // Pings hold the cache through the 24h window; it goes cold an hour after they stop.
      await clock.advance(25 * HOUR)
      await $.prompt.submit(prompt('hi'))
      expect(asked.at(-1)?.question).toMatch(/after Send anyway, keepwarm is armed for up to 24h00m/)
    })
  }
})

describe('always with a window of its own, against a finishing turn and a paid cold write', () => {
  test('always set during a running turn is renewed from that turn\'s end', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    for await (const c of $.turn.step({ turnId: 'running', index: 0, model: 'claude-fable-5-1', messageCount: 3 })) void c
    await $.command.run(run('keepwarm', 'always 1h'))
    await clock.advance(20 * MIN)
    await $.turn.complete(turn({ turnId: 'running', durationMs: 20 * MIN }))
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
  })

  test('shortening always while a turn reads the old setting leaves the new window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', 168 * HOUR]])
    let hold = false
    let release = () => {}
    let readHeld = () => {}
    const held = new Promise<void>(r => { readHeld = r })
    const w = world(on, [], {
      store,
      storeGate: async (op, key) => { if (hold && op === 'get' && key === 'always') { hold = false; readHeld(); await new Promise<void>(r => { release = r }) } },
    })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const finishing = $.turn.complete(turn())
    await held
    await $.command.run(run('keepwarm', 'always 1h'))
    release()
    await finishing
    expect(store.get('always')).toBe(HOUR)
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
    void clock
  })

  test('shortening always while a renewal waits on the clock leaves the new window, in memory and in the store', async ($, on) => {
    const now = START
    let holdNext = false
    let release = () => {}
    let readHeld = () => {}
    const held = new Promise<void>(r => { readHeld = r })
    on('clock.now', async () => {
      if (holdNext) { holdNext = false; readHeld(); await new Promise<void>(r => { release = r }) }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    const store = new Map<string, unknown>([['always', 168 * HOUR]])
    // The renewal's clock read is the one right after its read of the always setting.
    const w = world(on, [], { store, storeGate: async (op, key) => { if (op === 'get' && key === 'always' && armRead) { armRead = false; holdNext = true } } })
    let armRead = false
    await $.session.start(session)
    await $.turn.complete(turn())
    armRead = true
    const finishing = $.turn.complete(turn())
    await held
    await $.command.run(run('keepwarm', 'always 1h'))
    release()
    await finishing
    expect(store.get('always')).toBe(HOUR)
    expect(store.get('deadline:S1')).toBe(now + HOUR)
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
  })

  test('always 1h is not stretched to three hours by a paid cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm, warm, warm, warm])
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'always 1h'))
    await $.command.run(run('cache-tax', 'guard warn'))
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    expect(w.logs.at(-1)).toMatch(/keepwarm will be armed for up to 1h00m, but may stop sooner/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toMatch(/cold write of 201k tokens paid/)
    expect(w.logs.at(-1)).not.toMatch(/Keepwarm armed for up to 3h00m/)
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h00m left/)
  })
})

// A consumer seated beside the mod: the way another plugin calls the noun. `register` closes over nothing of this file.
const peek: Plugin = {
  name: 'peek',
  register(on) {
    on('command.run', { command: 'peek' }, async $ => ({ text: JSON.stringify(await $.cacheTax.status()) }))
  },
}
const peekCmd = { command: 'peek', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as unknown as CommandRunInput

describe('$.cacheTax noun', () => {
  test('status reads keepwarm off, then on with the window left', { plugins: [peek] }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const read = async () => JSON.parse(((await $.command.run(peekCmd)) as { text: string }).text)
    expect(await read()).toMatchObject({ keepwarm: 'off', leftMs: 0, cold: null, guard: 'refuse', coldWrites: 0 })
    await $.command.run(run('keepwarm', '90m'))
    await $.turn.complete(turn())
    expect(await read()).toMatchObject({ keepwarm: 'on', leftMs: 90 * MIN, cold: false })
    // The time to the next ping is not part of the contract: it would need the real schedule, not the ping period.
    expect('nextPingMs' in await read()).toBe(false)
  })

  test('status names the always window and the guard floor', { plugins: [peek] }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start({ ...session, surface: 'terminal', isInteractive: true })
    const read = async () => JSON.parse(((await $.command.run(peekCmd)) as { text: string }).text)
    expect(await read()).toMatchObject({ always: false, alwaysMs: null, autoWarm: true, guard: 'refuse', guardFloorUsd: null })
    await $.command.run(run('keepwarm', 'always 24h'))
    await $.command.run(run('cache-tax', 'guard refuse 5'))
    expect(await read()).toMatchObject({ always: true, alwaysMs: 24 * HOUR, guard: 'refuse', guardFloorUsd: 5 })
    await $.command.run(run('cache-tax', 'guard warn'))
    expect(await read()).toMatchObject({ guard: 'warn', guardFloorUsd: null })
  })
})

describe('limiting ping spend during an idle break', () => {
  // 20k of context re-writes for $0.40 on Fable 5.1. A ping that reads it and thinks 5,000 tokens costs $0.26, and twice
  // that is more than the rewrite; one that answers in a token costs half a cent.
  const small = { live: { tokens: 20000 } }
  const dear: ForkAnswer = { read: 20000, write: 0, out: 5000 }
  const cheap: ForkAnswer = { read: 20000, write: 0, out: 1 }
  const skipped = (logs: string[]) => logs.filter(line => /skipped a ping/.test(line))

  test('caps a long break, exposes the skip, and a main turn resets the budget', { plugins: [peek] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array.from({ length: 60 }, () => warm), { model: 'claude-opus-5-5', live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    await $.command.run(run('keepwarm', 'always 48h'))
    await clock.advance(24 * HOUR)
    expect(w.forks.length).toBe(19)
    const before = JSON.parse((await $.command.run(peekCmd)).text!)
    expect(before.pingSkipped).toBe(true)
    expect(Math.abs(before.idlePingUsd - 19 * 0.040028) < 1e-6).toBe(true)
    await $.turn.complete(turn({ usage: undefined, reason: 'error', isAborted: true }))
    expect(JSON.parse((await $.command.run(peekCmd)).text!).pingSkipped).toBe(true)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-5' }) }))
    const reset = JSON.parse((await $.command.run(peekCmd)).text!)
    expect(reset).toMatchObject({ pingSkipped: false, idlePingUsd: 0 })
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(20)
  })

  test('an expensive outlier does not price every later break', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [cheap, dear, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual([])
  })

  for (const action of ['stop', 'turn'] as const) {
    test(`a billed ping finishing after ${action} is charged only to its own break`, { plugins: [peek] }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let calls = 0
      let release = () => {}
      let opened = () => {}
      const waiting = new Promise<void>(resolve => { opened = resolve })
      const w = world(on, [cheap, dear, cheap], { ...small, gate: async () => {
        if (++calls === 2) await new Promise<void>(resolve => { release = resolve; opened() })
      } })
      await $.session.start(session)
      await $.turn.complete(turn())
      await $.command.run(run('keepwarm', '6h'))
      await clock.advance(50 * MIN)
      const advance = clock.advance(50 * MIN)
      await waiting
      if (action === 'stop') await $.command.run(run('keepwarm', 'off'))
      else await $.turn.complete(turn())
      release()
      await advance
      const status = JSON.parse((await $.command.run(peekCmd)).text!)
      if (action === 'stop') {
        expect(status.idlePingUsd > 0.26).toBe(true)
        await $.command.run(run('keepwarm', '6h'))
        expect(JSON.parse((await $.command.run(peekCmd)).text!).idlePingUsd > 0.26).toBe(true)
        expect(w.forks.length).toBe(2)
      } else {
        expect(status.idlePingUsd).toBe(0)
        await clock.advance(50 * MIN)
        expect(w.forks.length).toBe(3)
      }
    })
  }

  test('a failed ping with reported usage still consumes the idle budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const failed: ForkAnswer = { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage: usage({ cache_read_input_tokens: 20000, cache_creation_input_tokens: 0, output_tokens: 5000 }) }
    const w = world(on, [cheap, failed, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(101 * MIN)
    expect(w.forks.length).toBe(2)
    expect(skipped(w.logs).length).toBe(1)
  })

  test('re-arming without a main turn cannot reset the spent budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, Array.from({ length: 60 }, () => warm), { model: 'claude-opus-5-5', live: { tokens: 200000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(950 * MIN)
    expect(w.forks.length).toBe(19)
    await $.command.run(run('keepwarm', 'off'))
    await $.command.run(run('keepwarm', '48h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(19)
    expect(skipped(w.logs).length).toBe(1)
  })

  test('prices the next ping at the live model even without a main turn', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = 'claude-fable-5-1'
    const w = world(on, [cheap, cheap], { ...small, model: () => model })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    model = 'claude-haiku-5-5'
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs)[0]).toMatch(/rewrite \(\$0\.00\)/)
  })

  test('off during the new model read cancels the pending ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [cheap], { ...small, modelGate: async () => {
      if (hold) await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    hold = true
    const advance = clock.advance(50 * MIN)
    await waiting
    await $.command.run(run('keepwarm', 'off'))
    release()
    await advance
    expect(w.forks.length).toBe(0)
    expect(w.status.at(-1)).toBe(undefined)
  })

  test('the Ping floor is a number of 0 or more, else 2', async () => {
    expect(pingFloorFrom(undefined)).toBe(2)
    expect(pingFloorFrom({})).toBe(2)
    expect(pingFloorFrom({ pingFloor: 0 })).toBe(0)
    expect(pingFloorFrom({ pingFloor: 1.5 })).toBe(1.5)
    expect(pingFloorFrom({ pingFloor: -1 })).toBe(2)
    expect(pingFloorFrom({ pingFloor: '3' })).toBe(2)
  })

  test('skips at the budget, says why, and lets the cache go cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    // No receipt yet: the first ping always goes out.
    expect(w.forks.length).toBe(1)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs)).toEqual(['keepwarm skipped a ping: this break spent $0.26; the next ping is estimated at $0.26, reaching the rewrite ($0.40) divided by 2. The cache is left to go cold; your next turn starts a new budget. Ping floor 0 disables this limit.'])
    expect(w.status.at(-1)).toBe('keepwarm 4h20m left · ping skipped, idle budget $0.20 reached · last ping read 20k $0.26 · 20k tokens · 1h rewrite up to $0.40')
    // The skip waits for the cold mark, an hour after the last ping, and sends nothing on the way.
    await clock.advance(10 * MIN)
    expect(w.status.at(-1)).toMatch(/· cold now, first ping 50m after the next turn/)
    await clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(2)
  })

  test('pings while spend including the next estimate stays within budget', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [cheap, cheap, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(150 * MIN)
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual([])
  })

  test('says the reason once per idle break', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    expect(skipped(w.logs).length).toBe(1)
    // Each turn starts another budget, even when its first ping is already too expensive.
    for (let i = 0; i < 2; i++) {
      await clock.advance(5 * MIN)
      await $.turn.complete(turn())
      await clock.advance(50 * MIN)
      expect(w.status.at(-1)).toMatch(/· ping skipped/)
    }
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(3)
  })

  test('the Ping floor option divides the rewrite into a budget', { options: { pingFloor: 100 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [cheap, cheap], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs)[0]).toMatch(/next ping is estimated at \$0\.01, reaching the rewrite \(\$0\.40\) divided by 100/)
  })

  test('a Ping floor of 0 never skips', { options: { pingFloor: 0 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(150 * MIN)
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual([])
  })

  // The receipt priced the context and model of its own moment: a ping now reads today's context at today's prices.
  test('after a compaction, a ping is priced at the smaller context, not at the old receipt', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 200000 }
    const opus = usage({ model: 'claude-opus-5' })
    const w = world(on, [{ read: 200000, write: 0 }, { read: 15000, write: 0 }], { live, model: 'claude-opus-5' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: opus }))
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    live.tokens = 15000
    await $.turn.complete(turn({ usage: opus }))
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('after a compaction, the last ping\'s cache write is capped at what a warm ping writes against the smaller context', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 400000 }
    // Still warm: a write under a tenth of the read.
    const w = world(on, [{ read: 400000, write: 30000 }, { read: 40000, write: 0 }], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    live.tokens = 40000
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('after a switch to a cheaper model, a ping is priced at the new model, not at the old receipt', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 80000, write: 0 }, { read: 80000, write: 0 }], { live: { tokens: 80000 }, model: 'claude-opus-5' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5' }) }))
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('an unknown context is no cheap rewrite: the ping goes out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live: { tokens?: number } = { tokens: 20000 }
    const w = world(on, [dear, dear], { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    // A compaction zeroes the context, and a turn that reports no usage leaves it at zero.
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    live.tokens = undefined
    await $.turn.complete(turn({ usage: undefined }))
    await clock.advance(50 * MIN)
    expect(skipped(w.logs)).toEqual([])
    expect(w.forks.length).toBe(2)
  })

  test('/keepwarm off while a skip waits for the cold mark: nothing pings, and a later window says it again', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear], small)
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(100 * MIN)
    expect(skipped(w.logs).length).toBe(1)
    await clock.advance(5 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    expect(w.status.at(-1)).toBe(undefined)
    await clock.advance(HOUR)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(2)
  })

  test('/clear while a skip waits: the receipt priced the old conversation, so the new one\'s first ping goes out', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['always', true]])
    let sid = 'S1'
    const w = world(on, [dear, dear], { ...small, store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(100 * MIN)
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(1)
    await clock.advance(5 * MIN)
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ source: 'clear' })
    await $.prompt.submit(prompt('hello'))
    await $.turn.complete(turn())
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.status.at(-1)).toMatch(/· ping in 50m · last ping read 20k \$0\.26/)
  })
})

describe('compaction with receipt accounting', () => {
  const step = async ($: Engine, index: number, messageCount = 40) => {
    for await (const chunk of $.turn.step({ turnId: 'combined', index, model: 'claude-fable-5-1', messageCount })) void chunk
  }

  test('a short window uses the ready post-compaction prefix when describing its first ping', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 30000, write: 0 }], { steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 0, 3)
    await clock.advance(49 * MIN)
    expect((await $.command.run(run('keepwarm', '2m'))).text).toMatch(/^keepwarm on for 2m, a ping 50m after each idle stretch/)
    await clock.advance(MIN)
    expect(w.forks.length).toBe(1)
  })

  test('off during the first request clock read prevents completion from reopening warming', async ($, on) => {
    let hold = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    on('clock.now', async () => {
      if (hold) {
        hold = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      return { value: START }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    const w = world(on, [], { steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    hold = true
    const pending = step($, 0)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
  })

  test('off during a paid request preserves its rewrite receipt without arming', async ($, on) => {
    mock.clock(on, { now: START })
    let calls = 0
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { live: { tokens: 200000 }, steps: [usage(), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 })], stepGate: async () => {
      if (++calls === 2) await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    const pending = step($, 1)
    await held
    await $.command.run(run('keepwarm', 'off'))
    release()
    await pending
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 200500 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 200k tokens paid ($4.00).')
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('a paid rewrite before compaction retains its original context after warming resumes', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [{ read: 30000, write: 0 }], { steps: [usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '3h'))
    await step($, 0)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 1, 3)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 230000 }) }))
    expect(w.logs.at(-1)).toMatch(/^cold write of 200k tokens paid \(\$4\.00\)/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/1 cold write paid/)
  })

  test('a full cache hit with a large write before compaction does not become a rewrite', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [warm], { steps: [usage({ cache_creation_input_tokens: 200000 }), usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 30000 })] })
    await $.session.start(session)
    await $.turn.complete(turn())
    await step($, 0)
    await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    await step($, 1, 3)
    await $.turn.complete(turn({ usage: usage({ cache_creation_input_tokens: 230000 }) }))
    expect(w.logs).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/0 cold writes paid/)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
  })
})

describe('display option', () => {
  const armed = async ($: Engine, surface: 'terminal' | 'desktop' = 'terminal') => {
    await $.session.start({ ...session, surface, isInteractive: true })
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', '90m'))
  }

  test('band (the default) draws the row above the prompt', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await armed($)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBeTruthy()
  })

  for (const surface of ['terminal', 'desktop'] as const) test(`status moves the state to the ${surface} status entry and draws no row`, { options: { display: 'status' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await armed($, surface)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface, component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Image' })).toBe(undefined)
    expect(await ui.find({ type: 'Svg' })).toBe(undefined)
    expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBe(undefined)
    expect(await ui.find({ text: 'cache-tax' })).toBe(undefined)
    expect(w.status.at(-1)).toBe('cache-tax · warm · keepwarm 1h30m left · ping in 50m · 201k tokens · 1h rewrite up to $4.01')
    await $.turn.complete(turn({ usage: usage({ model: 'unpriced-test-model' }) }))
    expect(w.status.at(-1)).toContain('201k tokens')
    expect(w.status.at(-1)).not.toContain('1h rewrite')
    await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'summary', toolUses: [] }] })
    expect(w.status.at(-1)).not.toContain('tokens')
  })

  test('off is not a choice: it falls back to the band, so running pings always show', { options: { display: 'off' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await armed($)
    const ui = await $.ui.mount({ plugin: 'cache-tax', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    expect(await ui.find({ type: 'Text', text: /^\[>\]$/ })).toBeTruthy()
    expect(w.status.every(text => text === undefined)).toBe(true)
  })
})

describe('a pause stored under smart, while Auto keepwarm is set to something else', () => {
  // A /keepwarm off under smart stored this pause; the option was then changed. The option is fixed for each test, so the
  // first two tests run on this one store, in order, as two processes would.
  const handed = new Map<string, unknown>([['paused:S1', true]])

  test('an arming /keepwarm under Auto keepwarm on takes the stored pause off', { options: { autoWarm: 'on' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [], { store: handed })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '1h'))
    expect(handed.has('paused:S1')).toBe(false)
  })

  test('back under smart, a restart that resumes the conversation arms smart again', { options: { autoWarm: 'smart' } }, async ($, on) => {
    mock.clock(on, { now: START + 2 * HOUR })
    const w = world(on, [warm], { store: handed })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 2 * 3600, context_tokens: 200000, prompt_cache_likely_expired: true })
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
  })

  for (const autoWarm of ['on', 'off'] as const) {
    test(`under Auto keepwarm ${autoWarm}, an arming /keepwarm takes a stored pause off and /keepwarm off stores none`, { options: { autoWarm } }, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['paused:S1', true]])
      world(on, [], { store })
      await $.session.start(session)
      await $.command.run(run('keepwarm', 'off'))
      expect(store.get('paused:S1')).toBe(true)
      await $.command.run(run('keepwarm', 'always'))
      expect(store.has('paused:S1')).toBe(false)
      await $.command.run(run('keepwarm', 'off'))
      expect(store.has('paused:S1')).toBe(false)
    })
  }
})

describe('smart Auto keepwarm', () => {
  // 200,502 tokens on Fable 5.1: a $4.01 rewrite and a $0.05 read. The default Ping floor of 2 makes a $2.01 budget, 40
  // reads, so 39 pings stay under it: a window of 39 periods and half of one more, 32h55m.
  const smart = { options: { autoWarm: 'smart' } }
  const dear: ForkAnswer = { read: 200000, write: 0, out: 20000 }
  const skipped = (logs: string[]) => logs.filter(line => /skipped a ping/.test(line))
  const warms = (n: number): ForkAnswer[] => Array.from({ length: n }, () => warm)

  test('on, the default, still waits for a paid cold write', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(3))
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('arms after the first warm turn, before any cold write is paid', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(3))
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left · ping in 50m/)
    await clock.advance(150 * MIN)
    expect(w.forks.length).toBe(3)
    expect(w.logs.filter(line => /cold write/.test(line))).toEqual([])
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/\nsmart       after each turn, up to 39 pings \(32h55m\) while this break's spend stays under \$2\.01, against a \$4\.01 rewrite\n/)
  })

  test('opens its window on Opus 5.6, which 2.5.3 had no price row for', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(1), { model: 'claude-opus-5-6' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-opus-5-6' }) }))
    expect(w.status.at(-1)).toMatch(/^keepwarm 16h15m left · ping in 50m/)
    await clock.advance(50 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('each turn renews the window from its own end', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(20))
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(10 * HOUR)
    expect(w.forks.length).toBe(12)
    expect(w.status.at(-1)).toMatch(/^keepwarm 22h55m left/)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left · ping in 50m/)
  })

  test('a context under 50k tokens opens no window and sends no ping', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(3), { live: { tokens: 20000 } })
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/\nsmart       waits for a context of 50,000 tokens/)
  })

  test('a model with no price row opens no window', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(3), { model: 'claude-unknown-9' })
    await $.session.start(session)
    await $.turn.complete(turn({ usage: usage({ model: 'claude-unknown-9' }) }))
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/\nsmart       no window: this model has no price row to compare/)
  })

  test('stops at the idle budget, then the guard and the paid write name the smart window', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear])
    const asked = answering(on, 'Send anyway ($4.01)')
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(100 * MIN)
    // No receipt before the first ping, so it goes out at $1.05; a second would pass the $2.01 budget.
    expect(w.forks.length).toBe(1)
    expect(skipped(w.logs).length).toBe(1)
    expect(skipped(w.logs)[0]).toMatch(/reaching the rewrite \(\$4\.01\) divided by 2\./)
    await clock.advance(80 * MIN)
    // The $1.05 receipt leaves room for one ping under the budget, so the next turn sizes smart's window to one period and a half.
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(asked.at(-1)?.question).toMatch(/after Send anyway, keepwarm is armed for up to 1h15m\. .*Pings may stop sooner at the idle spending limit/)
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200502 }) }))
    expect(w.logs.at(-1)).toBe('cold write of 201k tokens paid ($4.01). Smart keepwarm holds the cache for up to 1h15m, while pings cost less than paying this again; /keepwarm off to stop.')
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h15m left/)
  })

  test('each turn sizes its own window again: a dearer receipt shortens it', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear])
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
    await clock.advance(60 * MIN)
    expect(w.forks.length).toBe(1)
    // The first $1.05 receipt leaves one ping under the $2.01 budget: one period and half of another, not the 31h55m left.
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 1h15m left · ping in 50m/)
  })

  test('a context that falls under 50k tokens closes its own window and says why', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 200502 }
    const w = world(on, warms(3), { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
    live.tokens = 30000
    await $.turn.complete(turn())
    expect(w.logs).toContain('smart keepwarm closed its window after this turn: waits for a context of 50,000 tokens; below that a rewrite costs little.')
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm is off\nsmart       waits for a context of 50,000 tokens/)
    await clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('a window armed by hand stays when the context falls under 50k tokens', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const live = { tokens: 200502 }
    const w = world(on, [], { live })
    await $.session.start(session)
    await $.command.run(run('keepwarm', '48h'))
    live.tokens = 30000
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 2d 0h left/)
    expect(w.logs.filter(line => /closed its window/.test(line))).toEqual([])
  })

  test("a window carried through an in-process resume stays smart's own", smart, async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    const live = { tokens: 200502 }
    const w = world(on, warms(3), { sid: () => sid, live })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    live.tokens = 30000
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 0, context_tokens: 30000 })
    await $.turn.complete(turn())
    expect(w.logs).toContain('smart keepwarm closed its window after this turn: waits for a context of 50,000 tokens; below that a rewrite costs little.')
  })

  test('/keepwarm status and an arming /keepwarm say what smart keepwarm does', smart, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, warms(3))
    await $.session.start(session)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off\nsmart       waits for a context of 50,000 tokens; below that a rewrite costs little')
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm 32h55m left · ping in 50m\n' +
      "smart       after each turn, up to 39 pings (32h55m) while this break's spend stays under $2.01, against a $4.01 rewrite\n" +
      "window      smart keepwarm's, sized again after each turn\n" +
      'this break  $0.00 of $2.01 spent on pings')
    expect((await $.command.run(run('keepwarm', '1h'))).text).toMatch(/\nwindow      armed by hand; a turn hands it to smart keepwarm once smart's is longer\n/)
    expect((await $.command.run(run('keepwarm', 'always'))).text).toMatch(/\nsmart       always is on, so its window governs$/)
  })

  test('without smart, /keepwarm status says nothing about it', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off')
  })

  test('with Ping floor 0, pings stop at break-even instead of running on', { options: { autoWarm: 'smart', pingFloor: 0 } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, [dear, dear, dear, dear, dear])
    await $.session.start(session)
    await $.turn.complete(turn())
    // Break-even at the read rate: ($4.01 - $0.05) / $0.05 = 79 reads, so 78 pings and half a period, 65h25m.
    expect(w.status.at(-1)).toMatch(/^keepwarm 2d 17h left/)
    await clock.advance(200 * MIN)
    // Each receipt says $1.05: three stay under the $3.96 a return would save, a fourth would not.
    expect(w.forks.length).toBe(3)
    expect(skipped(w.logs)).toEqual(['keepwarm skipped a ping: this break spent $3.15; the next ping is estimated at $1.05, reaching break-even, the rewrite ($4.01) less the warm read it replaces. ' +
      'The cache is left to go cold; your next turn starts a new budget. Smart keepwarm never pings past it.'])
  })

  test('/keepwarm off pauses it for the session until an arming /keepwarm', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(3))
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off; smart keepwarm waits for your next /keepwarm in this session')
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/\nsmart       paused in this session by \/keepwarm off;/)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
  })

  test('/keepwarm off stores the pause under the conversation; status leaves it, an arming /keepwarm takes it off', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, warms(1), { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.command.run(run('keepwarm', 'off'))
    expect(store.get('paused:S1')).toBe(true)
    await $.command.run(run('keepwarm', 'status'))
    expect(store.get('paused:S1')).toBe(true)
    await $.command.run(run('keepwarm', '1h'))
    expect(store.has('paused:S1')).toBe(false)
    await $.command.run(run('keepwarm', 'off'))
    await $.command.run(run('keepwarm', 'always'))
    expect(store.has('paused:S1')).toBe(false)
  })

  test('a restart that resumes the conversation keeps smart paused: the first turn back arms nothing, says nothing', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START + 2 * HOUR })
    const store = new Map<string, unknown>([['paused:S1', true]])
    const w = world(on, warms(2), { store })
    await $.session.start(session)
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 2 * 3600, context_tokens: 200000, prompt_cache_likely_expired: true })
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.filter(line => /^smart keepwarm is on/.test(line))).toEqual([])
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off\nsmart       paused in this session by /keepwarm off; the next arming /keepwarm resumes it')
    await $.command.run(run('keepwarm', '1h'))
    expect(store.has('paused:S1')).toBe(false)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
  })

  test('the CLI\'s classic resume before session.start leaves the stored pause for the start to read', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START + 2 * HOUR })
    const store = new Map<string, unknown>([['paused:S1', true]])
    const w = world(on, warms(2), { store })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 2 * 3600, context_tokens: 200000, prompt_cache_likely_expired: true })
    await $.session.start(session)
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(store.get('paused:S1')).toBe(true)
  })

  for (const [name, value, fail] of [['a word', 'yes', false], ['a failed read', true, true]] as const) {
    test(`${name} where the pause belongs pauses nothing`, smart, async ($, on) => {
      mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['paused:S1', value]])
      const w = world(on, warms(1), { store, storeGate: async (op, key) => { if (fail && op === 'get' && key === 'paused:S1') throw new Error('store down') } })
      await $.session.start(session)
      await $.turn.complete(turn())
      expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
    })
  }

  test('an arming /keepwarm while the start still reads the pause wins over it', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['paused:S1', true]])
    const entered = latch(), release = latch()
    const w = world(on, warms(1), { store, storeGate: async (op, key) => {
      if (op === 'get' && key === 'paused:S1') { entered.open(); await release.wait }
    } })
    const starting = $.session.start(session)
    await entered.wait
    await $.command.run(run('keepwarm', '1h'))
    release.open()
    await starting
    expect(store.has('paused:S1')).toBe(false)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
  })

  for (const [name, end] of [
    ['/clear', async ($: Parameters<TestBody>[0]) => {
      await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
      await $.classic.SessionStart({ source: 'clear' })
    }],
    ['an in-process resume', async ($: Parameters<TestBody>[0]) => {
      await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S2' } })
      await $.classic.SessionStart({ session_id: 'S2', source: 'resume' })
    }],
  ] as const) {
    test(`${name} hands the process's pause on to the next conversation, and its absence to one with no pause of its own`, smart, async ($, on) => {
      mock.clock(on, { now: START })
      let sid = 'S1'
      const store = new Map<string, unknown>()
      world(on, [], { store, sid: () => sid })
      await $.session.start(session)
      await $.command.run(run('keepwarm', 'off'))
      sid = 'S2'
      await end($)
      expect(store.has('paused:S1')).toBe(false)
      expect(store.get('paused:S2')).toBe(true)
      // Unpaused again, the process hands on no pause, and S3 has none of its own.
      await $.command.run(run('keepwarm', '1h'))
      sid = 'S3'
      await $.session.end({ reason: 'resume', sessionId: 'S2', resume: { id: 'S3' } })
      await $.classic.SessionStart({ session_id: 'S3', source: 'resume' })
      expect([...store.keys()].filter(key => key.startsWith('paused:'))).toEqual([])
      expect((await $.command.run(run('keepwarm', 'status'))).text).not.toMatch(/paused/)
      // Back in S1, which a process that has since ended paused: an in-process resume keeps that pause too.
      store.set('paused:S1', true)
      sid = 'S1'
      await $.session.end({ reason: 'resume', sessionId: 'S3', resume: { id: 'S1' } })
      await $.classic.SessionStart({ session_id: 'S1', source: 'resume' })
      expect([...store.keys()].filter(key => key.startsWith('paused:'))).toEqual(['paused:S1'])
      expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/\nsmart       paused in this session by \/keepwarm off/)
    })
  }

  test('a new process that opens a paused conversation with an in-process resume keeps it paused: the first turn back arms nothing, says nothing', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START + 2 * HOUR })
    let sid = 'S0'
    const store = new Map<string, unknown>([['paused:S1', true]])
    const w = world(on, warms(3), { store, sid: () => sid })
    await $.session.start(session)
    sid = 'S1'
    await $.session.end({ reason: 'resume', sessionId: 'S0', resume: { id: 'S1' } })
    await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 2 * 3600, context_tokens: 200000, prompt_cache_likely_expired: true })
    if ((await $.prompt.submit(prompt('continue'))).drop !== undefined) await $.prompt.submit(prompt('continue'))
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(store.get('paused:S1')).toBe(true)
    expect(store.has('deadline:S1')).toBe(false)
    expect(w.logs.filter(line => /^smart keepwarm is on/.test(line))).toEqual([])
    await $.command.run(run('keepwarm', '1h'))
    expect(store.has('paused:S1')).toBe(false)
  })

  for (const [name, arm, carried] of [
    ["smart's own window from the conversation that ended is closed", async ($: Parameters<TestBody>[0]) => { await $.turn.complete(turn()) }, false],
    ['a window armed by hand is carried as before', async ($: Parameters<TestBody>[0]) => { await $.command.run(run('keepwarm', '2h')) }, true],
  ] as const) {
    test(`resumed in-process into a conversation paused in an earlier process, ${name}`, smart, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      let sid = 'S0'
      const store = new Map<string, unknown>([['paused:S1', true]])
      const w = world(on, warms(3), { store, sid: () => sid })
      await $.session.start(session)
      await arm($)
      expect(store.has('deadline:S0')).toBe(true)
      sid = 'S1'
      await $.session.end({ reason: 'resume', sessionId: 'S0', resume: { id: 'S1' } })
      // S1's cache was touched just now, so a window carried into it has something to ping.
      await $.classic.SessionStart({ session_id: 'S1', source: 'resume', seconds_since_last_response: 0, context_tokens: 200000 })
      expect(store.has('deadline:S1')).toBe(carried)
      expect(store.has('smart:S1')).toBe(false)
      await clock.advance(HOUR)
      expect(w.forks.length).toBe(carried ? 1 : 0)
      expect(store.get('paused:S1')).toBe(true)
    })
  }

  test('an arming /keepwarm while an in-process resume reads the pause wins over it', smart, async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S0'
    const store = new Map<string, unknown>([['paused:S1', true]])
    const entered = latch(), release = latch()
    const w = world(on, warms(1), { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'get' && key === 'paused:S1') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    sid = 'S1'
    await $.session.end({ reason: 'resume', sessionId: 'S0', resume: { id: 'S1' } })
    const resuming = $.classic.SessionStart({ session_id: 'S1', source: 'resume' })
    await entered.wait
    await $.command.run(run('keepwarm', '1h'))
    release.open()
    await resuming
    expect(store.has('paused:S1')).toBe(false)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
  })

  test('a turn that opens smart\'s window while an in-process resume reads the pause wins over it, as at session.start', smart, async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S0'
    const store = new Map<string, unknown>([['paused:S1', true]])
    const entered = latch(), release = latch()
    const w = world(on, warms(1), { store, sid: () => sid, storeGate: async (op, key) => {
      if (op === 'get' && key === 'paused:S1') { entered.open(); await release.wait }
    } })
    await $.session.start(session)
    sid = 'S1'
    await $.session.end({ reason: 'resume', sessionId: 'S0', resume: { id: 'S1' } })
    const resuming = $.classic.SessionStart({ session_id: 'S1', source: 'resume' })
    await entered.wait
    await $.turn.complete(turn())
    release.open()
    await resuming
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
    expect((await $.command.run(run('keepwarm', 'status'))).text).not.toMatch(/paused/)
  })

  for (const [name, value, fail] of [['a word', 'yes', false], ['a failed read', true, true]] as const) {
    test(`${name} where an in-process resume looks for the pause pauses nothing, and the window still moves to the new id`, smart, async ($, on) => {
      mock.clock(on, { now: START })
      let sid = 'S0'
      const store = new Map<string, unknown>([['paused:S1', value]])
      const w = world(on, warms(1), { store, sid: () => sid, storeGate: async (op, key) => { if (fail && op === 'get' && key === 'paused:S1') throw new Error('store down') } })
      await $.session.start(session)
      await $.command.run(run('keepwarm', '2h'))
      sid = 'S1'
      await $.session.end({ reason: 'resume', sessionId: 'S0', resume: { id: 'S1' } })
      await $.classic.SessionStart({ session_id: 'S1', source: 'resume' })
      expect(store.get('deadline:S1')).toBe(START + 2 * HOUR)
      await $.turn.complete(turn())
      expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
    })
  }

  test('a longer window armed by hand stays', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.command.run(run('keepwarm', '48h'))
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 2d 0h left/)
  })

  test('always governs while it is on', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, [])
    await $.session.start(session)
    await $.command.run(run('keepwarm', 'always'))
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 6h00m left/)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/\nsmart       always is on, so its window governs/)
  })

  test('the status noun names the mode and the window', { plugins: [peek], options: { autoWarm: 'smart' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, [])
    await $.session.start(session)
    const read = async () => JSON.parse(((await $.command.run(peekCmd)) as { text: string }).text)
    expect(await read()).toMatchObject({ autoWarm: true, autoWarmMode: 'smart', keepwarm: 'off' })
    await $.turn.complete(turn())
    expect(await read()).toMatchObject({ keepwarm: 'on', leftMs: 32 * HOUR + 55 * MIN })
  })

  test("its window stores whose it is, and a window armed by hand or an off takes that off the store", smart, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    world(on, [], { store })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(store.get('deadline:S1')).toBe(START + 32 * HOUR + 55 * MIN)
    expect(store.get('smart:S1')).toBe(START + 32 * HOUR + 55 * MIN)
    await $.command.run(run('keepwarm', '48h'))
    expect(store.get('deadline:S1')).toBe(START + 48 * HOUR)
    expect(store.has('smart:S1')).toBe(false)
    // Smart's 32h55m is shorter than the 48 hours armed by hand, so the window is not handed back.
    await $.turn.complete(turn())
    expect(store.has('smart:S1')).toBe(false)
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    expect(store.get('smart:S1')).toBe(START + 32 * HOUR + 55 * MIN)
    await $.command.run(run('keepwarm', 'off'))
    // Only the pause is left, for a restart that resumes this conversation.
    expect([...store.keys()]).toEqual(['paused:S1'])
  })

  test("a window restored after a restart is still smart's own, so the first turn back sizes it again", smart, async ($, on) => {
    mock.clock(on, { now: START })
    const deadline = START + 30 * HOUR
    const store = new Map<string, unknown>([['deadline:S1', deadline], ['smart:S1', deadline]])
    const w = world(on, [], { store, live: { tokens: 30000 } })
    await $.session.start(session)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm 30h00m left · waiting for the first turn\n(.*\n)?window      smart keepwarm's, sized again after each turn/)
    expect(store.get('smart:S1')).toBe(deadline)
    await $.turn.complete(turn())
    expect(w.logs).toContain('smart keepwarm closed its window after this turn: waits for a context of 50,000 tokens; below that a rewrite costs little.')
    expect([...store.keys()]).toEqual([])
  })

  test('a restored window whose stored ownership names another deadline counts as armed by hand', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START + 30 * HOUR], ['smart:S1', START + 29 * HOUR]])
    const w = world(on, [], { store, live: { tokens: 30000 } })
    await $.session.start(session)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/\nwindow      armed by hand; a turn hands it to smart keepwarm once smart's is longer/)
    expect(store.has('smart:S1')).toBe(false)
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 30h00m left/)
    expect(w.logs.filter(line => /closed its window/.test(line))).toEqual([])
    expect(store.get('deadline:S1')).toBe(START + 30 * HOUR)
  })

  test('with Auto keepwarm no longer smart at the restart, the restored window counts as armed by hand and its stored ownership goes', async ($, on) => {
    mock.clock(on, { now: START })
    const deadline = START + 30 * HOUR
    const store = new Map<string, unknown>([['deadline:S1', deadline], ['smart:S1', deadline]])
    world(on, [], { store })
    await $.session.start(session)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm 30h00m left · waiting for the first turn')
    expect([...store.keys()]).toEqual(['deadline:S1'])
  })

  test('ownership moves to the new id with a window carried through an in-process resume', smart, async ($, on) => {
    mock.clock(on, { now: START })
    let sid = 'S1'
    const store = new Map<string, unknown>()
    world(on, [], { store, sid: () => sid })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect([...store.keys()].sort()).toEqual(['deadline:S1', 'smart:S1'])
    await $.session.end({ reason: 'resume', sessionId: 'S1', resume: { id: 'S1' } })
    sid = 'S2'
    await $.classic.SessionStart({ session_id: 'S2', source: 'resume', seconds_since_last_response: 0, context_tokens: 200502 })
    expect([...store.keys()].sort()).toEqual(['deadline:S2', 'smart:S2'])
    expect(store.get('smart:S2')).toBe(START + 32 * HOUR + 55 * MIN)
    expect(store.get('deadline:S2')).toBe(START + 32 * HOUR + 55 * MIN)
  })

  test("a dead window's stored ownership goes at start even when the read of it fails", smart, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START - MIN], ['smart:S1', START - MIN]])
    world(on, [], { store, storeGate: async (op, key) => { if (op === 'get' && key === 'smart:S1') throw new Error('unreadable') } })
    await $.session.start(session)
    expect([...store.keys()]).toEqual([])
  })

  test("this session's own ended window is cleared on start, its stored ownership with it", smart, async ($, on) => {
    mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['deadline:S1', START - MIN], ['smart:S1', START - MIN], ['smart:other', START + HOUR]])
    world(on, [], { store })
    await $.session.start(session)
    expect([...store.keys()]).toEqual(['smart:other'])
  })

  test('a /keepwarm off while the stored ownership is still being read at start is not undone by the restore', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const deadline = START + 30 * HOUR
    const store = new Map<string, unknown>([['deadline:S1', deadline], ['smart:S1', deadline]])
    const entered = latch(), release = latch()
    const w = world(on, warms(1), { store, storeGate: async (op, key) => {
      if (op === 'get' && key === 'smart:S1') { entered.open(); await release.wait }
    } })
    const starting = $.session.start(session)
    await entered.wait
    expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off; smart keepwarm waits for your next /keepwarm in this session')
    release.open()
    await starting
    expect([...store.keys()]).toEqual(['paused:S1'])
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/^keepwarm is off\n/)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })
})

describe('smart keepwarm says so at its first window', () => {
  const smart = { options: { autoWarm: 'smart' } }
  const warms = (n: number): ForkAnswer[] => Array.from({ length: n }, () => warm)
  const notice = "smart keepwarm is on: this conversation's 200,502 tokens now cost more to re-write after a break ($4.01) than to keep warm (about $0.05 a ping), " +
    'so up to 39 pings (32h55m) a break keep it warm, within $2.01. /keepwarm off stops it in this session.'
  const told = (logs: string[]) => logs.filter(line => line.startsWith('smart keepwarm is on:'))
  // A dialog nobody answers, as a person away from the keyboard: anything that opened one would hold the session here.
  function unanswered(on: On) {
    const opened: string[] = []
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
      opened.push(e.questions[0]!.question)
      return new Promise<never>(() => {})
    })
    return opened
  }

  test('says it once, at the turn where the rewrite first outgrows the pings', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const live = { tokens: 20000 }
    const w = world(on, warms(6), { live })
    await $.session.start(session)
    await $.turn.complete(turn())
    expect(told(w.logs)).toEqual([])
    live.tokens = 200502
    await $.turn.complete(turn())
    expect(told(w.logs)).toEqual([notice])
    await $.turn.complete(turn())
    await clock.advance(100 * MIN)
    expect(told(w.logs).length).toBe(1)
    expect(w.forks.length).toBe(2)
  })

  test('opens no dialog, so the next prompt goes straight through and warming goes on', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, warms(3))
    const opened = unanswered(on)
    await $.session.start({ ...session, isInteractive: false })
    await $.turn.complete(turn())
    expect((await $.prompt.submit(prompt('next'))).drop).toBe(undefined)
    await $.turn.complete(turn())
    expect(w.entered).toEqual(['next'])
    expect(opened).toEqual([])
    expect(told(w.logs)).toEqual([notice])
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
  })

  test('/keepwarm off after it stops warming, and re-arming does not say it again', smart, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on, warms(3))
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.command.run(run('keepwarm', 'off'))).text).toBe('keepwarm is off; smart keepwarm waits for your next /keepwarm in this session')
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await $.command.run(run('keepwarm', 'status'))).text).toBe('keepwarm is off\nsmart       paused in this session by /keepwarm off; the next arming /keepwarm resumes it')
    await $.command.run(run('keepwarm', '1h'))
    await $.turn.complete(turn())
    expect(w.status.at(-1)).toMatch(/^keepwarm 32h55m left/)
    expect(told(w.logs).length).toBe(1)
  })

  test('/clear tells the next conversation again at its own crossing', smart, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, warms(3))
    await $.session.start(session)
    await $.turn.complete(turn())
    await $.session.end({ reason: 'clear', sessionId: 'S1', resume: { id: 'S1' } })
    await $.classic.SessionStart({ session_id: 'S2', source: 'clear' })
    await $.turn.complete(turn())
    expect(told(w.logs).length).toBe(2)
  })
})

const OPUS = 'claude-opus-5-5'
const opusTurn = () => turn({ usage: usage({ model: OPUS }) })

describe('a cold send and the reads it waits on', () => {
  test('with a dollar floor, a model switched while the clock is read is the one priced', async ($, on) => {
    let now = START
    let holdClock = false
    let release = () => {}
    let opened = () => {}
    const held = new Promise<void>(resolve => { opened = resolve })
    on('clock.now', async () => {
      if (holdClock) {
        holdClock = false
        await new Promise<void>(resolve => { release = resolve; opened() })
      }
      return { value: now }
    })
    on('clock.after', () => new Promise<{ value: void }>(() => {}))
    on('clock.every', () => new Promise<{ value: void }>(() => {}))
    let model = 'claude-haiku-5-5'
    const w = world(on, [], { model: () => model, store: new Map(), storeGate: async (op, key) => {
      if (op === 'get' && key.startsWith('acked')) holdClock = true
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 1'))
    await $.turn.complete(turn({ usage: usage({ model: 'claude-haiku-5-5' }) }))
    now += 70 * MIN
    const pending = $.prompt.submit(prompt('hi'))
    await held
    model = 'claude-fable-5-2'
    release()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })

  test('with a dollar floor, a failed model lookup leaves the rewrite unpriced, so it asks and shows no price', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let failing = false
    const w = world(on, [], { model: 'claude-haiku-5-5', modelGate: async () => { if (failing) throw new Error('lookup failed') } })
    const asked = answering(on, "Don't send")
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 1'))
    const haikuTurn = () => turn({ usage: usage({ model: 'claude-haiku-5-5' }) })
    await $.turn.complete(haikuTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    await $.turn.complete(haikuTurn())
    await clock.advance(70 * MIN)
    failing = true
    expect((await $.prompt.submit(prompt('b'))).drop).toMatch(/not sent, nothing paid\./)
    expect(asked.length).toBe(1)
    expect(asked[0]?.question).toMatch(/= n\/a\./)
    expect(asked[0]?.options[0]).toBe('Send anyway')
    expect(w.entered).toEqual(['a'])
  })

  test('a guard command while the model is read decides the send', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store: new Map(), modelGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    hold = true
    const pending = $.prompt.submit(prompt('hi'))
    await waiting
    await $.command.run(run('cache-tax', 'guard refuse'))
    release()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })

  test('a prompt whose conversation changes while the model is read is not sent into the new one', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let hold = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, sid: () => sid, modelGate: async () => {
      if (!hold) return
      hold = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    hold = true
    const pending = $.prompt.submit(prompt('old'))
    await waiting
    await $.session.end({ sessionId: 'S1', reason: 'clear' } as never)
    sid = 'S2'
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    release()
    expect((await pending).drop).toMatch(/conversation changed while the question was open/)
    expect(w.entered).toEqual([])
  })

  test('a dismissal grants one resend, even when the floor would let it through anyway', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let model = OPUS
    const w = world(on, [], { model: () => model })
    const asked = answering(on, null)
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse 1'))
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    model = 'claude-haiku-5-5'
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    // The resend's request fails before any response, so nothing replaces the refused response's time.
    await $.turn.complete(turn({ reason: 'error', isAborted: false, durationMs: 1000, usage: undefined }))
    await clock.advance(70 * MIN)
    model = OPUS
    expect((await $.prompt.submit(prompt('later'))).drop).toMatch(/Send it again to pay it/)
    expect(asked.length).toBe(2)
    expect(w.entered).toEqual(['hi'])
  })

  test('two prompts in flight cannot both pass on one refusal', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let releaseAll = () => {}
    let holding = false
    let held = 0
    let bothHeld = () => {}
    const both = new Promise<void>(resolve => { bothHeld = resolve })
    const gateOpen = new Promise<void>(resolve => { releaseAll = resolve })
    const w = world(on, [], { model: OPUS, store: new Map(), storeGate: async (op, key) => {
      if (!(holding && op === 'get' && key.startsWith('acked'))) return
      if (++held === 2) bothHeld()
      await gateOpen
    } })
    answering(on, null)
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    holding = true
    const first = $.prompt.submit(prompt('one'))
    const second = $.prompt.submit(prompt('two'))
    await both
    holding = false
    releaseAll()
    const results = await Promise.all([first, second])
    expect(results.filter(r => r.drop === undefined).length).toBe(1)
    expect(w.entered.length).toBe(1)
  })

  test('a refusal read that fails guards the prompt instead of letting it through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let failing = false
    const w = world(on, [], { model: OPUS, store: new Map(), storeGate: async (op, key) => {
      if (failing && op === 'get' && key.startsWith('acked')) throw new Error('store unavailable')
    } })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    failing = true
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax: the prompt cache went cold/)
    expect(w.entered).toEqual([])
  })

  test('a resend waits until its refusal is deleted, and is not sent if the conversation changed meanwhile', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let sid = 'S1'
    let armed = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, sid: () => sid, store: new Map(), storeGate: async (op, key) => {
      if (!(armed && op === 'delete' && key.startsWith('acked'))) return
      armed = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    answering(on, null)
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/Send it again to pay it/)
    armed = true
    const pending = $.prompt.submit(prompt('hi'))
    await waiting
    expect(w.entered).toEqual([])
    await $.session.end({ sessionId: 'S1', reason: 'clear' } as never)
    sid = 'S2'
    await $.session.start(session)
    release()
    expect((await pending).drop).toMatch(/conversation changed/)
    expect(w.entered).toEqual([])
  })

  test('a slow usage read at the end of a turn does not move the time the cache was last used', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    let slow = false
    const w = world(on, [], { model: OPUS, usageGate: async () => {
      if (!slow) return
      slow = false
      await clock.advance(40 * MIN)
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard refuse'))
    slow = true
    await $.turn.complete(opusTurn())
    await clock.advance(21 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })
})

describe('one guard setting for every pane', () => {
  test('a mode another pane stored is used at the next cold send and shown on the card, with no restart', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    const w = world(on, [], { model: OPUS, store })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    store.set('guard', 'warn')
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/guard       warn only \(/)
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    await $.turn.complete(opusTurn())
    store.set('guard', 5)
    expect((await $.command.run(run('cache-tax', ''))).text).toMatch(/guard       ask first at \$5\.00 or more/)
    store.set('guard', 'refuse')
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('b'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual(['a'])
  })

  test('a guard command here wins over a stored mode still being read for the send', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let armed = false
    let release = () => {}
    let opened = () => {}
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (op !== 'get' || key !== 'guard' || !armed) return
      armed = false
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    store.set('guard', 'warn')
    await clock.advance(70 * MIN)
    armed = true
    const pending = $.prompt.submit(prompt('hi'))
    await waiting
    await $.command.run(run('cache-tax', 'guard refuse'))
    release()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(store.get('guard')).toBe('refuse')
    expect(w.entered).toEqual([])
  })

  test('a stored mode that cannot be read leaves this pane on the mode it has', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>()
    let failing = false
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (failing && op === 'get' && key === 'guard') throw new Error('store down')
    } })
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(opusTurn())
    store.set('guard', 'refuse')
    failing = true
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    await $.turn.complete(opusTurn())
    failing = false
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('b'))).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual(['a'])
  })

  test('a startup read that finishes after the read at a send cannot bring back the older mode', { plugins: [peek] }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 'refuse']])
    let release = () => {}
    let opened = () => {}
    let held = false
    const waiting = new Promise<void>(resolve => { opened = resolve })
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (op !== 'get' || key !== 'guard' || held) return
      held = true
      await new Promise<void>(resolve => { release = resolve; opened() })
    } })
    const starting = $.session.start(session)
    await waiting
    await $.turn.complete(opusTurn())
    store.set('guard', 'warn')
    await clock.advance(70 * MIN)
    expect((await $.prompt.submit(prompt('a'))).drop).toBe(undefined)
    release()
    await starting
    expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ guard: 'warn' })
    expect(w.entered).toEqual(['a'])
  })

  // Each read of the stored mode is held until its own release, in the order the reads started.
  const guardReads = () => {
    const releases: (() => void)[] = []
    const opened: (() => void)[] = []
    const started = [0, 1].map(i => new Promise<void>(resolve => { opened[i] = resolve }))
    let armed = false
    let n = 0
    return {
      releases, started, arm: () => { armed = true },
      gate: async (op: 'get' | 'set' | 'delete', key: string) => {
        if (!armed || op !== 'get' || key !== 'guard' || n > 1) return
        const i = n++
        await new Promise<void>(resolve => { releases[i] = resolve; opened[i]?.() })
      },
    }
  }

  for (const first of ['older', 'newer'] as const) {
    test(`of two reads in flight the one that started later decides, when the ${first} one resolves first`, { plugins: [peek] }, async ($, on) => {
      const clock = mock.clock(on, { now: START })
      const store = new Map<string, unknown>([['guard', 'warn']])
      const reads = guardReads()
      const w = world(on, [], { model: OPUS, store, storeGate: reads.gate })
      await $.session.start(session)
      await $.turn.complete(opusTurn())
      await clock.advance(70 * MIN)
      reads.arm()
      const card = $.command.run(run('cache-tax', ''))
      await reads.started[0]
      store.set('guard', 'refuse')
      const pending = $.prompt.submit(prompt('hi'))
      await reads.started[1]
      if (first === 'older') {
        reads.releases[0]?.()
        await card
        reads.releases[1]?.()
      } else {
        reads.releases[1]?.()
        expect((await pending).drop).toMatch(/^cache-tax:/)
        reads.releases[0]?.()
        await card
      }
      expect((await pending).drop).toMatch(/^cache-tax:/)
      expect(JSON.parse((await $.command.run(peekCmd)).text ?? '{}')).toMatchObject({ guard: 'refuse' })
      expect(w.entered).toEqual([])
    })
  }

  test('a read that began while a guard command here was still storing cannot bring back the mode before it', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const store = new Map<string, unknown>([['guard', 'warn']])
    let armed = false
    let releaseWrite = () => {}
    let releaseRead = () => {}
    let writeOpened = () => {}
    let readOpened = () => {}
    const writing = new Promise<void>(resolve => { writeOpened = resolve })
    const reading = new Promise<void>(resolve => { readOpened = resolve })
    const w = world(on, [], { model: OPUS, store, storeGate: async (op, key) => {
      if (!armed || key !== 'guard') return
      if (op === 'set') await new Promise<void>(resolve => { releaseWrite = resolve; writeOpened() })
      if (op === 'get') await new Promise<void>(resolve => { releaseRead = resolve; readOpened() })
    } })
    await $.session.start(session)
    await $.turn.complete(opusTurn())
    await clock.advance(70 * MIN)
    armed = true
    const command = $.command.run(run('cache-tax', 'guard refuse'))
    await writing
    const pending = $.prompt.submit(prompt('hi'))
    await reading
    armed = false
    releaseWrite()
    await command
    releaseRead()
    expect((await pending).drop).toMatch(/^cache-tax:/)
    expect(w.entered).toEqual([])
  })
})
