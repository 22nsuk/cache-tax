import type { EngineInterface, Register } from 'claude-code'
import { statusIcons } from './status-icons'
import type { CacheTaxStatus } from '../types'

const TTL_MS = 60 * 60 * 1000
const PING_AFTER_MS = 50 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const STATUS_REFRESH_MS = 60 * 1000
const MAX_RETRIES = 3
const AUTO_WARM_MS = 3 * 60 * 60 * 1000
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const MAX_WINDOW_MS = 168 * 60 * 60 * 1000
const BIG_TOKENS = 50000
/** A warm ping reads the prefix and writes only its own message: a write of this share of the read or more means the prefix broke. */
const WARM_WRITE_SHARE = 0.1
const DEFAULT_PING_FLOOR = 2
const PING_PROMPT = 'Reply with the single word: warm'
const KEY_DEADLINE = 'deadline'
const KEY_EVERY = 'every'
const KEY_GUARD = 'guard'
const KEY_ACKED = 'acked'
const KEY_WARM = 'warm'
const KEY_SMART = 'smart'
// One value for every session: the pairs of Claude Code builds seen to keep the request prefix, newest last.
const KEY_CARRIED = 'carried'
// Per session: the build that sent the conversation's last main request, when, and what that request left in the cache.
const KEY_BUILT = 'built'
// Per session: true while /keepwarm off has paused smart keepwarm, so a restart that resumes the conversation keeps it paused.
const KEY_PAUSED = 'paused'
const MAX_CARRIED = 8
// The stored refusal names the last response, which a resumed process rebuilds from whole seconds and the running one
// stamps at turn.complete: the same moment, matched within this. Request times differ by the response's own length.
const ACK_SLACK_MS = 60 * 1000
const KEY_ALWAYS = 'always'
const KEEP_LABEL = "Don't send"
const MOVED_TEXT = 'cache-tax: the conversation changed while the question was open, so this was not sent. Send it again.'
const SEND_LABEL = 'Send anyway'
const CLEAR_HINT = '/clear and paste a summary if you only need the conclusions.'
/** What a model lookup that threw stands for: the model is unknown, unlike a host that answers with none. */
const LOOKUP_FAILED = Symbol('lookup failed')

// Prompts no person sent, so nobody could send them again after a refusal. Every
// other origin, including sdk, unclassified and the owner's own Slack or channel
// messages, may carry a person's words and keeps the guard.
const UNATTENDED = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'coordinator', 'observer', 'observer-activity'])

const LONG_PROMPT_TOKENS = 100000

type Price = [number, number, number]

// $ per million tokens, [cache read, 1h cache write, output], list prices December 2026.
// A model is priced only when its id, less the spellings familyOf() strips, is one of these keys: a version this
// table does not list gets no price, never the row of an older one.
const OPUS_4_5: Price = [0.5, 10, 25]
const OPUS_4: Price = [1.5, 30, 75]
const SONNET_4: Price = [0.3, 6, 15]
const HAIKU_3_5: Price = [0.08, 1.6, 4]
const PRICES: Record<string, Price> = {
  'fable-5-2': [0.2, 16, 40],
  'mythos-5-2': [0.2, 16, 40],
  'fable-5-1': [0.25, 20, 50],
  'mythos-5-1': [0.25, 20, 50],
  'fable-5': [1, 20, 50],
  'mythos-5': [1, 20, 50],
  'opus-5-6': [0.2, 8, 20],
  'opus-5-5': [0.2, 8, 20],
  'opus-5': [0.5, 10, 25],
  'opus-4-8': OPUS_4_5,
  'opus-4-7': OPUS_4_5,
  'opus-4-6': OPUS_4_5,
  'opus-4-5': OPUS_4_5,
  'opus-4-1': OPUS_4,
  'opus-4-0': OPUS_4,
  'opus-4': OPUS_4,
  'sonnet-5-6': [0.1, 4, 10],
  'sonnet-5-5': [0.1, 4, 10],
  'sonnet-5': [0.2, 4, 10],
  'sonnet-4-6': SONNET_4,
  'sonnet-4-5': SONNET_4,
  'sonnet-4-0': SONNET_4,
  'sonnet-4': SONNET_4,
  'haiku-5-5': [0.01, 0.2, 0.5],
  'haiku-4-5': [0.1, 2, 5],
  '3-5-haiku': HAIKU_3_5,
  '3-5-haiku-latest': HAIKU_3_5,
  'haiku-3-5': HAIKU_3_5,
}

// A request whose prompt, cache reads and writes included, is over 100k tokens pays these instead.
const LONG_PRICES: Record<string, Price> = {
  'haiku-5-5': [0.05, 1, 2.5],
}

type PingRecord = { at: number; read: number; write: number; input: number; output: number; usd: number | null; warm: boolean }
type Miss = { at: number; tokens: number; usd: number | null }
/** warn, or refuse once when the cold-write estimate is at least this many dollars; 0 refuses any. */
type GuardMode = 'warn' | number
/** Where the state shows: the band above the prompt or the status entry. There is no hidden mode: pings cost tokens, so the screen always says when they run. */
export type Display = 'band' | 'status'

export const displayOf = (options: Readonly<Record<string, unknown>>): Display =>
  options.display === 'status' ? 'status' : 'band'

export type State = {
  display: Display
  hasBand: boolean
  sid: string
  deadline: number
  every: number
  always: boolean
  alwaysMs: number
  /** Bumped by each /keepwarm always: a store read of the setting from before it is stale. */
  alwaysGen: number
  commandGen: number
  windowGen: number
  storeWrites: Map<string, Promise<void>>
  lastRequestAt: number
  /** When the last main turn's response ended: what a resumed process's seconds_since_last_response counts from. */
  lastResponseAt: number
  build: string
  restoredPingAt: number
  /** Whether this process's start found the conversation's window still open in the store; null until session.start has looked. */
  restored: boolean | null
  /** A resume found that window restored and the cache cold: a restart cut warming off, and the row says so until a request moves the clock. */
  cutOff: boolean
  /**
   * A resume found the cache last touched inside the hour by another build: by a warm ping, or by the request behind the
   * last response. The first main response shows whether that pair of builds keeps the request prefix. `at` is when the
   * other build last touched the cache; `held` whether the stored list already held the pair, so only a verdict it does
   * not hold is written; `base`, for a request, what it left cached (a ping's cache is the whole context); `model`, the
   * session's model at the resume, which the first request must still use for its receipt to say anything of the builds.
   */
  carried: { from: string; at: number; held: boolean; base?: number; model: string | null } | null
  /** The last main request of this turn: when it went out and what it left in the cache, written beside its build at the turn's end. */
  sent: { at: number; cached: number } | null
  lastModel: string | null
  ctx: number
  compacted: boolean
  prefixReady: boolean
  preCompactCtx: number
  resumedAt: number
  transcript: number
  guard: GuardMode
  /** Bumped by every guard command, so a startup read that resolves late cannot undo a newer setting. */
  guardGen: number
  /** The stored refusal a resend has already used, so two prompts in flight cannot both pass on it. */
  ackClaimed: number
  ackedAt: number
  coldWritePending: boolean
  misses: Miss[]
  sessionUsage: ReturnType<typeof emptySessionUsage>
  pending: { cancel: () => void } | null
  statusRefresh: { cancel: () => void } | null
  last: PingRecord | null
  warmReceipts: PingRecord[]
  idleSpentUsd: number | null
  idleGen: number
  /** This break reached its budget; the window waits for the cold mark or the next turn. */
  skipping: boolean
  skipSaid: boolean
  stopped: string | null
  /** `/cache-tax guard test`: the next prompt a person sends asks as if the cache were cold. The test itself scores nothing. */
  testOnce: boolean
  waitForTurn: boolean
  retries: number
  retryReason: string
  gen: number
  tick: number
  offs: number
  turnOffs: number | null
  inFlight: boolean
  stepWrites: StepWrites | null
  endingSid: string
  /** The conversation that ended was left by an in-process resume, not /clear: the one it opens may hold a pause of its own. */
  endingResume: boolean
  /** The model already named in the no-price notice, so it is said once per model. */
  unpricedTold: string
  /** /keepwarm off under smart keepwarm: no turn arms a window until the next arming /keepwarm, in this process. */
  smartPaused: boolean
  /** Smart keepwarm told this conversation that it keeps the cache warm; told once, at the first window it opens. */
  smartTold: boolean
  /** The deadline smart keepwarm last set, stored beside the window so a restart restores it. While the open window still ends there it is smart's own, and each turn re-sizes it. */
  smartDeadline: number
}

/** Rewrites of the preceding turn's context before compaction, priced per request, and the largest one. */
type StepWrites = { tokens: number; usd: number; priced: boolean; largest: number }

function emptySessionUsage() {
  return { read: 0, written: 0, pings: 0, pingUsd: 0, unpriced: 0 }
}

function rewrittenTokens(previous: number, read: number, written: number): number {
  const rewritten = Math.min(written, Math.max(0, previous - read))
  // Context counts can include an uncached tail. As with pings, a small write beside a large read is a hit.
  return rewritten < WARM_WRITE_SHARE * read ? 0 : rewritten
}

/**
 * The table key for a model id or display name: provider wrappers (anthropic., us.anthropic., -v1:0), the [1m]
 * context option, the claude- prefix and a snapshot date (-20250805, @20250514) come off; the version stays.
 */
function familyOf(model: string | null): string {
  let m = (model ?? '').trim().toLowerCase().replace(/\[1m\]$/, '')
  const wrapper = /^(?:(?:us|eu|apac|global)\.)?anthropic\./
  if (wrapper.test(m)) m = m.replace(wrapper, '').replace(/-v\d+(?::\d+)?$/, '')
  return m.replace(/[\s.]+/g, '-').replace(/^claude-/, '').replace(/[-@]20\d{6}$/, '')
}

function priceOf(model: string | null, promptTokens: number): Price | null {
  const family = familyOf(model)
  if (promptTokens > LONG_PROMPT_TOKENS && Object.hasOwn(LONG_PRICES, family)) return LONG_PRICES[family] ?? null
  return Object.hasOwn(PRICES, family) ? (PRICES[family] ?? null) : null
}

export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  const ms = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
  return Number.isSafeInteger(ms) ? ms : null
}

/** The always switch as stored: true is the default window (all a store written by 2.3 or earlier holds), a number the window /keepwarm always <window> set. Anything else is off. */
export function alwaysWindow(value: unknown): number {
  if (value === true) return DEFAULT_WINDOW_MS
  return typeof value === 'number' && value >= TTL_MS && value <= MAX_WINDOW_MS ? value : 0
}

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

function fmtUsd(usd: number | null): string {
  return usd == null ? 'n/a' : '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2))
}

function fmtTok(n: number): string {
  if (n < 1000) return String(n)
  const thousands = Math.round(n / 1000)
  return thousands >= 1000 ? (n / 1e6).toFixed(1) + 'M' : thousands + 'k'
}

/** Says once per model that it has no price row, so n/a on screen reads as a missing row and not as zero. */
function tellUnpriced($: EngineInterface, s: State) {
  if (!s.lastModel || s.unpricedTold === s.lastModel || priceOf(s.lastModel, s.ctx)) return
  s.unpricedTold = s.lastModel
  $.ui.log(`cache-tax: no price row for ${s.lastModel} yet, so dollar figures show n/a. Token counts are unaffected.`)
}

function coldUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  return price ? s.ctx * price[1] / 1e6 : null
}

function guardLine(s: State): string {
  return s.guard === 'warn' ? 'warn only (/cache-tax guard refuse to be asked first)'
    : s.guard ? `ask first at ${fmtUsd(s.guard)} or more, warn below (/cache-tax guard refuse to ask at any price)`
    : 'ask first (/cache-tax guard warn to only show the price)'
}

function warmUsd(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  return price ? s.ctx * price[0] / 1e6 : null
}

/** Everything a fork bills: the cache read, any cache write, uncached input at the base rate (half the 1h write rate), and the output. */
function pingUsd(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, price: [number, number, number]): number {
  return (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * price[1] + u.input_tokens * price[1] / 2 + u.output_tokens * price[2]) / 1e6
}

/** The read-only upper bound: pings at the cache-read rate that cost as much as one cold write of the same context. */
function breakEvenPings(s: State): number | null {
  const price = priceOf(s.lastModel, s.ctx)
  if (!price || s.ctx <= 0) return null
  return Math.floor(price[1] / price[0])
}

function awaitingPrefix(s: State): boolean {
  return s.compacted && !s.prefixReady
}

function isCold(s: State, now: number): boolean {
  return s.lastRequestAt > 0 && !awaitingPrefix(s) && now - s.lastRequestAt >= TTL_MS
}

function costText(s: State): string {
  const price = priceOf(s.lastModel, s.ctx)
  const rate = price ? `$${price[1]}/MTok` : 'the cache-write rate'
  const warm = warmUsd(s)
  return `Sending this re-writes up to ${s.ctx.toLocaleString('en-US')} tokens at ${rate} = ${fmtUsd(coldUsd(s))}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
}

function guardText(s: State, now: number): string {
  return `the prompt cache went cold ${fmtDuration(now - s.lastRequestAt - TTL_MS)} ago. ${costText(s)}`
}

/** What each answer saves. The dialog's options are bare labels, so the question carries it. */
function saveText(s: State, now: number): string {
  const cold = coldUsd(s)
  const warm = warmUsd(s)
  if (!holds(s, now)) return `${KEEP_LABEL} ${cold == null ? 'pays nothing' : `saves ${fmtUsd(cold)}`}; after ${SEND_LABEL}, keepwarm stays off (/keepwarm to arm it).`
  if (spendLimited()) return `${KEEP_LABEL} ${cold == null ? 'pays nothing' : `saves ${fmtUsd(cold)}`}; after ${SEND_LABEL}, keepwarm is armed for up to ${fmtDuration(holdMs(s, now))}.` +
    (warm == null ? '' : ` The cache read alone is about ${fmtUsd(warm)} per ping.`) + (cold == null ? '' : ' Pings may stop sooner at the idle spending limit, leaving the cache to go cold.')
  if (cold == null || warm == null) return `${KEEP_LABEL} pays nothing; after ${SEND_LABEL}, keepwarm holds the cache for ${fmtDuration(holdMs(s, now))}.`
  return `${KEEP_LABEL} saves ${fmtUsd(cold)}; after ${SEND_LABEL}, keepwarm holds the cache for ${fmtDuration(holdMs(s, now))} ` +
    `at about ${fmtUsd(warm)} a ping, so the next break does not cost ${fmtUsd(cold)} again.`
}

function sendLabel(s: State): string {
  const cold = coldUsd(s)
  return cold == null ? SEND_LABEL : `${SEND_LABEL} (${fmtUsd(cold)})`
}

/** Asks in the engine's own dialog, Send anyway first; null when it is dismissed or no one can be asked. */
async function ask($: EngineInterface, question: string, send: string): Promise<string | null> {
  try {
    return await $.ui.ask(question, { header: 'Cache Tax', options: [send, KEEP_LABEL] })
  } catch {
    return null
  }
}

export type ResumeFields = {
  source: string
  model?: string
  context_tokens?: number
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

/** /clear starts a new conversation in the same process; nothing priced before it still exists. */
export function resetForClear(s: State) {
  s.ctx = 0
  s.lastRequestAt = 0
  s.lastResponseAt = 0
  s.restoredPingAt = 0
  // The next conversation was not restored by this process's start, whatever window it carries.
  s.restored = false
  s.cutOff = false
  s.carried = null
  s.sent = null
  s.compacted = false
  s.prefixReady = false
  s.preCompactCtx = 0
  s.resumedAt = 0
  s.transcript = 0
  s.ackedAt = 0
  s.coldWritePending = false
  s.misses = []
  s.sessionUsage = emptySessionUsage()
  s.waitForTurn = false
  s.stepWrites = null
  s.testOnce = false
  // The last receipt priced the old conversation's context; the next one's first ping makes its own.
  s.last = null
  s.warmReceipts = []
  s.idleSpentUsd = 0
  s.idleGen++
  s.skipping = false
  s.skipSaid = false
  // The next conversation reaches its own crossing and is told about it.
  s.smartTold = false
  outdate(s)
  disarm(s)
}

/** Applies a resumed session's fields to the state; returns the line to log, if any. */
export function seedFromResume(s: State, e: ResumeFields, now: number): string | null {
  if (e.source !== 'resume' && e.source !== 'fork') return null
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) s.ctx = e.context_tokens
  if (typeof e.seconds_since_last_response === 'number') {
    s.lastResponseAt = now - e.seconds_since_last_response * 1000
    s.lastRequestAt = s.lastResponseAt
    s.restoredPingAt = 0
    s.resumedAt = 0
  }
  if (typeof e.model === 'string') s.lastModel = e.model
  s.compacted = false
  s.prefixReady = false
  s.preCompactCtx = 0
  if (e.prompt_cache_likely_expired !== true || s.ctx < BIG_TOKENS) return null
  return `resuming cold. ${rewriteText(s, e)}. ${CLEAR_HINT}`
}

/** What the first message of a cold resume pays: the host's own estimate where it gave one. */
function rewriteText(s: State, e: ResumeFields): string {
  const usd = typeof e.estimated_cache_write_usd === 'number' ? fmtUsd(e.estimated_cache_write_usd) : fmtUsd(coldUsd(s))
  return `The first message re-writes ${s.ctx.toLocaleString('en-US')} tokens, about ${usd}`
}

/**
 * The line for a resume that finds its window restored and the cache cold: a restart cut warming off. `pingAt` is the last
 * ping on record since the conversation's last response, 0 without one; `rewrite` is the price, where the resume gave one.
 */
function cutOffText(pingAt: number, responseAt: number, now: number, rewrite: string | null): string {
  const last = pingAt ? `keepwarm's last ping went out ${fmtDuration(now - pingAt)} ago`
    : `no keepwarm ping is on record since the last response ${fmtDuration(now - responseAt)} ago`
  return `resuming cold: ${last} and none could be sent while Claude Code was closed, so the cache went cold. ` +
    (rewrite ? `${rewrite}, and pings start again after it. ${CLEAR_HINT}` : 'Pings start again after your next message.')
}

/**
 * The line for a cold resume whose last ping is inside the hour but went out under another build, with nothing yet to show
 * that the two share a request prefix: the guard keeps the real response's clock, and the price is said to be an upper bound.
 */
function otherBuildText(pingAt: number, now: number, rewrite: string): string {
  return `resuming cold. ${rewrite}. A keepwarm ping went out ${fmtDuration(now - pingAt)} ago under another Claude Code build, ` +
    `so the cache may still be warm if the update left the request prefix unchanged, and this estimate may be too high. ${CLEAR_HINT}`
}

/** A transcript resumed without the time of its last response: that response came after its first launch, so an hour after that launch the cache may be cold. */
function mayBeCold(s: State, now: number): boolean {
  return s.resumedAt > 0 && !s.lastRequestAt && now - s.resumedAt >= TTL_MS
}

/** The line for a resumed session whose last response time never arrived: the cache may be cold, and this is what that would cost. */
function unknownText(s: State): string {
  const price = priceOf(s.lastModel, s.ctx)
  const rate = price ? `$${price[1]}/MTok` : 'the cache-write rate'
  return `resumed with up to ${s.ctx.toLocaleString('en-US')} tokens of context and no time of its last response, so the cache may be cold. ` +
    `If it is, this message re-writes them at ${rate} = ${fmtUsd(coldUsd(s))}.`
}

/** The conversation was summarized: the next request is the first over the new prefix, and a ping out for the old one is dropped. */
function markCompacted($: EngineInterface, s: State) {
  if (!s.compacted) s.preCompactCtx = s.ctx
  s.compacted = true
  s.prefixReady = false
  s.transcript = 0
  s.ackedAt = 0
  s.restoredPingAt = 0
  outdate(s)
  // The cache now holds another prefix: neither the last ping's record nor the last request's says anything of it.
  if (s.sid) void Promise.all([forgetWarmPing($, s, s.sid), forgetSent($, s, s.sid)])
}

function statusText(s: State, now: number): string | undefined {
  if (s.stopped) return `keepwarm stopped: ${s.stopped}`
  if (!s.deadline) return undefined
  const pingText = s.last ? ` · last ping read ${fmtTok(s.last.read)} ${fmtUsd(s.last.usd)}` : ''
  const nextText = !s.lastRequestAt ? ' · waiting for the first turn'
    : awaitingPrefix(s) ? ' · waiting for the first turn after compaction'
    : isCold(s, now) ? ` · ${s.cutOff ? 'warming was cut off by a restart' : 'cold now'}, first ping ${fmtDuration(s.every)} after the next turn`
    : s.waitForTurn ? ' · nothing to fork yet, first ping after the next turn'
    : s.skipping ? ` · ping skipped, idle budget ${fmtUsd(idleBudgetUsd(s))} reached`
    : s.retries ? ` · API busy, ping retry ${s.retries} of ${MAX_RETRIES}`
    : ` · ping in ${fmtDuration(s.lastRequestAt + s.every - now)}`
  return `keepwarm ${fmtDuration(s.deadline - now)} left${nextText}${pingText}`
}

/** The read-only view `$.cacheTax.status()` gives other mods. */
export function statusOf(s: State, now: number): CacheTaxStatus {
  const open = !s.stopped && s.deadline > now
  const known = Boolean(s.lastRequestAt) && !awaitingPrefix(s)
  return {
    keepwarm: s.stopped ? 'stopped' : open ? 'on' : 'off',
    leftMs: open ? s.deadline - now : 0,
    always: s.always,
    alwaysMs: s.always ? s.alwaysMs : null,
    autoWarm: autoWarm !== 'off',
    autoWarmMode: autoWarm,
    guard: s.guard === 'warn' ? 'warn' : 'refuse',
    guardFloorUsd: s.guard === 'warn' || !s.guard ? null : s.guard,
    cold: known ? isCold(s, now) : null,
    stopped: s.stopped,
    coldWrites: s.misses.length,
    pingSkipped: open && s.skipping,
    idlePingUsd: s.idleSpentUsd,
  }
}

function cacheState(s: State, now: number) {
  return s.stopped ? 'stopped' : !s.lastRequestAt || awaitingPrefix(s) ? 'unknown' : isCold(s, now) ? 'cold' : 'warm'
}

function displayText(s: State, now: number): string | undefined {
  const window = statusText(s, now)
  if (!window || s.deadline <= now || s.ctx <= 0 || awaitingPrefix(s)) return window
  const cost = coldUsd(s)
  return `${window} · ${fmtTok(s.ctx)} tokens` + (cost == null ? '' : ` · 1h rewrite up to ${fmtUsd(cost)}`)
}

function updateStatus($: EngineInterface, s: State, now: number) {
  if (s.hasBand) $.ui.invalidate('ui.render')
  else {
    const text = displayText(s, now)
    $.ui.status(text && s.display === 'status' ? `cache-tax · ${cacheState(s, now)} · ${text}` : text)
  }
  if (s.deadline > now && !s.statusRefresh) {
    // Repaint the countdown independently of the model-request and retry timers.
    const refresh = $.clock.every(STATUS_REFRESH_MS, () => {
      void $.clock.now().then(at => {
        if (s.statusRefresh === refresh) updateStatus($, s, at)
      })
    })
    s.statusRefresh = refresh
  } else if (s.deadline <= now && s.statusRefresh) {
    s.statusRefresh.cancel()
    s.statusRefresh = null
  }
}

/** Cancels the ping and display timers. Every new ping timer is set right after this, so the tick also says the schedule changed. */
function disarm(s: State) {
  if (s.pending) s.pending.cancel()
  s.pending = null
  if (s.statusRefresh) s.statusRefresh.cancel()
  s.statusRefresh = null
  s.tick++
}

/** Outdates any ping in flight: /clear, a resume, compaction or stop replaced the state it was sent for. Re-arming or extending the window does not, so a ping out at that moment still counts; a main request outdates it through the request clock. */
function outdate(s: State) {
  s.gen++
}

// The window and its ping period belong to the session that armed them, so a
// second session, or one resumed from another transcript, never inherits them
// and cannot turn them off. The always switch and the guard mode stay global.
function deadlineKey(s: State): string {
  return `${KEY_DEADLINE}:${s.sid}`
}

function everyKey(s: State): string {
  return `${KEY_EVERY}:${s.sid}`
}

function ackedKey(s: State): string {
  return `${KEY_ACKED}:${s.sid}`
}

function validDeadline(value: unknown, now: number): value is number {
  return typeof value === 'number' && value > now && value <= now + MAX_WINDOW_MS
}

/** When the stored record's ping went out, if it followed this conversation's last real response, whatever model and build sent it; 0 otherwise. */
function recordedPingAt(value: unknown, responseAt: number, now: number): number {
  if (!value || typeof value !== 'object') return 0
  const ping = value as Record<string, unknown>
  if (typeof ping.responseAt !== 'number' || !(Math.abs(ping.responseAt - responseAt) < ACK_SLACK_MS)) return 0
  return typeof ping.at === 'number' && ping.at > Math.max(responseAt, ping.responseAt) && ping.at <= now ? ping.at : 0
}

/** The stored pairs of builds, [the ping's, the one that read its cache warm]; anything else stored there is no pair. */
function carriedPairs(value: unknown): Array<[string, string]> {
  return Array.isArray(value) ? value.filter((pair): pair is [string, string] => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') : []
}

/** The build a stored record's ping went out under, when it is not this one; '' otherwise. */
function otherBuild(value: unknown, build: string): string {
  const from = value && typeof value === 'object' ? (value as Record<string, unknown>).build : undefined
  return typeof from === 'string' && from && from !== build ? from : ''
}

/**
 * When the stored warm ping went out, if it still vouches for the cache: sent for this model after the conversation's last
 * real response, inside the hour, and under this build or one that `carried` pairs with it. 0 otherwise.
 */
function matchingWarmPing(value: unknown, build: string, model: string | null, responseAt: number, now: number, carried?: unknown): number {
  if (!model || !value || typeof value !== 'object') return 0
  const ping = value as Record<string, unknown>
  if (ping.model !== model) return 0
  if (ping.build !== build && !carriedPairs(carried).some(([from, to]) => from === ping.build && to === build)) return 0
  const at = recordedPingAt(value, responseAt, now)
  return now - at < TTL_MS ? at : 0
}

/**
 * The stored record of the conversation's last main request, when another build sent it and it is the request behind the
 * last response: when it went out, what it left cached and the build. Null for anything else, a record of this build included.
 */
function sentByOtherBuild(value: unknown, build: string, responseAt: number, now: number): { from: string; at: number; cached: number } | null {
  if (!value || typeof value !== 'object') return null
  const sent = value as Record<string, unknown>
  if (typeof sent.build !== 'string' || !sent.build || sent.build === build) return null
  if (typeof sent.responseAt !== 'number' || !(Math.abs(sent.responseAt - responseAt) < ACK_SLACK_MS)) return null
  if (typeof sent.at !== 'number' || !(sent.at <= sent.responseAt && sent.at <= now)) return null
  // A record that cached nothing goes on trial and settles nothing: the verdict needs more than nothing to have been read.
  return typeof sent.cached === 'number' ? { from: sent.build, at: sent.at, cached: sent.cached } : null
}

/** Whether the stored list holds this pair of builds, the cache's then this one. */
function holdsPair(value: unknown, from: string, to: string): boolean {
  return carriedPairs(value).some(pair => pair[0] === from && pair[1] === to)
}

/**
 * Stores what the first response after a build change showed: the pair kept the request prefix and is added, or it did not
 * and a pair held goes. Optional from end to end, and nothing of the state is read after the wait, so nothing here can undo
 * a newer command: a failure leaves the pair unproven, and an unproven pair leaves the guard asking.
 */
async function noteCarried($: EngineInterface, s: State, from: string, to: string, kept: boolean) {
  try {
    const pairs = carriedPairs(await $.store.get(KEY_CARRIED)).filter(pair => pair[0] !== from || pair[1] !== to)
    if (kept) pairs.push([from, to])
    await persist($, s, KEY_CARRIED, pairs.length ? pairs.slice(-MAX_CARRIED) : undefined)
  } catch {
    // Unproven is the safe side.
  }
}

function forgetWarmPing($: EngineInterface, s: State, sid: string) {
  return persist($, s, `${KEY_WARM}:${sid}`).catch(() => {})
}

function forgetSent($: EngineInterface, s: State, sid: string) {
  return persist($, s, `${KEY_BUILT}:${sid}`).catch(() => {})
}

/** Stores whether /keepwarm off has smart keepwarm paused under the session's id. Optional: unwritten, a restart resumes smart. */
function storePause($: EngineInterface, s: State, sid: string, paused: boolean) {
  return persist($, s, `${KEY_PAUSED}:${sid}`, paused || undefined).catch(() => {})
}

/**
 * Deletes every other session's record of its last request once that request is an hour old, unreadable records included:
 * no resume can put an older one on trial, and one is written per conversation, so they would otherwise pile up in the
 * shared store. Unlike a window, a record lost to a race with its session's next write costs that session only the evidence
 * of one update, never a ping or a question, so the read then delete the window keys must not risk is safe here. This
 * session's own record is the resume's to read and the next turn's to replace. Optional, and nothing waits on it.
 */
async function pruneSent($: EngineInterface, s: State, sid: string, now: number) {
  const prefix = `${KEY_BUILT}:`
  const keys = (await $.store.keys()).filter(key => key.startsWith(prefix) && key !== prefix + sid)
  await Promise.all(keys.map(async key => {
    const value = await $.store.get(key).catch(() => undefined)
    const at = value && typeof value === 'object' ? (value as Record<string, unknown>).at : undefined
    if (!(typeof at === 'number' && now - at < TTL_MS)) await persist($, s, key)
  }))
}

/**
 * Stores whose window is open under the session's id: the deadline smart keepwarm owns, or nothing for a window armed any
 * other way. Optional, like the warm ping: a restored window whose ownership does not name its deadline counts as armed by hand.
 */
function storeSmart($: EngineInterface, s: State, sid: string, deadline?: number) {
  return persist($, s, `${KEY_SMART}:${sid}`, deadline).catch(() => {})
}

// An in-flight store operation cannot be cancelled. Queue each key in intent order and let a newer
// mutation replace a queued one. Independent sessions and keys do not wait on each other.
async function persist($: EngineInterface, s: State, key: string, value?: unknown) {
  const previous = s.storeWrites.get(key)
  const apply = () => value === undefined ? $.store.delete(key) : $.store.set(key, value)
  const write: Promise<void> = previous
    ? previous.catch(() => {}).then(() => s.storeWrites.get(key) === write ? apply() : undefined)
    : apply()
  s.storeWrites.set(key, write)
  try {
    await write
  } finally {
    if (s.storeWrites.get(key) === write) s.storeWrites.delete(key)
  }
}

/** Clears this session's own dead window and the bare keys a store written before 2.1.1 still holds. Other sessions' keys are never touched: a read followed by a delete cannot be made atomic against their renewal. */
async function prune($: EngineInterface, s: State, now: number) {
  const gen = s.windowGen
  for (const key of [KEY_DEADLINE, deadlineKey(s)]) {
    const deadline = await $.store.get(key)
    if (gen !== s.windowGen) return
    if (deadline === undefined || validDeadline(deadline, now)) continue
    const suffix = key.slice(KEY_DEADLINE.length)
    await Promise.all([persist($, s, key), persist($, s, KEY_EVERY + suffix), suffix ? storeSmart($, s, suffix.slice(1)) : undefined, suffix ? forgetWarmPing($, s, suffix.slice(1)) : undefined])
  }
}

async function stop($: EngineInterface, s: State, why: string | null, forgetAlways = false) {
  s.windowGen++
  // Set before any await, so a window being opened at the same moment sees the off and does not write itself back.
  if (forgetAlways) {
    s.always = false
    s.offs++
  }
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.stopped = why
  s.retries = 0
  s.skipping = false
  s.skipSaid = false
  s.restored = false
  s.cutOff = false
  outdate(s)
  disarm(s)
  const deletes = s.sid ? [persist($, s, deadlineKey(s)), persist($, s, everyKey(s)), storeSmart($, s, s.sid), forgetWarmPing($, s, s.sid)] : []
  if (forgetAlways) deletes.push(persist($, s, KEY_ALWAYS))
  await Promise.all(deletes)
  updateStatus($, s, await $.clock.now())
}

/** The conversation ended under /clear or an in-process resume. The next one's id cannot be read until the engine has switched, so the state is left unseated. */
async function endConversation($: EngineInterface, s: State, reason: 'clear' | 'resume') {
  // Claimed before any await: a second end or a classic start for the same conversation finds it already gone, and an
  // end cut short by its budget leaves no timer and no old id behind, only the keys below.
  const keys = [deadlineKey(s), everyKey(s), ackedKey(s)]
  const ending = s.sid
  s.commandGen++
  s.windowGen++
  resetForClear(s)
  s.sid = ''
  s.endingSid = ending
  s.endingResume = reason === 'resume'
  // /clear ends the conversation the window was armed for. A resume carries the window on to the next one, under its
  // id: the old id's keys go here, or a /keepwarm off there could never find them and the old session would re-arm them.
  if (reason === 'clear') {
    s.deadline = 0
    s.every = PING_AFTER_MS
    s.stopped = null
    s.retries = 0
  }
  await Promise.all([...keys.map(key => persist($, s, key)), storeSmart($, s, ending), forgetWarmPing($, s, ending), forgetSent($, s, ending), storePause($, s, ending, false)])
  if (reason === 'clear') updateStatus($, s, await $.clock.now())
}

/** Reads the session the process runs now: its id, its model and the engine's figures for its context. Returns the time read with them. */
async function seat($: EngineInterface, s: State, id?: string): Promise<number> {
  // The classic resume event can seat the conversation before session.start on the CLI.
  if (!s.build) {
    const host = await $.session.version().catch(() => undefined)
    s.build = host?.version && host.builtAt ? `${host.version}@${host.builtAt}` : ''
  }
  s.sid = id ?? await $.session.id()
  s.endingSid = ''
  s.endingResume = false
  s.lastModel = await $.session.model()
  const usage = await $.session.usage()
  const now = await $.clock.now()
  if (usage.context.tokens) s.ctx = usage.context.tokens
  // A resumed transcript's last response came somewhere between its first launch and now; only the resume fields say where.
  s.resumedAt = !s.lastRequestAt && usage.context.tokens ? usage.startedAt : 0
  return now
}

/** Seats the state in the conversation that followed a /clear or a resume, once, and arms what always or a window opened meanwhile asks for. */
async function reseat($: EngineInterface, s: State) {
  if (s.sid) return
  const id = await $.session.id()
  // The host still answers with the conversation being ended: the next one is not there to seat yet, so nothing is
  // seated under the old id, and a window opened meanwhile waits in memory for the id it belongs to.
  if (id === s.endingSid) return
  // Only a conversation that ended in this process hands its pause on: the first seat of a process, which the classic
  // resume can make before session.start on the CLI, leaves the stored pause for session.start to read.
  const moved = s.endingSid !== ''
  const resumed = moved && s.endingResume
  const commandGen = s.commandGen
  const windowGen = s.windowGen
  let now = await seat($, s, id)
  // An in-process resume opens a conversation that a /keepwarm off may have paused in an earlier process: either pause
  // holds, the process's or the conversation's. Optional, like the read at session.start, and decided the same way: a
  // command or a window opened during the read wins over it.
  if (resumed && autoWarm === 'smart' && !s.smartPaused) {
    const saved = await $.store.get(`${KEY_PAUSED}:${id}`).catch(() => undefined)
    if (s.sid !== id) return
    if (saved === true && s.commandGen === commandGen && s.windowGen === windowGen) {
      s.smartPaused = true
      // A window smart opened for the conversation that ended is not carried into one that is paused.
      if (s.deadline && s.deadline === s.smartDeadline) {
        s.deadline = 0
        s.every = PING_AFTER_MS
        s.smartDeadline = 0
      }
    }
    now = await $.clock.now()
  }
  // The pause the process holds goes on to the next conversation, as /keepwarm off's reply says.
  if (moved && autoWarm === 'smart') void storePause($, s, s.sid, s.smartPaused)
  if (s.always) await startWindow($, s, s.alwaysMs, PING_AFTER_MS)
  // A window carried over, or armed while the conversation was ending, is written under this id, still smart's if it was.
  else if (s.deadline) await startWindow($, s, s.deadline - now, s.every, s.offs, s.alwaysGen, s.sid, s.deadline === s.smartDeadline)
  else updateStatus($, s, now)
}

async function arm($: EngineInterface, s: State) {
  disarm(s)
  s.retries = 0
  if (!s.deadline) return
  const now = await $.clock.now()
  // A timer set while the clock was read, such as a retry, is replaced here, never left running beside this one;
  // from this line to the assignment below nothing awaits.
  disarm(s)
  s.retries = 0
  if (now >= s.deadline) return stop($, s, null)
  // A cold window still needs expiry cleanup, but must not send a model request.
  if (s.lastRequestAt && !awaitingPrefix(s) && !isCold(s, now)) {
    const untilCold = s.lastRequestAt + TTL_MS - now
    // Waiting for a turn, or past a skipped ping, sends nothing, but wakes when the cache goes cold so the row says so.
    if (s.waitForTurn || s.skipping) s.pending = $.clock.after(Math.min(s.deadline - now, untilCold), () => { void arm($, s) })
    else {
      const delay = Math.min(s.deadline - now, untilCold, Math.max(1000, s.lastRequestAt + s.every - now))
      s.pending = $.clock.after(delay, () => { void ping($, s) })
    }
  } else {
    s.pending = $.clock.after(s.deadline - now, () => { void arm($, s) })
  }
  updateStatus($, s, now)
}

async function ping($: EngineInterface, s: State) {
  s.pending = null
  if (!s.deadline) return
  const tick = s.tick
  const model = await $.session.model()
  const now = await $.clock.now()
  // A timer set or cancelled while the clock was read (an extension, a retry, a turn) owns the window now;
  // if that left no timer, a window still open is armed again rather than left without one.
  if (s.tick !== tick) return s.pending || s.inFlight ? undefined : arm($, s)
  if (model) s.lastModel = model
  // One fork at a time: the one already out re-arms when it settles. Checked after the await, and set
  // below with no await in between, so two timers can never both send.
  if (s.inFlight) return
  if (now >= s.deadline) return arm($, s)
  if (isCold(s, now)) return arm($, s)
  if (awaitingPrefix(s) || s.waitForTurn || !s.lastRequestAt) return arm($, s)
  // A request since this timer was set moved the clock; schedule from it.
  if (now - s.lastRequestAt < s.every - 1000) return arm($, s)
  // A host that slept past a retry's slot must not send it inside the last minute.
  if (s.retries && now >= s.lastRequestAt + TTL_MS - MIN_PING_MS) return stop($, s, s.retryReason + afterRetries(s.retries))
  if (underFloor(s)) {
    if (!s.skipSaid) $.ui.log(skipText(s))
    s.skipSaid = true
    s.skipping = true
    return arm($, s)
  }
  const gen = s.gen
  const sentAt = s.lastRequestAt
  const sid = s.sid
  const idleGen = s.idleGen
  const sessionUsage = s.sessionUsage
  s.inFlight = true
  const sent = await $.model.fork({ prompt: PING_PROMPT }).then(reply => ({ reply }), (err: unknown) => ({ err }))
  const at = await $.clock.now()
  s.inFlight = false
  // Stopping a timer cannot refund an already-sent request. Only a new break or conversation drops its spend.
  if (s.sid === sid && s.sessionUsage === sessionUsage && 'reply' in sent && sent.reply && 'usage' in sent.reply) {
    const u = sent.reply.usage
    const price = priceOf(model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
    const usd = price ? pingUsd(u, price) : null
    if (u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens > 0) {
      sessionUsage.pings++
      if (usd == null) sessionUsage.unpriced++
      else sessionUsage.pingUsd += usd
    }
    if (s.idleGen === idleGen) {
      s.idleSpentUsd = s.idleSpentUsd == null || usd == null ? null : s.idleSpentUsd + usd
      const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < WARM_WRITE_SHARE * u.cache_read_input_tokens
      if (sent.reply.isAnswered && warm) s.warmReceipts = [...s.warmReceipts, { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, input: u.input_tokens, output: u.output_tokens, usd, warm }].slice(-5)
    }
  }
  // Checked after the last await. A stop, /clear, resume or compaction, or a main request that moved the
  // cache clock, replaced what this fork was sent for: its reply is dropped and the window armed afresh.
  if (gen !== s.gen || s.lastRequestAt !== sentAt) return s.pending ? undefined : arm($, s)
  if ('err' in sent) return stop($, s, `the ping failed, ${sent.err instanceof Error ? sent.err.message : String(sent.err)}`)
  const reply = sent.reply
  if (reply === null) return stop($, s, 'the engine did not send the ping, either the snapshot was cold or the API call failed')
  if (reply.isAnswered === false) {
    // A restarted process has no conversation to fork until its first turn; the window waits for one instead of ending.
    if (reply.reason === 'nothing-to-fork') {
      // Said once per wait: /keepwarm already answered "on", and the status row alone does not tell anyone to act.
      if (!s.waitForTurn) $.ui.log('keepwarm is on, but there is nothing to fork yet, so no ping goes out until your next message. Send one more message and the pings start.')
      s.waitForTurn = true
      return arm($, s)
    }
    const reason = reply.reason === 'api-error' ? `the API call failed${reply.status === null ? '' : ` (${reply.status})`}`
      : reply.reason === 'aborted' ? 'the ping was interrupted'
      : 'the ping returned no text'
    // A busy or failing API is usually brief; retry while a ping can still land a minute before the cache goes cold.
    if (reply.reason === 'api-error' && (reply.status === null || reply.status === 429 || reply.status >= 500)) {
      const wait = MIN_PING_MS * 2 ** s.retries
      if (s.retries < MAX_RETRIES && at + wait < Math.min(s.deadline, s.lastRequestAt + TTL_MS - MIN_PING_MS)) {
        s.retries++
        s.retryReason = reason
        // Replaces any timer set while the fork was out, such as a window extension's, so only the retry fires.
        disarm(s)
        s.pending = $.clock.after(wait, () => { void ping($, s) })
        updateStatus($, s, at)
        return
      }
    }
    return stop($, s, reason + afterRetries(s.retries))
  }
  const u = reply.usage
  const price = priceOf(model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < WARM_WRITE_SHARE * u.cache_read_input_tokens
  const usd = price ? pingUsd(u, price) : null
  s.last = { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, input: u.input_tokens, output: u.output_tokens, usd, warm }
  if (!warm) return stop($, s, `the ping read ${fmtTok(u.cache_read_input_tokens)} and wrote ${fmtTok(u.cache_creation_input_tokens)} tokens (${fmtUsd(usd)}), the cache was already gone`)
  s.skipSaid = false
  s.lastRequestAt = now
  const record = { at: now, responseAt: s.lastResponseAt, model, build: s.build }
  // Receipt storage is optional: a failed write must not interrupt warming in this process.
  const save = sid && model && s.build && s.lastResponseAt ? persist($, s, `${KEY_WARM}:${sid}`, record).catch(() => {}) : undefined
  await Promise.all([save, arm($, s)])
}

function nextPingUsd(s: State): number | null {
  const estimates = s.warmReceipts.map(last => {
    const write = Math.min(last.write, WARM_WRITE_SHARE * s.ctx)
    const price = priceOf(s.lastModel, s.ctx + write + last.input)
    return price ? pingUsd({ cache_read_input_tokens: s.ctx, cache_creation_input_tokens: write, input_tokens: last.input, output_tokens: last.output }, price) : null
  }).filter((price): price is number => price != null)
  return estimates.length ? Math.min(...estimates) : null
}

/**
 * What one idle break may spend on pings: the rewrite divided by Ping floor. With the floor at 0 there is no limit, except
 * under smart keepwarm, which never pings past break-even: the rewrite less the warm read a return would pay anyway.
 * Null where no comparison can be made.
 */
function idleBudgetUsd(s: State): number | null {
  const rewrite = coldUsd(s)
  if (rewrite == null || s.ctx <= 0) return null
  if (pingFloor > 0) return rewrite / pingFloor
  return autoWarm === 'smart' ? rewrite - (warmUsd(s) ?? 0) : null
}

/** Whether an idle break has a spending limit at all, so the wording may promise that pings stop sooner. */
function spendLimited(): boolean {
  return pingFloor > 0 || autoWarm === 'smart'
}

function underFloor(s: State): boolean {
  const budget = idleBudgetUsd(s)
  const ping = nextPingUsd(s)
  return budget != null && ping != null && s.idleSpentUsd != null && s.idleSpentUsd + ping >= budget
}

function skipText(s: State): string {
  const limit = pingFloor > 0 ? `the rewrite (${fmtUsd(coldUsd(s))}) divided by ${pingFloor}` : `break-even, the rewrite (${fmtUsd(coldUsd(s))}) less the warm read it replaces`
  return `keepwarm skipped a ping: this break spent ${fmtUsd(s.idleSpentUsd)}; the next ping is estimated at ${fmtUsd(nextPingUsd(s))}, reaching ${limit}. ` +
    'The cache is left to go cold; your next turn starts a new budget.' + (pingFloor > 0 ? ' Ping floor 0 disables this limit.' : ' Smart keepwarm never pings past it.')
}

function afterRetries(n: number): string {
  return n ? ` after ${n} ${n === 1 ? 'retry' : 'retries'}` : ''
}

/** The reply to an arming command; on a cold cache it says when the first ping can come. */
/** How long keepwarm holds the cache after a paid cold write: the rolling window when always is on. */
function holdMs(s: State, now: number): number {
  if (s.always) return s.alwaysMs
  if (autoWarm === 'on') return AUTO_WARM_MS
  // Smart re-sizes its own window from the turn that pays, and keeps a longer window armed by hand.
  if (smartOn(s)) return Math.max(smartWindowMs(s), smartOwns(s, now) ? 0 : s.deadline - now, 0)
  // With Auto keepwarm off, only a window armed by hand holds the cache, until its own deadline.
  return Math.max(0, s.deadline - now)
}

/**
 * The "Auto keepwarm" option. on: a paid cold write arms keepwarm for three hours by itself. off: only /keepwarm arms it.
 * smart: every turn that reaches the cache arms it before anything is paid, for as many pings as cost less than the rewrite
 * they avoid. Set in register.
 */
export type AutoWarm = 'on' | 'off' | 'smart'
let autoWarm: AutoWarm = 'on'

/** Reads the "autoWarm" option: off and smart by name, anything else keeps the default, on. */
export const autoWarmFrom = (options: Record<string, unknown> | undefined): AutoWarm =>
  options?.autoWarm === 'off' ? 'off' : options?.autoWarm === 'smart' ? 'smart' : 'on'

/** Whether smart keepwarm opens windows now: the option, not paused by /keepwarm off, and not overruled by always. */
function smartOn(s: State): boolean {
  return autoWarm === 'smart' && !s.smartPaused && !s.always
}

/** Whether the open window is the one smart keepwarm set, so a turn may shorten or close it; a window armed any other way only grows. */
function smartOwns(s: State, now: number): boolean {
  return s.deadline > now && s.deadline === s.smartDeadline
}

/**
 * Smart keepwarm's window after a turn: the pings this break's budget pays for, each priced at the cheapest warm receipt
 * repriced for today's context, or before any receipt at the cache read alone (a lower bound, so the window is an upper
 * bound and the receipts' budget check trims it). Half a period on top lets the last paid ping fire and never another.
 * 0 below the guard's context size, without a price, or where not even one ping costs less than the budget.
 */
export function smartWindowMs(s: State): number {
  if (s.ctx < BIG_TOKENS) return 0
  const budget = idleBudgetUsd(s)
  const ping = nextPingUsd(s) ?? warmUsd(s)
  if (budget == null || ping == null || !(ping > 0)) return 0
  // Ping k goes out while k pings stay under the budget, as underFloor checks; the epsilon keeps an exact ratio exact.
  const pings = Math.ceil(budget / ping - 1e-9) - 1
  return pings < 1 ? 0 : Math.min(MAX_WINDOW_MS, pings * PING_AFTER_MS + PING_AFTER_MS / 2)
}

/**
 * The line smart keepwarm logs once per conversation, at the first turn where a break costs less to keep warm than to re-write.
 * A line and not a question: a dialog holds the session until it is answered, and the only thing an answer could do, stop
 * warming, is what /keepwarm off already does.
 */
function smartNotice(s: State, windowMs: number): string {
  const pings = Math.round((windowMs - PING_AFTER_MS / 2) / PING_AFTER_MS)
  return `smart keepwarm is on: this conversation's ${s.ctx.toLocaleString('en-US')} tokens now cost more to re-write after a break ` +
    `(${fmtUsd(coldUsd(s))}) than to keep warm (about ${fmtUsd(nextPingUsd(s) ?? warmUsd(s))} a ping), so up to ` +
    `${pings} ping${pings === 1 ? '' : 's'} (${fmtDuration(windowMs)}) a break keep it warm, within ${fmtUsd(idleBudgetUsd(s))}. ` +
    '/keepwarm off stops it in this session.'
}

/** The card's line for smart keepwarm: what the next turn will arm, and why. */
function smartText(s: State): string {
  if (s.smartPaused) return 'paused in this session by /keepwarm off; the next arming /keepwarm resumes it'
  if (s.always) return 'always is on, so its window governs'
  if (s.ctx < BIG_TOKENS) return `waits for a context of ${BIG_TOKENS.toLocaleString('en-US')} tokens; below that a rewrite costs little`
  const window = smartWindowMs(s)
  const budget = idleBudgetUsd(s)
  if (!window) return budget == null ? 'no window: this model has no price row to compare' : 'no window: not even one ping costs less than the rewrite it avoids'
  const pings = Math.round((window - PING_AFTER_MS / 2) / PING_AFTER_MS)
  return `after each turn, up to ${pings} ping${pings === 1 ? '' : 's'} (${fmtDuration(window)}) while this break's spend stays under ${fmtUsd(budget)}, against a ${fmtUsd(coldUsd(s))} rewrite`
}

/** The smart keepwarm lines /keepwarm and /cache-tax show: what the next turn arms, whose window is open, and this break's ping spend. */
function smartLines(s: State, now: number): string[] {
  if (autoWarm !== 'smart') return []
  const lines = [`smart       ${smartText(s)}`]
  if (!smartOn(s) || s.deadline <= now) return lines
  lines.push(`window      ${smartOwns(s, now) ? "smart keepwarm's, sized again after each turn" : "armed by hand; a turn hands it to smart keepwarm once smart's is longer"}`)
  const budget = idleBudgetUsd(s)
  if (budget != null) lines.push(`this break  ${fmtUsd(s.idleSpentUsd)} of ${fmtUsd(budget)} spent on pings`)
  return lines
}

/** Divides a rewrite into the idle-break budget; 0 disables the comparison. */
let pingFloor = DEFAULT_PING_FLOOR

/** Reads the "pingFloor" option: a number of 0 or more, else the default. */
export const pingFloorFrom = (options: Record<string, unknown> | undefined): number => {
  const value = options?.pingFloor
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_PING_FLOOR
}

/** Whether a paid cold write leaves keepwarm holding the cache: always on, the Auto keepwarm option, smart, or a window armed by hand. */
function holds(s: State, now: number): boolean {
  return holdMs(s, now) > 0
}

/** What the guard says about keepwarm after a paid cold write; `then` is the wording of the refusal. */
function holdNote(s: State, now: number, then: boolean): string {
  if (!holds(s, now)) return 'keepwarm stays off (/keepwarm to arm it)'
  if (spendLimited()) return `keepwarm will be armed for up to ${fmtDuration(holdMs(s, now))}` + (coldUsd(s) == null ? '' : ', but may stop sooner at the idle spending limit')
  return then ? `keepwarm will then hold the cache for ${fmtDuration(holdMs(s, now))}` : `keepwarm will hold the cache for ${fmtDuration(holdMs(s, now))} once it lands`
}

function noRewriteText(s: State, now: number): string {
  // Smart arms right after this turn is scored, so what it holds is holdMs, not the deadline as it stands.
  const smartMs = smartOn(s) ? holdMs(s, now) : 0
  const outcome = smartMs > 0 ? `Smart keepwarm keeps it armed for up to ${fmtDuration(smartMs)}, while pings cost less than a rewrite.`
    : s.deadline > now && !s.stopped
    ? s.always ? `Always keeps keepwarm armed for up to ${fmtDuration(s.deadline - now)}.`
      : `The existing keepwarm window remains armed for up to ${fmtDuration(s.deadline - now)}; it was not extended for a cold write.`
    : s.stopped ? `Keepwarm remains stopped: ${s.stopped}. No automatic warming window was opened.`
      : autoWarm === 'off' ? 'Auto keepwarm is off; keepwarm stays off.'
        : smartOn(s) ? 'Smart keepwarm opened no window: at this context a ping would not cost less than the rewrite it avoids.'
        : 'No automatic warming window was opened; /keepwarm to arm one.'
  return `No cold rewrite was detected in the reported usage. ${outcome}`
}

function armedText(s: State, now: number, windowMs: number): string {
  const delay = s.lastRequestAt && !awaitingPrefix(s) && !isCold(s, now) ? Math.max(1000, s.lastRequestAt + s.every - now) : s.every
  if (windowMs <= delay) return `keepwarm on for ${fmtDuration(windowMs)}. At the current timing, the window ends before a ping is due; use a longer window or a shorter every period`
  if (isCold(s, now)) return `keepwarm on for ${fmtDuration(windowMs)}. The cache is cold now, so the first ping comes ${fmtDuration(s.every)} after the next turn` + (spendLimited() && coldUsd(s) != null ? '; pings may stop sooner at the idle spending limit' : '')
  return `keepwarm on for ${fmtDuration(windowMs)}, a ping ${fmtDuration(s.every)} after each idle stretch keeps the cache read, not re-written` +
    (spendLimited() && coldUsd(s) != null ? '; pings may stop sooner at the idle spending limit' : '')
}

// A /keepwarm off after `offs` was read wins: the window it cancelled is not written back. A caller that awaited
// before deciding to open a window passes the count it read first. An always renewal also passes the always
// generation it read, so a /keepwarm always meanwhile wins the same way. `bySmart` marks the window as smart keepwarm's own.
async function startWindow($: EngineInterface, s: State, windowMs: number, every: number, offs = s.offs, gen = s.alwaysGen, expectedSid = s.sid, bySmart = false) {
  if (s.sid !== expectedSid || s.offs !== offs || s.alwaysGen !== gen) return
  const windowGen = ++s.windowGen
  const now = await $.clock.now()
  if (s.windowGen !== windowGen || s.sid !== expectedSid || s.offs !== offs || s.alwaysGen !== gen) return
  const deadline = now + windowMs
  s.every = every
  s.deadline = deadline
  s.smartDeadline = bySmart ? deadline : 0
  s.stopped = null
  // Unseated, between a conversation's end and the host reporting the next, the window has no id to be written under; the seat writes it.
  if (!s.sid) return arm($, s)
  await Promise.all([
    persist($, s, everyKey(s), every === PING_AFTER_MS ? undefined : every),
    persist($, s, deadlineKey(s), deadline),
    // Whose window it is goes beside it: a window armed any other way takes smart's ownership off the store.
    storeSmart($, s, s.sid, bySmart ? deadline : undefined),
  ])
  if (s.windowGen === windowGen) await arm($, s)
}

function card(s: State, now: number): string {
  const lines: string[] = []
  lines.push(`${s.lastModel ?? 'model not seen yet'}`)
  if (awaitingPrefix(s)) lines.push('state       reset by compaction, waiting for the first turn')
  else if (s.resumedAt) lines.push(mayBeCold(s, now) ? 'state       unknown, resumed without the time of its last response' : `state       resumed without the time of its last response, warm for up to ${fmtDuration(s.resumedAt + TTL_MS - now)} more`)
  else if (!s.lastRequestAt) lines.push('state       no request yet this session')
  else if (isCold(s, now)) lines.push(`state       COLD, last request ${fmtDuration(now - s.lastRequestAt)} ago`)
  else lines.push(`state       warm, ${fmtDuration(s.lastRequestAt + TTL_MS - now)} left` +
    (s.restoredPingAt === s.lastRequestAt ? ' (estimated from the last warm ping before restart)' : ''))
  lines.push(`context     ${s.ctx.toLocaleString('en-US')} tokens`)
  lines.push(`cold cost   ${fmtUsd(coldUsd(s))} to re-write it (warm turn ${fmtUsd(warmUsd(s))})`)
  const always = s.always ? ' (always)' : ''
  const idle = s.always ? `off until the next turn, which arms ${fmtDuration(s.alwaysMs)} (always)`
    : smartOn(s) ? 'off until the next turn, which arms what smart keepwarm finds cheaper than a rewrite'
    : 'off (/keepwarm to arm it for 6h00m)'
  lines.push(`keepwarm    ${s.deadline ? (statusText(s, now) ?? '').replace(/^keepwarm /, 'on, ') + always : s.stopped ? `stopped, ${s.stopped}${always}` : idle}`)
  lines.push(...smartLines(s, now))
  const pings = breakEvenPings(s)
  if (pings != null) lines.push(`break-even  up to ${pings} pings at the read rate cost one cold write, about ${fmtDuration(pings * s.every)} of idle at one ping per ${fmtDuration(s.every)}`)
  lines.push(`guard       ${guardLine(s)}`)
  const priced = s.misses.filter(m => m.usd != null)
  const unpriced = s.misses.length - priced.length
  const paid = priced.reduce((a, m) => a + (m.usd ?? 0), 0)
  const total = !unpriced ? fmtUsd(paid) : priced.length ? `${fmtUsd(paid)} and ${unpriced} with no price row` : 'no price row'
  lines.push(`session     ${s.misses.length} cold write${s.misses.length === 1 ? '' : 's'} paid, ${total}`)
  const { read, written, pings: receiptCount, pingUsd, unpriced: unpricedPings } = s.sessionUsage
  const pingCost = unpricedPings && unpricedPings === receiptCount ? 'cost unavailable'
    : `~${fmtUsd(pingUsd)}` + (unpricedPings ? ` plus ${unpricedPings} unpriced` : '')
  lines.push(`main cache  ${read.toLocaleString('en-US')} tokens read, ${written.toLocaleString('en-US')} written (since this conversation loaded)`)
  lines.push(`warming     ${receiptCount} ping receipt${receiptCount === 1 ? '' : 's'}, ${pingCost}`)
  return lines.join('\n')
}

export function freshState(): State {
  return {
    commandGen: 0, windowGen: 0, storeWrites: new Map(), build: '', restoredPingAt: 0, restored: null, cutOff: false, carried: null, sent: null,
    sessionUsage: emptySessionUsage(),
    display: 'band', hasBand: false, sid: '', deadline: 0, every: PING_AFTER_MS, always: false, alwaysMs: DEFAULT_WINDOW_MS, alwaysGen: 0, lastRequestAt: 0, lastResponseAt: 0, lastModel: null, ctx: 0, compacted: false, prefixReady: false, preCompactCtx: 0,
    resumedAt: 0, transcript: 0, guard: 0, guardGen: 0, ackClaimed: 0, ackedAt: 0, coldWritePending: false, misses: [], pending: null, statusRefresh: null, last: null, warmReceipts: [], idleSpentUsd: 0, idleGen: 0, skipping: false, skipSaid: false, stopped: null,
    waitForTurn: false, retries: 0, retryReason: '', gen: 0, tick: 0, offs: 0, turnOffs: null, inFlight: false, stepWrites: null, endingSid: '', endingResume: false, unpricedTold: '', testOnce: false,
    smartPaused: false, smartTold: false, smartDeadline: 0,
  }
}

export const register: Register = (on, options) => {
  autoWarm = autoWarmFrom(options)
  pingFloor = pingFloorFrom(options)
  const s = freshState()
  s.display = displayOf(options)
  let headless = false
  let explicitRefuse = false
  let guardLoaded = false
  // A number is refuse with a dollar floor; a release before 2.4.0 reads it as plain refuse. A record upstream's
  // guard limits stored reads as the default guard, as it did in releases before limits.
  const adoptGuard = (saved: unknown) => {
    s.guard = saved === 'warn' ? 'warn' : typeof saved === 'number' && saved > 0 ? saved : 0
    explicitRefuse = saved === 'refuse'
  }
  // The guard mode is one setting for every session, so a pane reads it again before it decides or shows it: another
  // pane may have changed it since this one started. Reads are numbered as they start and the newest started wins,
  // so one that resolves late cannot bring back an older mode. A read changes nothing when it failed, when a guard
  // command here ran after it started, or when that command's write was still on its way at either end of the read.
  let guardReads = 0
  let guardTaken = 0
  const guardRead = () => ({ seq: ++guardReads, gen: s.guardGen, writing: s.storeWrites.has(KEY_GUARD) })
  const adoptFresh = (saved: unknown, read: { seq: number; gen: number; writing: boolean }) => {
    if (saved === LOOKUP_FAILED || read.writing || s.storeWrites.has(KEY_GUARD) || s.guardGen !== read.gen || read.seq < guardTaken) return
    guardTaken = read.seq
    adoptGuard(saved)
    guardLoaded = true
  }
  const sendHeadless = options.headless === 'send'
  let light = false
  let noColor = false

  on('engine.create', async (_$, e, next) => {
    const beneath = await next(e)
    return { ...beneath, cacheTax: { status: async () => statusOf(s, await beneath.clock.now()) } }
  })

  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined) {
      light = typeof result.value === 'string' && result.value.startsWith('light')
      if (s.hasBand) $.ui.invalidate('ui.render')
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e)
    if (!s.hasBand || e.props.hasSurvey) return rest
    const now = await $.clock.now()
    const text = displayText(s, now)
    if (!text || (s.deadline && now >= s.deadline)) return rest
    const state = cacheState(s, now)
    const color = noColor ? undefined : state === 'warm' ? 'success' : state === 'cold' ? (light ? '#c15f3c' : '#d97757') : undefined
    const { Box, Text } = $.ui.resolve(e)
    const icon = e.surface === 'desktop' && !noColor
      ? $.ui.resolve(e).Svg({ source: statusIcons[light ? 'light' : 'dark'][state === 'warm' || state === 'cold' ? state : 'neutral'].svg, width: 18, height: 18, alt: 'Cache Tax' })
      : Text({ color, bold: true, children: ['[>]'] })
    return Box({ flexDirection: 'column', children: [
      rest,
      Box({ flexDirection: 'row', alignItems: 'center', children: [
        Box({ flexShrink: 0, children: [icon] }),
        Text({ children: [
          ' cache-tax · ',
          Text({ color, bold: true, children: [state] }),
          ` · ${text}`,
        ] }),
      ] }),
    ] })
  })

  on('session.start', async ($, e, next) => {
    guardLoaded = false
    const r = await next(e)
    headless = !e.isInteractive
    // `display: status` leaves the row above the prompt to others and shows the state as a status entry.
    s.hasBand = s.display === 'band' && (e.surface === 'terminal' || e.surface === 'desktop')
    if (s.hasBand) {
      const theme = (await $.config.list()).find(row => row.key === 'theme')?.value
      light = typeof theme === 'string' && theme.startsWith('light')
      noColor = Boolean(await $.env.get('NO_COLOR'))
      $.ui.status(undefined)
    }
    const now = await seat($, s)
    const sid = s.sid
    const windowGen = s.windowGen
    const commandGen = s.commandGen
    await prune($, s, now)
    void pruneSent($, s, sid, now).catch(() => {})
    const saved = await $.store.get(`${KEY_DEADLINE}:${sid}`)
    const savedEvery = await $.store.get(`${KEY_EVERY}:${sid}`)
    // Optional: a failed read leaves a restored window counting as armed by hand.
    const savedSmart = await $.store.get(`${KEY_SMART}:${sid}`).catch(() => undefined)
    // Optional too: unread, smart resumes, as it did before the pause was stored.
    const savedPause = autoWarm === 'smart' ? await $.store.get(`${KEY_PAUSED}:${sid}`).catch(() => undefined) : undefined
    const guardStart = guardRead()
    adoptFresh(await $.store.get(KEY_GUARD), guardStart)
    guardLoaded = true
    const stored = alwaysWindow(await $.store.get(KEY_ALWAYS))
    const restoring = s.commandGen === commandGen && s.windowGen === windowGen && s.sid === sid
    // Decided before always opens a window of its own below: only a window the last process left open was cut off by the restart.
    s.restored = restoring && validDeadline(saved, now)
    if (restoring) {
      s.deadline = validDeadline(saved, now) ? saved : 0
      // A restored window is still smart's own when the stored ownership names this very deadline and Auto keepwarm is
      // still smart. Anything else, a torn write or another option included, counts as armed by hand: smart may lengthen
      // such a window and never shortens or closes it, and the ownership that no longer holds is taken off the store.
      s.smartDeadline = autoWarm === 'smart' && s.deadline > 0 && savedSmart === s.deadline ? s.deadline : 0
      if (savedSmart !== undefined && !s.smartDeadline) void storeSmart($, s, sid)
      // A /keepwarm off before the restart still pauses smart: the reply promised it for this session.
      if (savedPause === true) s.smartPaused = true
      s.every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS && savedEvery < TTL_MS ? savedEvery : PING_AFTER_MS
      s.always = stored > 0
      if (stored) s.alwaysMs = stored
      if (s.always) await startWindow($, s, s.alwaysMs, PING_AFTER_MS)
      else if (s.deadline) await arm($, s)
    }
    await $.command.register({
      name: 'keepwarm',
      description: 'Keep the prompt cache warm: bare for 6h, a window such as 90m, always (or always 24h), off, or status (cache-tax)',
      argumentHint: '[6h | always [24h] | off | status]',
      immediate: true,
    })
    await $.command.register({
      name: 'cache-tax',
      description: 'Prompt cache state, cold price and this session\'s cold writes; guard default|warn|refuse|test (cache-tax, the Mod)',
      argumentHint: '[status | guard default | guard warn | guard refuse [dollars] | guard test]',
      immediate: true,
    })
    // The hook form of cache-tax ships a /cache-tax:status skill; both installed means two guards.
    const commands = await $.command.list()
    if (commands.some(c => c.name === 'cache-tax:status')) {
      $.ui.log('the hook form (cache-tax@claude-code-hooks) is also installed, so a cold send is warned about or refused twice. Uninstall it, or /cache-tax guard warn here.')
    }
    updateStatus($, s, now)
    return r
  })

  // On Team and Enterprise accounts a managed plugin seated above this tier handles classic.* and continues beneath it, so
  // nothing here is relied on alone: session.end carries the /clear, turn.step the compaction, and the engine's own figures
  // the resumed context. What arrives here refines that, once: a clear already ended is only seated, a seat is never redone.
  on('session.end', async ($, e, next) => {
    // Only the conversation this state sits in: after the classic start of the next one, the old id is history.
    if ((e.reason === 'clear' || e.reason === 'resume') && e.sessionId === s.sid) await endConversation($, s, e.reason)
    return next(e)
  })

  // Resume fields seed the guard before any turn of the resumed session has run.
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    // A resumed or cleared conversation is not the one a ping in flight was sent for.
    outdate(s)
    // The conversation moved under this state without session.end reaching it: the payload names another id, or a
    // clear names none. One that already seated the new id (a command ran first) is left as it is.
    if (s.sid && (e.session_id === undefined ? e.source === 'clear' : e.session_id !== s.sid)) await endConversation($, s, e.source === 'clear' ? 'clear' : 'resume')
    // No session.start fires after /clear, so this is where always arms the new conversation.
    await reseat($, s)
    if (e.source === 'clear') return r
    const sid = s.sid
    const gen = s.gen
    const last = s.lastRequestAt
    const idleGen = s.idleGen
    const observedAt = await $.clock.now()
    if (s.sid !== sid || s.gen !== gen || s.lastRequestAt !== last || s.idleGen !== idleGen) return r
    let line = seedFromResume(s, e, observedAt)
    // Each resume decides anew whether a restart cut warming off and whether a build change is on trial. What
    // session.start restored is read before anything waits.
    s.cutOff = false
    s.carried = null
    const restored = s.restored
    if (e.source === 'resume' && sid && s.build && typeof e.seconds_since_last_response === 'number') {
      // Seed the guard first. A slow optional read must never leave the first returning send unguarded.
      const responseAt = s.lastResponseAt
      const [stored, built] = await Promise.all([
        $.store.get(`${KEY_WARM}:${sid}`).catch(() => undefined),
        $.store.get(`${KEY_BUILT}:${sid}`).catch(() => undefined),
      ])
      // The stored deadline also answers for session.start where this event came first, as it can on the CLI. A ping or a
      // last request of another build asks which pairs of builds were seen to keep the request prefix: optional, and unread
      // is unproven.
      const from = otherBuild(stored, s.build)
      const sent = sentByOtherBuild(built, s.build, responseAt, observedAt)
      const [model, deadline, pairs] = stored || sent || restored === null
        ? await Promise.all([
          stored || sent ? $.session.model() : null,
          stored || restored === null ? $.store.get(`${KEY_DEADLINE}:${sid}`).catch(() => undefined) : undefined,
          from || sent ? $.store.get(KEY_CARRIED).catch(() => undefined) : undefined,
        ])
        : [null, undefined, undefined]
      const now = await $.clock.now()
      if (s.sid !== sid || s.gen !== gen || s.lastRequestAt !== responseAt || s.idleGen !== idleGen) return r
      if (stored && validDeadline(deadline, now) && (!e.model || e.model === model)) {
        const at = matchingWarmPing(stored, s.build, model, responseAt, now, pairs)
        // Matching in all but the build, with no evidence for the pair: the clock stays on the real response, so the guard
        // still asks, and the first response is watched for what the update kept.
        const unproven = at || !from ? 0 : matchingWarmPing(stored, from, model, responseAt, now)
        if (at) {
          s.lastRequestAt = at
          s.restoredPingAt = at
          s.waitForTurn = true
        }
        if (from && (at || unproven)) s.carried = { from, at: at || unproven, held: at > 0, model }
        if (unproven && line && isCold(s, now)) line = otherBuildText(unproven, now, rewriteText(s, e))
      }
      // No ping of another build to go by: the request behind the last response answers, when another build sent it. The
      // guard keeps that response's clock either way; the first request back, if it goes inside the hour of that request
      // (turn.step checks), reads what the request left cached, or does not, and so shows what the update kept.
      if (!s.carried && sent && (!e.model || e.model === model)) {
        s.carried = { from: sent.from, at: sent.at, held: holdsPair(pairs, sent.from, s.build), base: sent.cached, model }
      }
      // A window the last process left open, and a cache cold by the real response's clock: no ping could go out while
      // Claude Code was closed. A ping on record inside the hour was sent for another model or build, so it is no restart
      // that leaves this resume cold, and the line stands as it is.
      const pingAt = recordedPingAt(stored, responseAt, now)
      if ((restored ?? validDeadline(deadline, now)) && !s.restoredPingAt && isCold(s, now) && !(pingAt && now - pingAt < TTL_MS)) {
        s.cutOff = true
        line = cutOffText(pingAt, responseAt, now, line && rewriteText(s, e))
      }
    }
    if (line && !s.restoredPingAt) $.ui.log(line)
    // The seeded clock decides whether a restored or always window pings before the first turn: never when it is cold.
    await arm($, s)
    return r
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const mode = words[0]
    const window = (mode === 'always'
      ? words.length === 1 ? DEFAULT_WINDOW_MS : words.length === 2 ? parseDuration(words[1]!) : null
      : !words.length ? DEFAULT_WINDOW_MS : parseDuration(mode!)) ?? 0
    let every = PING_AFTER_MS
    const usage = 'keepwarm takes a window from 1m to 168h, such as 6h or 90m, or always, off, or status; keepwarm is unchanged'
    if (mode === 'off' || mode === 'status') {
      if (words.length !== 1) return { text: `${mode} takes no other words; keepwarm is unchanged` }
    } else if (mode === 'always') {
      if (window < TTL_MS || window > MAX_WINDOW_MS) return { text: 'always takes one window from 1h to 168h, such as always 24h' }
    } else {
      if (window < MIN_PING_MS || window > MAX_WINDOW_MS ||
        (words.length > 1 && (words.length !== 3 || words[1] !== 'every'))) return { text: usage }
      if (words[1] === 'every') {
        const period = parseDuration(words[2]!)
        if (period == null || period < MIN_PING_MS || period >= TTL_MS) return { text: 'every takes a period from 1m to 59m' }
        every = period
      }
    }
    const command = mode === 'status' ? s.commandGen : ++s.commandGen
    await reseat($, s)
    const now = await $.clock.now()
    if (command !== s.commandGen && mode !== 'status') return { text: 'keepwarm was superseded by a newer command or conversation' }
    // Off pauses smart keepwarm in this process, set before any await so a turn finishing meanwhile cannot re-arm;
    // any arming command hands the turns back to it. Stored under the conversation's id, so a restart that resumes it
    // keeps the pause; nothing waits on that write, and a later command's write lands after it. Only smart stores a
    // pause, but an arming command takes one off under any Auto keepwarm, so a pause left from smart does not come back
    // with the option.
    if (mode !== 'status') {
      s.smartPaused = mode === 'off'
      if (s.sid && (autoWarm === 'smart' || !s.smartPaused)) void storePause($, s, s.sid, s.smartPaused)
    }
    // Under smart, the reply also says what the next turn arms, whose window is open and this break's spend.
    const withSmart = (text: string) => ({ text: [text, ...smartLines(s, now)].join('\n') })
    if (words[0] === 'off') {
      const wasAlways = s.always
      await stop($, s, null, true)
      const smart = autoWarm === 'smart' ? '; smart keepwarm waits for your next /keepwarm in this session' : ''
      return { text: (wasAlways ? 'keepwarm is off, and always is off for every session from its next turn' : 'keepwarm is off') + smart }
    }
    if (words[0] === 'always') {
      const windowMs = window
      s.always = true
      s.alwaysMs = windowMs
      // Before any await: a turn finishing meanwhile may have read the old setting, and must renew with this one instead.
      s.alwaysGen++
      // The default window is still stored as true, which every version reads.
      await Promise.all([
        persist($, s, KEY_ALWAYS, windowMs === DEFAULT_WINDOW_MS ? true : windowMs),
        startWindow($, s, windowMs, PING_AFTER_MS),
      ])
      const cold = isCold(s, now) ? `. The cache is cold now, so the first ping comes ${fmtDuration(s.every)} after the next turn` : ''
      return withSmart(`keepwarm always on: every session is armed for up to ${fmtDuration(windowMs)} after its last turn; /keepwarm off turns it off for good${cold}` + (spendLimited() && coldUsd(s) != null ? '; pings may stop sooner at the idle spending limit' : ''))
    }
    if (!words.length) {
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      return withSmart(armedText(s, now, DEFAULT_WINDOW_MS))
    }
    if (words[0] !== 'status') {
      await startWindow($, s, window, every)
      const rolls = s.always && (window < s.alwaysMs || every !== PING_AFTER_MS)
      return withSmart(armedText(s, now, window) + (rolls ? `. Always is on, so your next turn makes it at least ${fmtDuration(s.alwaysMs)} at one ping per ${fmtDuration(PING_AFTER_MS)}` : ''))
    }
    return withSmart(statusText(s, now) ?? 'keepwarm is off')
  })

  on('command.run', { command: 'cache-tax' }, async ($, e) => {
    await reseat($, s)
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'guard') {
      if (words[1] === 'default' && !words[2]) {
        s.guardGen++
        s.guard = 0
        explicitRefuse = false
        await persist($, s, KEY_GUARD)
        return { text: 'guard reset to default: ask before cold sends; Headless prompts controls non-interactive SDK sends' }
      }
      if (words[1] === 'test' && !words[2]) {
        s.testOnce = true
        return { text: 'the next prompt you send asks as if the cache were cold, priced at this session\'s context; the test scores nothing, though a send into a cache that really is cold is scored as usual' }
      }
      const floor = words[1] === 'refuse' && words[2] ? Number(words[2].replace(/^\$/, '')) : 0
      const valid = words[1] === 'warn' ? !words[2] : words[1] === 'refuse' && words.length <= 3 && (!words[2] || (floor > 0 && Number.isFinite(floor)))
      if (!valid) return { text: '/cache-tax guard takes default, warn, refuse, refuse with a dollar floor such as refuse 5, or test' }
      s.guardGen++
      s.guard = words[1] === 'warn' ? 'warn' : floor
      explicitRefuse = words[1] === 'refuse' && floor === 0
      await persist($, s, KEY_GUARD, s.guard || 'refuse')
      return { text: s.guard === 'warn' ? 'guard set to warn: a cold send goes through with its price shown'
        : s.guard ? `guard set to ask at ${fmtUsd(s.guard)} or more: a cold send waits for ${SEND_LABEL} or ${KEEP_LABEL}, a cheaper one goes through with its price shown`
        : `guard set to ask: a cold send waits for ${SEND_LABEL} or ${KEEP_LABEL}` }
    }
    const guardStart = guardRead()
    adoptFresh(await Promise.resolve($.store.get(KEY_GUARD)).catch(() => LOOKUP_FAILED), guardStart)
    return { text: card(s, await $.clock.now()) }
  })

  // The message that pays. Only its first character is read.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    await reseat($, s)
    if (typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    const submitSid = s.sid
    // A ping restored for another model vouches for nothing: the guard goes back to the real response's clock. Whether
    // the first request says anything of the builds is turn.step's to decide, which a slash command reaches too.
    if (s.restoredPingAt && s.lastRequestAt === s.restoredPingAt) {
      const sid = s.sid
      const restored = s.restoredPingAt
      const model = await $.session.model()
      if (s.sid !== sid) return { drop: MOVED_TEXT }
      if (s.lastRequestAt === restored && model !== s.lastModel) {
        s.lastRequestAt = s.lastResponseAt
        s.restoredPingAt = 0
      }
    }
    const now = await $.clock.now()
    if (s.sid !== submitSid) return { drop: MOVED_TEXT }
    // A prompt no person sent would be dropped by the question nobody answers, so the test waits for one a person sent.
    if (s.testOnce && !UNATTENDED.has(e.origin.kind)) {
      s.testOnce = false
      const model = await $.session.model()
      if (model) s.lastModel = model
      tellUnpriced($, s)
      const sid = s.sid
      const send = sendLabel(s)
      const answer = await ask($, `cache-tax test, as if the cache were cold: ${costText(s)} ${saveText(s, now)} Send it anyway?`, send)
      // The answer can take minutes, and the cache may have gone cold while the question was open. The clock is read
      // before the conversation check, so nothing awaits between that check and the send.
      const answeredAt = await $.clock.now()
      if (s.sid !== sid) return { drop: MOVED_TEXT }
      if (answer !== send) return { drop: 'cache-tax test: not sent.' }
      // A test that lands on a cache that really is cold pays like any cold send, so it is scored like one.
      if (isCold(s, answeredAt) && s.ctx >= BIG_TOKENS) s.coldWritePending = true
      return next(e)
    }
    // Without the time of the last response nothing says whether the cache is cold: the price is shown once and the message goes through.
    if (s.resumedAt) {
      const cold = mayBeCold(s, now)
      s.resumedAt = 0
      if (cold && s.ctx >= BIG_TOKENS) $.ui.log(unknownText(s))
      return next(e)
    }
    if (!isCold(s, now) || s.ctx < BIG_TOKENS) return next(e)
    const unattended = UNATTENDED.has(e.origin.kind)
    // Hosts that start a process per turn (claude -p) lose the in-memory ack, so the refusal is also kept in the store.
    // A read that fails proves no refusal, so the prompt is guarded as usual.
    const guardStart = guardRead()
    const [acked, savedGuard] = unattended ? [undefined, LOOKUP_FAILED] : await Promise.all([
      Promise.resolve($.store.get(ackedKey(s))).catch(() => undefined),
      Promise.resolve($.store.get(KEY_GUARD)).catch(() => LOOKUP_FAILED),
    ])
    adoptFresh(savedGuard, guardStart)
    const at = await $.clock.now()
    // The guard mode can change while these reads wait, by a command here or a read of the stored one, so they do not
    // depend on it: whichever mode is in force when they return has what it decides on. The model is stale after /model
    // and prices the rewrite, so it is read last and nothing waits between it and the decision.
    const model = await Promise.resolve($.session.model()).catch(() => LOOKUP_FAILED)
    // Nothing below waits before the prompt is sent or the question opens, so it decides on what was just read; a prompt
    // whose conversation changed during the reads gets none of it.
    if (s.sid !== submitSid) return { drop: MOVED_TEXT }
    if (!isCold(s, at) || s.ctx < BIG_TOKENS) return next(e)
    // A lookup that failed leaves the model unknown for every figure below: no price, so nothing passes on one.
    const named = typeof model === 'string' && model !== ''
    if (named) s.lastModel = model
    else if (model === LOOKUP_FAILED) s.lastModel = null
    tellUnpriced($, s)
    // A refusal grants one resend, whichever rule would also let it through, so it is used up here: claimed in memory
    // before anything waits, so a second prompt in this process cannot use it, and deleted from the store before the
    // send, so another process cannot either. The conversation is checked again after that wait.
    const storedAck = typeof acked === 'number' && acked !== s.ackClaimed && s.lastResponseAt > 0 && Math.abs(acked - s.lastResponseAt) < ACK_SLACK_MS
    if (!unattended && (s.ackedAt === s.lastRequestAt || storedAck)) {
      s.ackedAt = 0
      if (typeof acked === 'number') s.ackClaimed = acked
      await $.store.delete(ackedKey(s))
      if (s.sid !== submitSid) return { drop: MOVED_TEXT }
      s.coldWritePending = true
      return next(e)
    }
    // A model with no price row has no estimate to compare, so the floor never lets it through.
    const usd = coldUsd(s)
    const guard = s.guard
    const optedIn = guardLoaded && headless && sendHeadless && !explicitRefuse && e.origin.kind === 'sdk' && guard === 0
    const under = guard !== 'warn' && usd != null && usd < guard
    if (guard === 'warn' || unattended || under || optedIn) {
      const why = optedIn ? ', since Headless prompts is set to send' : unattended ? `, since this ${e.origin.kind} prompt cannot be sent again` : under ? `, since it is under your ${fmtUsd(guard)} floor` : ''
      $.ui.log(`${guardText(s, at)} Sending anyway${why}; ${holdNote(s, at, false)}.`)
      s.coldWritePending = true
      return next(e)
    }
    // Ask before the turn starts: the button lets this very prompt through, still the user's own.
    const send = sendLabel(s)
    const answer = await ask($, `cache-tax: ${guardText(s, at)} ${saveText(s, at)} Send it anyway?`, send)
    // A person can take minutes to answer. If /clear or a resume moved the process to another conversation meanwhile, the
    // answer belongs to the old one: nothing is sent, scored or stored under the new id.
    if (s.sid !== submitSid) return { drop: MOVED_TEXT }
    if (answer === send) {
      s.coldWritePending = true
      return next(e)
    }
    if (answer !== null) return { drop: `cache-tax: not sent, nothing paid${usd == null ? '' : ` (${fmtUsd(usd)} saved)`}. Send it again to be asked again, or /clear and start from a note.` }
    // No dialog to answer (dismissed, or a run with no one to ask): refuse once, the resend pays.
    s.ackedAt = s.lastRequestAt
    if (s.lastResponseAt) await $.store.set(ackedKey(s), s.lastResponseAt)
    const override = headless && sendHeadless && explicitRefuse && e.origin.kind === 'sdk' ? ' Headless prompts: send is overridden by guard refuse. Use /cache-tax guard default to restore the default.' : ''
    const reason = `cache-tax: ${guardText(s, at)} Send it again to pay it, and ${holdNote(s, at, true)}. Or /clear and start from a note.${override}`
    if (headless) $.ui.log(reason)
    return { drop: reason }
  })

  on('turn.step', async function* ($, e, next) {
    let sid = s.sid
    let gen = s.gen
    let carried: State['carried'] = null
    let sentAt = 0
    if (!e.agentId) {
      await reseat($, s)
      sid = s.sid
      gen = s.gen
      // Capture the off count before the clock read; an off during that read must still defeat automatic arming.
      if (e.index === 0) s.turnOffs = s.offs
      const now = await $.clock.now()
      if (s.sid !== sid) return yield* next(e)
      // A compaction leaves a summary where tens of messages were; a rewind takes a few off. A request over fewer than half the
      // last one's messages is read as a compaction, whether or not session.compact arrived. The context stays as it was, so
      // turn.complete still scores a cold write this turn paid against it before the live figure replaces it.
      if (s.gen === gen) {
        if (e.messageCount * 2 < s.transcript) markCompacted($, s)
        s.transcript = e.messageCount
        gen = s.gen
      }
      s.lastRequestAt = now
      sentAt = now
      // A request moves the cache clock: what a restart cut off is behind it.
      s.restored = false
      s.cutOff = false
      // The first request after a resume across builds is the one whose response can show what the update kept, and
      // only while the other build's ping is still inside the hour.
      if (s.carried && now - s.carried.at < TTL_MS) carried = s.carried
      s.carried = null
      // What a request under another model re-writes is that model's doing and says nothing about the builds, however the
      // turn began: a model switched since the resume settles nothing, after a prompt or a slash command alike.
      if (carried) {
        const model = await Promise.resolve($.session.model()).catch(() => LOOKUP_FAILED)
        if (model !== carried.model) carried = null
      }
    }
    const previous = s.ctx
    const r = yield* next(e)
    if (s.sid !== sid) return r
    // Each request's write is priced at its own prompt length's tier (Haiku 5.5 changes price at 100k), not the turn's sum.
    const u = r.usage
    let kept: boolean | null = null
    if (sentAt && u) s.sent = { at: sentAt, cached: u.cache_read_input_tokens + u.cache_creation_input_tokens }
    if (!e.agentId && u && !s.compacted) {
      const price = priceOf(u.model || e.model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
      const rewritten = rewrittenTokens(previous, u.cache_read_input_tokens, u.cache_creation_input_tokens)
      const was = s.stepWrites ?? { tokens: 0, usd: 0, priced: true, largest: 0 }
      s.stepWrites = { tokens: was.tokens + rewritten, usd: was.usd + (price ? rewritten * price[1] / 1e6 : 0), priced: was.priced && (rewritten === 0 || price != null), largest: Math.max(was.largest, rewritten) }
      // Across a build change the same receipt is the evidence, against what the other build left cached: the context the
      // resume brought for a ping, what its last request cached for a response. Any rewrite of that says the prefix broke,
      // a read of most of it with none says it held, and anything between proves neither.
      if (carried) {
        const base = carried.base ?? previous
        kept = rewrittenTokens(base, u.cache_read_input_tokens, u.cache_creation_input_tokens) > 0 ? false
          : base > 0 && u.cache_read_input_tokens * 2 >= base ? true : null
      }
    }
    if (!e.agentId && u && s.gen === gen && awaitingPrefix(s) && u.cache_read_input_tokens + u.cache_creation_input_tokens > 0) {
      // A response over the new prefix can wait on a tool before turn.complete. Its summary write still scores nothing.
      s.prefixReady = true
      s.ctx = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      s.lastModel = u.model || e.model
      s.waitForTurn = false
      s.skipping = false
      s.skipSaid = false
      s.idleSpentUsd = 0
      s.idleGen++
      await arm($, s)
    }
    // Only a verdict the store does not already hold is written. Nothing waits on it: the step returns now, and the write,
    // optional from end to end and touching no state, lands behind it.
    if (carried && kept !== null && kept !== carried.held) void noteCarried($, s, carried.from, s.build, kept)
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const sid = s.sid
    const sessionUsage = s.sessionUsage
    const r = await next(e)
    if (e.agentId || s.sid !== sid || s.sessionUsage !== sessionUsage) return r
    if (e.usage) {
      sessionUsage.read += e.usage.cache_read_input_tokens
      sessionUsage.written += e.usage.cache_creation_input_tokens
    }
    // An off at any point in this turn wins over every window the turn would open; a host that raised no
    // step falls back to the count at completion.
    const offs = s.turnOffs ?? s.offs
    s.turnOffs = null
    const now = await $.clock.now()
    if (s.sid !== sid) return r
    // A sleeping host may deliver this turn before the expired window's timer.
    if (s.deadline && now >= s.deadline) await stop($, s, null)
    if (s.sid !== sid) return r
    // turn.step stamps the exact request time; when no step of this turn did, the turn's end is the floor.
    // A turn aborted before it sent anything touched no cache, so it leaves the clock alone.
    if ((e.usage || !e.isAborted) && now - s.lastRequestAt > e.durationMs) {
      s.lastRequestAt = now
      s.restored = false
      s.cutOff = false
      // A turn that raised no step leaves only summed usage, which can hide a rewrite: no verdict on a build change.
      s.carried = null
    }
    const sent = s.sent
    s.sent = null
    if (e.usage || (!e.isAborted && e.reason !== 'error')) {
      s.lastResponseAt = now
      // Which build sent the request behind this response, when, and what it left cached: after an update, a return inside
      // the hour reads that cache under the next build. Optional, like the warm ping, and nothing waits on it.
      if (sent && s.build) void persist($, s, `${KEY_BUILT}:${sid}`, { at: sent.at, responseAt: now, cached: sent.cached, build: s.build }).catch(() => {})
    }
    const compacted = s.compacted
    const prevContext = compacted ? s.preCompactCtx : s.ctx
    if (s.prefixReady || e.usage || (!e.isAborted && e.reason !== 'error')) {
      s.compacted = false
      s.prefixReady = false
      s.preCompactCtx = 0
    }
    if (s.lastRequestAt) s.resumedAt = 0
    s.waitForTurn = false
    if (e.usage || (!e.isAborted && e.reason !== 'error')) {
      s.skipping = false
      s.skipSaid = false
      s.idleSpentUsd = 0
      s.idleGen++
    }
    s.ackedAt = 0
    // Always covers a break within the idle budget and its window (six hours unless set otherwise) after a turn
    // that reached the cache (a turn that failed before any response touched nothing, and its cache may be cold): a
    // window of at least that length at the default period, which brings back a stopped window and replaces a shorter
    // one or a testing period. Another session's /keepwarm off or /keepwarm always changes the shared switch and its
    // window, so every such turn reads them.
    if (e.usage) {
      const gen = s.alwaysGen
      const shared = s.storeWrites.has(KEY_ALWAYS) ? (s.always ? s.alwaysMs : 0) : alwaysWindow(await $.store.get(KEY_ALWAYS))
      if (s.sid !== sid) return r
      // A /keepwarm always during the read set the switch and window itself; the read is older, so it is dropped.
      if (s.offs === offs && s.alwaysGen === gen) {
        s.always = shared > 0
        if (shared) s.alwaysMs = shared
      }
      if (s.always) await startWindow($, s, Math.max(s.alwaysMs, s.deadline - now), PING_AFTER_MS, offs, gen)
      if (s.sid !== sid) return r
    }
    const u = e.usage
    if (u) {
      if (u.model) s.lastModel = u.model
      tellUnpriced($, s)
      const prev = prevContext
      // A turn's usage is its responses summed, so a ten-step turn reports ten
      // reads of the context. The live window is the engine's figure; the sum
      // is only the fallback for a host that reports no tokens.
      const written = u.cache_creation_input_tokens
      const live = (await $.session.usage()).context.tokens
      if (s.sid !== sid) return r
      s.ctx = live && live > 0 ? live : u.input_tokens + u.cache_read_input_tokens + written
      // After compaction, only the preceding requests can prove a rewrite. Summed usage cannot separate the summary.
      const writes = s.stepWrites
      const write = writes ? writes.tokens : compacted ? 0 : rewrittenTokens(prev, u.cache_read_input_tokens, written)
      // With no per-request receipts this is a conservative estimate: later reads can hide an earlier rewrite.
      const rewrote = writes ? writes.largest : write
      const full = prev > 20000 && rewrote >= 0.5 * prev
      if (full || (s.coldWritePending && write > 0)) {
        // Priced per request when the steps reported usage; otherwise at the tier of the context the comeback re-sent.
        const price = priceOf(s.lastModel, prev || s.ctx)
        const usd = writes ? writes.priced ? writes.usd : null : price ? write * price[1] / 1e6 : null
        s.misses.push({ at: now, tokens: write, usd })
        // With always on, its own window governs renewal, shorter than three hours or not; the guard promised that one.
        const extend = autoWarm === 'on' && !s.always && s.deadline < now + AUTO_WARM_MS && s.offs === offs
        if (extend) await startWindow($, s, AUTO_WARM_MS, s.every, offs, s.alwaysGen, sid)
        if (s.sid !== sid) return r
        // Smart keepwarm arms below for every such turn, this one included; the window it opens is holdMs.
        const smartMs = !extend && smartOn(s) && s.offs === offs ? holdMs(s, now) : 0
        $.ui.log(`cold write of ${fmtTok(write)} tokens paid (${fmtUsd(usd)}).` +
          (extend ? pingFloor > 0 ? ` Keepwarm armed for up to ${fmtDuration(AUTO_WARM_MS)}` + (coldUsd(s) == null ? '' : '; pings may stop sooner at the idle spending limit') + '. /keepwarm off to stop.' : ` Keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)} so it is not paid again today; /keepwarm off to stop.`
            : smartMs > 0 ? ` Smart keepwarm holds the cache for up to ${fmtDuration(smartMs)}, while pings cost less than paying this again; /keepwarm off to stop.` : ''))
      } else if (s.coldWritePending && write === 0) $.ui.log(noRewriteText(s, now))
    }
    // Smart keepwarm: before any cold write is paid, every turn that reached the cache keeps it warm for as many pings as
    // cost less than the rewrite they avoid, priced at the context this turn left. Each turn sizes smart's own window again,
    // so a compaction, a dearer ping receipt or another model shortens it, and a context under the floor closes it. A window
    // armed by hand stays until smart's is longer, and an off at any point in this turn wins, as it does over always.
    if (u && smartOn(s) && s.offs === offs) {
      const windowMs = smartWindowMs(s)
      const owned = smartOwns(s, now)
      if (windowMs > 0 && (owned || windowMs > s.deadline - now)) {
        await startWindow($, s, windowMs, PING_AFTER_MS, offs, s.alwaysGen, sid, true)
        if (s.sid !== sid) return r
        // The first window smart opens in a conversation is the turn the rewrite outgrew the pings: say so, once, on any
        // host. No window open means an off or a newer command won the race, and that already decided.
        if (!s.smartTold && smartOn(s) && s.deadline > now) {
          s.smartTold = true
          $.ui.log(smartNotice(s, windowMs))
        }
      } else if (!windowMs && owned) {
        // Checked and closed with no await between, so the window closed is smart's own.
        await stop($, s, null)
        if (s.sid !== sid) return r
        $.ui.log(`smart keepwarm closed its window after this turn: ${smartText(s)}.`)
      }
    }
    s.coldWritePending = false
    s.stepWrites = null
    await arm($, s)
    return r
  })

  on('session.compact', async ($, e, next) => {
    const sid = s.sid
    const r = await next(e)
    if (!e.agentId && e.trigger !== 'precompute' && r.skip === undefined && s.sid === sid) {
      markCompacted($, s)
      // Between turns nothing is left to score, and the next turn's summary write is not a cold write.
      s.ctx = 0
      disarm(s)
      await arm($, s)
    }
    return r
  })
}
