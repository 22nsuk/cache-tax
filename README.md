<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/cache-tax-dark.svg">
  <img src="site/assets/cache-tax-light.svg" alt="Cache Tax" width="64" height="64">
</picture>

# Cache Tax for Claude Code

**Keep Claude Code's prompt cache warm during breaks.**

Cache Tax is a Claude Code mod that refreshes your prompt cache while you step away and shows the estimated rewrite cost before a cold send. In this fork it arms itself, for as long as warming costs less than the rewrite it avoids; `/keepwarm off` stops it. Pings cost tokens.

**[Install](#install)** · [About this fork](#about-this-fork) · [Website](https://cachetax.aidojo.si/) · [How it works](#how-it-works) · [Costs and limits](#cost-and-the-plan-limit-question) · [Commands](#commands)

In one real cold send on 2.1.1, a two-line recap in a 330k-token session triggered a **$6.61 estimate**. After resending, the reported cache write was **$6.28**. These are API-equivalent costs, not extra subscription charges.

## About this fork

This is [22nsuk/cache-tax](https://github.com/22nsuk/cache-tax), a fork of [karanb192/cache-tax](https://github.com/karanb192/cache-tax). It takes what it needs from upstream instead of tracking it wholesale. Upstream 2.7.0 is merged; the fork's own version is the one in [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json), raised by each change to what the mod does. This README describes the fork, so it differs from upstream's wherever the mod does.

What the fork adds:

- **Smart Auto keepwarm.** `smart` is a value of the [Auto keepwarm option](#options) that upstream does not have, and the default here. After every turn that reaches the cache with 50k tokens or more of context, keepwarm arms itself before any cold write is paid, for as many pings as cost less than the rewrite they avoid, 19 at most (16h15m), which is also what a model with no price row gets. The window opens as soon as a response arrives, so a first turn that stands at a question is held too. Each turn sizes that window again, shorter as well as longer, and a context under 50k tokens closes it. The first window in a conversation is announced once with a transcript line, with no dialog to answer, and `/keepwarm off` pauses smart in that session, also across a restart that resumes it, at launch or with `/resume`; `/keepwarm` turns it back on. Those two and `/keepwarm status` are the whole command under smart: it takes no window of your own and no `always`, so the window is always the one smart sized. `/keepwarm status` and the `/cache-tax` card say what smart does next, and `$.cacheTax.status()` names the mode in `autoWarmMode`.
- **Restart recovery.** A window restored after a restart is sized again by the first turn back. A resume that finds its window restored and the cache cold says that the restart cut warming off, in place of the plain cold line, and the row says so until the next turn. A stored warm ping is trusted across a Claude Code update once that pair of builds has been seen to keep the request prefix, which the first request back shows after a ping of the older build or, with no ping on record, inside the hour of the conversation's last request; until then the guard asks as before. [After a restart or an update](#after-a-restart-or-an-update) has the details. None of it wins back what a restart costs: a process that is not running cannot ping, and a restarted one cannot fork before its first turn.

What the fork leaves out:

- **Upstream's guard limits.** Upstream has `/cache-tax guard limits`, which on a subscription judges a cold send by the plan windows Claude Code reports and by a dollar ceiling, with a `no-fable` form for Fable and Mythos models. The fork has none of it: the command, its line on the card, the `guardLimits` field of `$.cacheTax.status()`, its README and site text and its tests are removed, and a limits record that upstream's release stored reads as the default guard. The cold-send fixes that came with it upstream are kept, and tested without limits: the stored guard mode is read again before a cold send and before the card, so one setting applies in every pane; a prompt whose conversation changed during the guard's reads is not sent; a refusal's single resend is used up before the allow rules and claimed in memory; and a failed refusal read or model lookup is guarded.
- **Upstream's Codex CLI plugin** (`codex/`, `.agents/` and its test), which runs apart from this mod, and the screenshots upstream added to its README and pull requests.

Pull requests this fork sends upstream are listed under [author:22nsuk in upstream's pull requests](https://github.com/karanb192/cache-tax/pulls?q=is%3Apr+author%3A22nsuk).

### Installing the fork

The commands under [Install](#install) install upstream's release from the `karanb192/claude-code-mods` marketplace, not this fork. The fork is installed from a marketplace of your own: a local folder whose single entry points at this repository with a `github` source. In that folder, `.claude-plugin/marketplace.json`:

```json
{
  "name": "my-marketplace",
  "owner": { "name": "me" },
  "plugins": [
    {
      "name": "cache-tax",
      "source": { "source": "github", "repo": "22nsuk/cache-tax" }
    }
  ]
}
```

`my-marketplace` and `me` are placeholders. Register the folder and install from it:

```sh
claude plugin marketplace add <folder>
claude plugin install cache-tax@my-marketplace
```

To update, refresh the marketplace, then update the plugin:

```sh
claude plugin marketplace update my-marketplace
claude plugin update cache-tax@my-marketplace
```

The new version loads in your next session, or after `/reload-plugins` in a running one ([plugin update](https://code.claude.com/docs/en/plugins/cli-reference#plugin-update)). An installed copy is replaced only when the version in `.claude-plugin/plugin.json` changes ([versions and updates](https://code.claude.com/docs/en/plugins/loading#versions-and-updates)), which is why each change to what the mod does raises it; a commit that leaves the version as it was is not picked up.

## Install

Needs [Claude Code 2.1.287 or later](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off), and Claude Code left running. Warming needs a one-hour cache, and under smart a five-minute one gets no pings at all; the guard and the price follow either lifetime from Claude Code 2.1.337. On 2.1.287 to 2.1.336 the mod counts every cache as one hour, so on a five-minute cache it can let a cold send through unasked and time a ping too late. Mods are on by default. Pings cost tokens, including uncapped output.

These two commands install upstream's release. For this fork, see [Installing the fork](#installing-the-fork).

```sh
claude plugin marketplace add karanb192/claude-code-mods
claude plugin install cache-tax@claude-code-mods
```

Restart Claude Code or run `/reload-plugins` in an open session. No early-access flag is needed. If you set `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` previously, remove it; current Claude Code ignores it.

In this fork there is nothing to arm: smart keepwarm opens a window by itself once a conversation holds 50,000 tokens, and `/keepwarm off` stops it. In upstream's release, or here with Auto keepwarm `off`, run `/keepwarm` in a warm session to arm six hours, or `/keepwarm 90m` for a window of your own.

**Check the main cache lifetime.** Included subscription usage defaults to one hour. API-key, usage-credit and cloud-provider sessions default to five minutes, so set [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) to `"1h"` for those billing paths. A 50-minute timer cannot protect a five-minute main cache, so on one the mod sends no ping at that period and says so (from Claude Code 2.1.337, which reports the lifetime). See [Limits](#limits) for the fork evidence and [Which cache lifetime the mod uses](#which-cache-lifetime-the-mod-uses) for the guard.

**Prefer a settings hook?** The [hook version](https://github.com/karanb192/claude-code-hooks/tree/main/plugins/cache-tax) warns by default, refuses once with `CACHE_TAX_BLOCK=1`, and provides a standalone status-line countdown. Warming is part of this mod.

Built by [Karan Bansal](https://karanbansal.in/). Read [the Cache Tax story and recorded cache costs](https://karanbansal.in/blog/cache-tax/).

### Add a cache countdown to the terminal status line

The countdown also works with warming off. It uses [Claude Code’s expiry and rewrite-token estimate](https://code.claude.com/docs/en/statusline#prompt-cache-fields) when available and falls back to the transcript. Install the Node.js renderer and its price table from the same revision. It runs locally alongside the mod without installing a second guard.

```sh
dest="$HOME/.claude/cache-tax-status"
src="https://raw.githubusercontent.com/karanb192/claude-code-hooks/da9c8f7251bbe344615ac5e1c77ee7616b43cbf2/plugins/cache-tax"
mkdir -p "$dest" &&
  curl -fsSL "$src/cache-tax.js" -o "$dest/cache-tax.js" &&
  curl -fsSL "$src/prices.json" -o "$dest/prices.json"
```

With no existing status line, add the following entry to `~/.claude/settings.json`.

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"$HOME/.claude/cache-tax-status/cache-tax.js\" --statusline",
    "refreshInterval": 60
  }
}
```

If you already use a shell script for the status line, keep its command and rows. Read standard input once at the top with `payload=$(cat)`. Use that variable for the existing rows, then append this line:

```sh
printf '%s\n' "$payload" | node "$HOME/.claude/cache-tax-status/cache-tax.js" --statusline
```

Set `refreshInterval` to 60 seconds or keep your existing shorter interval. A missing price row shows `n/a`. Update both files together when you change the pinned revision.

## Options

In `/config`, under cache-tax:

    Auto keepwarm:    smart | off | on
    Display:          band | status
    Ping floor:       2 (a number, 0 or more)
    Headless prompts: guard | send
    Prices:           (empty) | JSON, such as {"fable-5-3": [0.2, 16, 40]}

`smart` is the default, and the only value under which the mod sizes windows by what they save. `off` leaves keepwarm alone until you arm it with `/keepwarm`; the guard's wording then says keepwarm stays off, or names the time left on a window you armed. `on` is upstream's default, kept so that upstream's code and tests go on working here: after you pay a cold cache write, keepwarm arms itself for three hours. It does not arm on a cache that lives no longer than the ping period (a five-minute cache at the default 50 minutes), since no ping could hold it, and the cold-write line says so. Under `off` and `on`, `/keepwarm` takes windows, periods and `always` as in upstream.

`smart` arms keepwarm before a cold write is paid, not after. Every turn that reaches the cache with a context of 50,000 tokens or more opens a window, counted from its last request and sized to the pings this break's budget pays for: the rewrite divided by Ping floor, or with Ping floor 0, break-even (the rewrite less the warm read a return pays anyway, a limit smart enforces even with the floor off). Before any receipt a ping is priced at the cache read alone, so the window is an upper bound; from the first receipt the idle spending limit below trims it, and the cache is left to go cold where one more ping would cost more than the budget. No window gets more than 19 pings, 16h15m, however many the budget would pay for. A break has one window unless you type `/keepwarm` during it, after an off or once the window has ended: that opens a new one, whose 19 pings are counted afresh, while the break's spending limit carries over from one window to the next. A window of 19 pings holds a cache past a night away. On recorded breaks nearly every return came by then and the few later ones came days later, so a longer window cost more in sessions nobody came back to than it saved, on a model whose rewrite costs 80 pings as on one whose rewrite costs 40. Choosing the cheaper path is a bet on when you come back, which nobody knows ahead of time: stopping when warming has spent what a rewrite costs never pays more than twice what the better choice in hindsight would have, and a session you never return to wastes at most that budget, or 19 pings where that is less. Each turn sizes the window again from that turn's context, price and receipts, shorter as well as longer: a compaction, a dearer receipt or a model switch shortens it, and a context that falls under 50,000 tokens closes it with one line saying why. `/keepwarm off` closes the window and pauses smart in that session. `/keepwarm` turns it back on, and where the cache is still warm it opens the window at once, without waiting for a turn; one that is already open stays as it was sized. A window length, a period or `always` is refused with a line that says so, and an `always` stored under another value of the option is not read, nor cleared by an off. At the default floor, Fable 5.1 gets 19 pings (its budget would pay for 39), Opus 5.6 gets 19 (all its budget pays for) and Opus 5 gets 9, 7h55m. A model with no price row has nothing to compare, so it gets the 19 pings: at the smallest ratio of rewrite to read in the built-in tables, 20, they cost less than the rewrite. A release or the [Prices](#options) option can add its row. Smart opens no window where no ping could hold the cache, on a five-minute cache or when Claude Code reports nothing cached after the last request, and the card says which; where a cold send would open none, the guard gives the reason too, and offers `/keepwarm` only where that would open one. An open window closes at the turn that reports either. A window restored after a restart is sized again by the first turn back, whatever opened it, and its pings go out every 50 minutes.

Smart does not wait for a turn to end. The first response of each turn opens its window, or sizes the open one again. A later response does so where no window is open, as once the context passes 50,000 tokens, or where it was sized 50 minutes ago or more, so a turn that works for hours before it stands still has the whole window ahead of it. So a turn that stands for hours at a question or a tool does not lose the cache it just wrote, in a new conversation or after a night away with minutes left on the window. A response also starts a new break budget, and wakes a restored window that was waiting for a turn. From each response on, the row, the pings and their budget count the context that response left, not the last turn's; what the turn re-wrote is still scored against the context it began with. The window is counted from the last request, as the pings are, so a slow response does not add one. The turn's end sizes the window again as described above, and is the only place one closes.

The first window smart opens in a conversation, at the response where a rewrite first costs more than keeping the cache warm, is announced once with a line in the transcript:

    smart keepwarm is on: this conversation's 200,502 tokens now cost more to re-write after a break ($4.01) than to keep warm (about $0.05 a ping), so up to 19 pings (16h15m) a break keep it warm, within $2.01. /keepwarm off stops it in this session.

It is a line, not a question. A dialog holds the session until someone answers it, so an unanswered question after the first turn kept the next prompt from going anywhere. The only thing an answer could do, stop warming, is what `/keepwarm off` already does: it stops the window and pauses smart in that session until your next `/keepwarm`, also when Claude Code restarts and resumes the conversation, at launch or with `/resume`. `/clear` and a resume start a conversation that is told again at its own crossing.

Ping floor divides the estimated cold rewrite cost into an idle-break budget: 2 permits estimated ping spend below half a rewrite; 0 disables the limit. Before a ping, spend already observed in this break plus the next ping's estimate must be below that budget. The estimate uses the cheapest of the five most recent warm receipts, repriced for the current model and context, including its prompt tier. A new main turn resets spend; extending or stopping and re-arming a window does not. A skipped ping leaves the cache to go cold. The log and status say why, and `$.cacheTax.status()` exposes `pingSkipped` and `idlePingUsd`.

The first ping has no receipt, so it goes out. A later answer can cost more than estimated, so this is an estimate-based limit, not a guaranteed maximum bill. With no model price, context or priced receipts, no comparison can be made. Receipts and spend are in memory: a restart or new conversation clears them. Pings may end before the requested warming window.

Prices sets your own price rows, for a model the built-in table does not list yet or for rates that are not list price (a negotiated or partner rate). It is JSON of model to `[cache read, 1h cache write, output]` in dollars per million tokens, the order of the built-in table:

    {"fable-5-3": [0.2, 16, 40], "claude-opus-5-5": [0.4, 8, 20]}

- Name a model as the table does (`fable-5-3`) or by its full id (`claude-fable-5-3`, a provider or dated spelling included).
- A row for a listed model replaces its price; a row for an unlisted one adds it. Models you do not name keep their built-in row.
- Your row is the price at every prompt length. The built-in long-prompt tier for that model (Haiku 5.5 past 100k tokens) is not mixed in, so one row cannot express two tiers.
- A five-minute rewrite is quoted at 0.625 of your one-hour write figure, as for built-in rows.
- A value that is not valid is ignored whole: every built-in price stands, and one line at startup says what was wrong. A typo cannot zero a price or apply half of what you typed. One model under two spellings (`fable-5-3` and `claude-fable-5-3`) counts as not valid, and so does a model name with anything but plain ASCII characters in it, a line break or a tab included. The same spelling typed twice is settled by JSON itself before the mod sees it: the last one stands.
- `/cache-tax` adds a `Prices:` line so a shared card is not read as list price. It says when the model in use is priced by your row, and otherwise names the models your rows set, because the session's cold-write and ping totals price each request by the model that made it. The line never prints your figures. The guard's question does show the write rate it multiplied, as it always has.
- A resumed session is quoted at your row too, where Claude Code's own resume estimate would be at list price.
- Like every option it is read when Claude Code starts, so a change needs a restart. It is a plugin option, not a file or an environment variable: [what the mod can reach](#what-it-can-reach) is unchanged.

Display picks where the state shows while keepwarm is armed. `band` (the default) is the row above the prompt, with a text icon in terminals and the cube on Desktop; a session with no terminal or Desktop surface to draw that row shows the same text in the status entry under the prompt instead, one choice for the whole session. `status` always puts the text in the status entry and draws no row: use it when another mod owns the space above the prompt. There is no setting that turns both off: pings cost tokens, so an armed session always carries the row or the status entry. That holds for the session, not for every screen: while the row is on, a surface that never asks to draw it shows neither.

## How it works

Jump to: [Before a break](#before-a-break) · [Returning cold](#returning-cold) · [Shared and headless guards](#shared-and-headless-guards) · [Reading the card](#reading-the-card) · [When warming pauses or stops](#when-warming-pauses-or-stops) · [A recorded warming ping](#a-recorded-warming-ping)

### Before a break

**A window opens.** Smart keepwarm opens one by itself; with Auto keepwarm `off`, `/keepwarm` arms one. Either way it is bounded. After 50 idle minutes, a timer inside Claude Code sends one tool-less fork over the session's transcript. There is no background transcript-polling loop.

**Every ping is checked.** The mod reads usage after every ping and stops if reads are zero or writes reach 10% of reads. The idle spending limit can skip later pings before the window ends.

**Windows belong to individual sessions.** Under smart each turn sizes its own session's again. With Auto keepwarm `off` or `on`, `always` rolls each one forward: with it on, each of your turns that reaches the cache leaves at least the always window (six hours by default) at the default period, subject to the idle spending limit and a successful warm readback. `/keepwarm always 24h` makes that floor 24 hours instead, for every session (1h to 168h; bare `/keepwarm always` goes back to six). The same turn brings back a window that stopped, stretches a shorter one to the always window and resets a testing period; a longer window you set stays, through a restart or a resume too.

### Returning cold

**The guard asks first.** For a context of at least 50,000 tokens, the guard asks before your ordinary message goes out when its clock says cold ([which lifetime that clock uses](#which-cache-lifetime-the-mod-uses)). The question shows the estimated rewrite cost and warming guidance; its wording is under [Commands](#commands). **Send anyway** sends that message; **Don't send** drops it.

**When nobody answers.** If the dialog is dismissed or the host cannot answer it, the guard refuses once and the resend goes through. SDK hosts that can answer the dialog retain that choice.

**Ask only above a price.** `/cache-tax guard refuse 5` asks at $5 or more, including a model with no price row; cheaper sends log their price and proceed.

**After a cold write, keepwarm is armed.** A detected cold write prints what it cost and how long keepwarm now holds the cache. Under smart that is the window every turn gets. With the Auto keepwarm [option](#options) on `on` it is at least three hours, or the always window (six hours unless you set another) with `always` on, and with `off` nothing is armed. On a five-minute cache at the default 50-minute period the automatic window is not armed, because no ping could hold that cache; `always` still opens its window there, and the row says no pings go out. A session whose period is under five minutes (`/keepwarm 30m every 4m`) is armed as usual.

**When no rewrite is detected.** When a guard-allowed send has no detected rewrite, a completion note explains that no automatic cold-write window was opened, or names the existing warming state. This does not confirm the server's cache state from summed usage. A cold-write completion interrupted by `/clear` cannot open its automatic window in the replacement conversation.

### Shared and headless guards

**One guard setting for every session.** The guard mode is stored once. Each session reads it when it starts, again before it decides on a cold send, and when it draws the `/cache-tax` card, so a mode you set in one pane applies in the others without a restart. Of two reads in flight the one that started later wins, and a guard command in the pane itself wins over any read that started before it or while it was being stored. The model is read last whatever the mode, so a mode that changes while a cold send is being checked still decides on the price of the model in use.

**`Headless prompts: send`** opts non-interactive `sdk`-origin prompts into sending immediately at the default guard setting. Claude Code uses those same fields for both `claude -p` and Agent SDK turns, so the option covers both; it cannot distinguish the CLI from an SDK host. The default, `guard`, keeps asking, or refuses once where nobody can answer.

**An explicit guard still applies with `send`.** Explicit `/cache-tax guard refuse`, with or without a dollar floor, still applies with `send`; `/cache-tax guard default` clears that explicit preference.

**Remote people keep the guard; unattended prompts are sent.** Remote human messages (`composer`, `bridge`, `unclassified` and channel origins) keep the guard, even in a non-interactive host. Background notifications and scheduled prompts are sent with the price logged because no person can resend them.

**A headless refusal** returns its reason and logs it to the transcript/debug log. Use Claude Code's `--debug-file` when diagnosing a script. The mod API cannot set the process exit code or write a refusal to stderr; a refusal need not produce a nonzero exit or a reason on stdout. An opted-in run that hits a dollar floor must still be retried deliberately.

### Reading the card

`/cache-tax` shows the current cache estimate, warming window and this session's cold-write tally.

**The cold-write tally follows cache receipts.** For each request, it estimates the old context written again as the smaller of the reported write and the prior context minus the reported read. A missing tail smaller than 10% of the read is treated as a cache hit. New content on a hit does not count or arm keepwarm; a substantial partial rewrite still can. Each rewrite uses that request's model and price tier. A compaction's summary writes stay out of the tally; a rewrite paid before compaction retains its original context and price.

**Where the tally can miss.** If the host reports only summed turn usage, the estimate can miss a rewrite hidden by later cache reads, and a turn that compacted is left unscored without per-request receipts.

**Cache totals and ping spend.** The card also totals the main conversation’s cache tokens read and written across completed turns. Repeated reads in a multi-request turn count each time. Warming pings have a separate line with their receipt count and estimated cost (at list price, or at your [Prices](#options) rows), including usage returned by a failed fork. A failed attempt reporting zero tokens and a ping without a receipt add nothing. If only some receipts have a price, the card shows their estimated cost and how many receipts are unpriced. Both lines start fresh on process restart, `/clear` or a switch to another conversation. They survive compaction and `/keepwarm off`. Subagent turns are excluded.

**Why a cold write happened (`Last miss:`).** After a cold write, the cold-write line and a `Last miss:` row on the card say why, in Claude Code's words: `Claude Code's likely cause for its latest miss: the model changed`. Claude Code works the cause out from what it changed in the request (the model, the effort level, the tool list, the system prompt and the like), from an expired cache (`the five-minute cache had expired`), or else points at the server side. From Claude Code 2.1.337 the mod repeats that report and adds no guess of its own. When Claude Code could not tell, or named no cause, the row says that. The cause is shown only for a cold write this session paid, and only when nothing else was sent between that turn's end and the read of its report, since the report describes Claude Code's latest miss and a later request can replace it; such a write is listed with no cause. Like the tally, the row is kept in memory and emptied by /clear.

### When warming pauses or stops

- **A failed readback or the idle spending limit.** Both are described under [Before a break](#before-a-break); the limit is the Ping floor [option](#options).
- **Compaction.** Preparing or skipping a compaction leaves warming alone. An applied compaction pauses it until a main request reads or writes the new prefix. An armed window can then resume pinging while the turn waits on a tool or user answer.
- **After a resume or restart,** when the first ping goes out depends on what the mod knows:
  - **Already cold:** the session waits for your next turn before pinging. No ping goes onto a cache the mod knows is cold.
  - **Resumed warm:** the window does not wait. When a ping falls due the mod tries the fork.
  - **Nothing to fork:** a restarted process may have no conversation to fork until its first turn. If the ping comes back with nothing to fork, a one-line note says so once, the window is kept, and the pings start after your next message.
  - **Clock restored from a saved warm ping** (last bullet): the window waits for your next turn without trying a fork, and the row says so.
- **A busy API.** A ping refused by a busy API (429, 529, 5xx) is retried after 1, 2 and 4 minutes while it can still land before the cache goes cold.
- **The deadline and `/keepwarm off`.** A window ends at its deadline; `/keepwarm off` also cancels it. With Auto keepwarm `off` or `on`, it clears the always setting too, which stops every session rolling from its next turn; under smart, it is for its own session only, and a stored always stays as it is for the sessions that read it. With always on, each turn's end renews the window, except over a `/keepwarm` typed after that turn ended, which stands until the next turn ends.
- **A saved warm ping after a process restart** can stand for the response as the clock of an active window: see [After a restart or an update](#after-a-restart-or-an-update).

### After a restart or an update

After a process restart, Cache Tax can use the last confirmed warm ping to estimate the remaining time on an active window. The saved ping must match the conversation’s last real response and exact model, must be inside the cache lifetime it was sent under (one hour, or five minutes where Claude Code reported that), and must have gone out under this Claude Code build or under one this build has been seen to share a request prefix with. The first returning message still uses the real response time for resend acknowledgements. Hosts that omit the resume fields or build timestamp keep their existing fallback.

An update often leaves the request prefix as it was, but nothing says so in advance, so a pair of builds is trusted only on evidence. When the saved ping matches in all but the build and is still inside that lifetime at your first request back, that request's own cache receipt decides, scored as a cold write is: if it read most of the context from the cache and re-wrote none of it, the pair (the ping's build, then this one) is stored, and later resumes across the same two builds use the ping as they would within one build. With no such ping, as when an update closes Claude Code before the first one, the conversation's last request answers instead: each turn stores which build sent its last main request, when, and what that request left cached, and a first request back under another build, inside that request's cache lifetime, is read the same way against what the request cached, not against the resumed context, whose last answer it never cached. That return needs no restored clock, since inside the hour the guard does not ask; the pair it settles serves a later resume that has only a ping to go by. A first response that re-writes the context removes a stored pair, whichever of the two the trial went by. Until a pair is stored the guard keeps the real response's clock and still asks, and the resume line adds that a ping went out under another build, so the cache may still be warm if the update left the prefix unchanged and the estimate may be too high. Only that first request is read: a later one, a host that reports only summed turn usage, a compaction, a model switched before the send or named otherwise by the resume, or a model that cannot be read at that request proves nothing either way. The pairs are one stored list for every session, the eight seen last; two sessions that settle a pair at the same moment can overwrite each other, which costs at most one more question, or one cold send that goes unasked in each session relying on the pair before its removal lands.

A window that outlived a closed Claude Code is still stored when you come back, but nothing kept the cache warm meanwhile: a process that is not running sends no ping, and a restarted one has nothing to fork before its first turn. When such a window is restored and the cache is cold, with no warm ping to go by, on a cache its pings could have held, the resume line says so in place of the plain one: `resuming cold: keepwarm's last ping went out 3h37m ago and none could be sent while Claude Code was closed, so the cache went cold`, or that no ping is on record since the last response, then the price as before. The row reads `warming was cut off by a restart` where it would read `cold now`, until your next turn, `/keepwarm off`, `/clear` or another resume. This explains the loss and removes none of it: the first message back still pays the rewrite, the guard still asks, and pings start again after that turn. Under smart, a session that `/keepwarm off` has paused gets neither the window nor this line, whatever window another Auto keepwarm stored for it since: it stays off, and a cold resume gets the plain line. The line is worded for a restart because that is all the new process can see; a break that had already reached its idle spending limit before Claude Code closed reads the same. It needs the resume fields and the build timestamp, so hosts that omit them keep their existing fallback, as does a session whose classic events a managed plugin handles.

### A recorded warming ping

![Real keepwarm status showing a 75k-token cache read at $0.02](site/assets/keepwarm-receipt.png)

Sonnet 5, 16 September 2026: the status reported **75k tokens read at $0.02**. Nothing appeared in the conversation during the live run. This capture used the one-minute testing interval on 2.0.0; its card's $0.45 rewrite estimate used an older Sonnet price row, versus $0.30 for the same context with the current row. The two-cent ping is a receipt for that session, not a fixed price.

## Why a short message can cost so much

When the cached prefix expires, even “give me a recap” can trigger a rewrite of the old context before the answer. Cache Tax's Fable 5.1 price row compares a $20 one-hour write with a $0.25 cache read per million tokens: 80x per token, not 80x total savings. See the [pricing assumptions](#cost-and-the-plan-limit-question) and [Anthropic's price table](https://platform.claude.com/docs/en/about-claude/pricing).

New to caching? [Anthropic explains how Claude Code uses it](https://code.claude.com/docs/en/prompt-caching).

## Commands

With Auto keepwarm `smart`, the default:

    /keepwarm               turn smart keepwarm back on after an off; on a warm cache its window opens at once
    /keepwarm status        the warming window, next ping and last receipt, what the next turn arms, and this
                            break's ping spend against its budget
    /keepwarm off           stop, forget the window, and leave smart keepwarm off in this session

With Auto keepwarm `off` or `on`:

    /keepwarm               keep warm for six hours
    /keepwarm 90m           keep warm for a window of your own, 1m to 168h (also 2h30m, 6h)
    /keepwarm always        keep every session warm until six hours after its last turn, remembered across sessions
    /keepwarm always 24h    the same, until 24 hours after the last turn (1h to 168h)
    /keepwarm 6h every 2m   pinging every two minutes; a testing knob, 1m to 59m, forgotten after this window (with always on, at your next turn)
    /keepwarm status        the warming window, next ping and last receipt
    /keepwarm off           stop, forget the window, and turn always off

Always:

    /cache-tax              the card
    /cache-tax prune        delete the stored keys of windows that ended more than 168 hours ago
    /cache-tax guard warn   show the price and send (the hook's default)
    /cache-tax guard default
                            restore the default guard and let Headless prompts control non-interactive SDK sends
    /cache-tax guard refuse ask before a cold send, overriding Headless prompts: send
    /cache-tax guard refuse 5
                            ask only at $5 or more; below that, show the price and send
    /cache-tax guard test   ask once on the next prompt you send as if the cache were cold, priced at this session's context; the test scores nothing, a send into a really cold cache is scored as usual

`/keepwarm` rejects extra words, invalid durations and windows outside the limits, and under smart every word but `off` and `status`, without changing the current warming window. It also discards invalid or overlong stored deadlines on startup. A window that ends before its first ping is due says so in its reply.

A session that armed keepwarm and never came back leaves its stored keys behind. `/cache-tax prune` deletes them: for each window that ended more than 168 hours ago, its deadline first, then its ping period, its warm-ping record and what versions before 2.7.2 stored of whose window it was, and the reply counts what went. Newer windows, the current session's keys, the refusal records (`acked:`) and the global settings stay. Nothing runs it but you. It reads each deadline right before deleting it, but it does not use a conditional delete, so a window written for that session while the prune is still deleting its keys can lose its deadline, ping period or warm-ping record, whether one prune or two are running. That takes a session whose window ended more than a week ago coming back just as the prune reaches it. If a delete fails partway, or you resume into that conversation while the prune is on it, a ping period or warm-ping record can be left behind, and a later prune, which goes by deadlines, does not find it.

The question, verbatim as of this version, with **Send anyway ($4.01)** and **Don't send** beneath it:

    cache-tax: Cold for 19h00m. Rewrite: up to 200,502 tokens at $20/MTok, about $4.01 (warm turn: $0.05).
    Keepwarm: if rewritten, up to 16h15m, about $0.05/ping in cache reads. Errors or the idle spending limit can stop pings; cache may go cold.
    Send anyway?

It has three lines: the state and the `Rewrite:` price, the `Keepwarm:` line with its two sentences, and the closing question. Every part ends in a full stop, so it reads the same where a host runs the lines together. When the guard has a reason to state, such as a five-minute lifetime that only a ping timer has read, that reason is a line of its own after the first.

When the question is dismissed or a guarded headless run cannot show it, the refusal appears instead, and the resend goes through:

    cache-tax: the prompt cache went cold 19h00m ago. Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Send it again to pay it, and keepwarm will be armed for up to 16h15m, but may stop sooner at the idle spending limit. Or /clear and start from a note.

In a Desktop session on 2.6.0 (16 December 2026, a real cold send quoted at $0.15), choosing **Don't send** showed a card titled `A hook blocked your prompt`, with the text `Prompt dropped by a hook: cache-tax: not sent, nothing paid ($0.15 saved). Send it again to be asked again, or /clear and start from a note.` The title and the words before `cache-tax:` are the app's; the rest is the mod's line. Seeing that card after **Don't send** is expected and is not an error.

The figure is an upper bound. The context count the engine reports for a resumed session is the last response's input, cache read, cache write and output together, and the resume payload carries no separate output count to take off; on one 15-day-old session the guard said 330,316 tokens and $6.61 and the write that followed was 314k tokens, $6.28.

While keepwarm is armed and Display is `band`, a session shows either a row above the prompt or the status entry under it, never both. Which one is decided for the whole session, not for each surface. The row is on while a terminal or the Desktop Code tab is among the session's surfaces. A terminal session has its row from the start. The Desktop app runs its sessions with no surface at the start, so the row turns on once the app is named among the session's surfaces or first asks to draw the row. While the row is on, the status entry is cleared for every surface, and every surface that asks for the row, a phone included, draws it; a surface that never asks shows neither. The status entry carries the same text only while the session has no row: before the row turns on, after the last terminal or Desktop surface leaves, or when the row could not be turned on. A desktop or terminal surface that asks to draw the row counts as present from that request, also after it was reported gone. Where Claude Code cannot report the session's surfaces, the session goes by the surface it started on unless a client has joined or left since the start was raised, and a later join or leave it cannot read leaves the display as it was. Terminals use a bold `[>]` text icon with the state color. Desktop shows the Cache Tax cube, with a green lid for warm, orange for cold, and grey before the first turn or after compaction. The bold state label matches; the timer and receipt text use normal weight. A nonempty `NO_COLOR` selects a bold text icon on both surfaces and removes the state color. Both display choices say `warm`, `cold` or `unknown`, so color is never the only signal. These states use the same clock as `/cache-tax`, at the [cache lifetime Claude Code reports](#which-cache-lifetime-the-mod-uses); they are estimates, not a live server cache check.

Once the mod knows the context size, the armed display adds the token count and the estimated price (list price, unless the Prices option sets that model's row) to rewrite that context at the rate of the cache lifetime in force, named beside it (`1h rewrite` or `5m rewrite`). An unpriced model shows only the token count. After compaction, these figures resume when a request establishes the new context.

The row and plain status fallback refresh once a minute while keepwarm is armed, including while idle. Refreshing only updates the display; it sends no model request.

The row includes the warming window, next ping and last readback. A stopped loop shows a neutral symbol and its reason. `/keepwarm off` or an expired window removes the row. Surveys temporarily take priority, and other mods' content stays in the band. Display `status` shows the same labelled text in the status entry. With Display `band`, the plain status text is the fallback for a session that has no row, as described above; it is not kept for one surface while another draws the row.

The Desktop cube and the terminal's cold-state color follow Claude's light or dark theme. The embedded SVGs come from the website's official assets; maintainers can regenerate them with `python3 tools/generate-status-icons.py`. No image files are read or fetched at runtime.

The mod reads the theme and `NO_COLOR` once per activation: each time the session gains its row, before the row is drawn. Accepted theme changes update the icon immediately; ordinary redraws do not reread either setting. Set `NO_COLOR` before starting the session.

## Both forms installed

The hook and the mod share a name and a job, so having both means two guards on every cold send. The mod checks at session start whether the hook's `/cache-tax:status` command exists and says so once. Keep one guard. The hook remains an option for people who prefer settings hooks. Before uninstalling it, check your status line: the 🧊 row wired to `cache-tax.js` comes from the hook's files. This mod draws above the prompt while keepwarm is armed; it does not replace your shell status line.

## What it can reach

Validated on Claude Code 2.1.351:

    ❯ ./register.ts hooks: engine.create, config.set{key=theme}, ui.render{component=AbovePrompt} (default matcher key: plugin), session.*, session.start, session.end, classic.SessionStart, command.run{command=keepwarm}, command.run{command=cache-tax}, prompt.submit, turn.step, turn.complete, session.compact
    ❯ ./register.ts calls: $.clock.after (via arm, ping), $.clock.every (via updateStatus), $.clock.now, $.command.list, $.command.register, $.config.list (via settleDisplay), $.env.get (via settleDisplay), $.model.fork (via ping), $.session.id (via reseat, seat), $.session.model, $.session.surfaces (via readSurfaces), $.session.usage, $.session.version (via seat), $.store.delete, $.store.get, $.store.keys (via pruneEnded), $.store.set, $.ui.ask (via ask), $.ui.invalidate, $.ui.log, $.ui.resolve, $.ui.status (via settleDisplay, updateStatus)
    ❯ ./register.ts env reads: NO_COLOR

`session.*` is one hook over the session namespace that acts on two of its events: a client joining or leaving the session (`session.attach`, `session.detach`), after which the mod reads which surfaces the session draws on. That hook hands every other event of the namespace on at once, before it does anything: the hook itself reads nothing from the event, changes nothing in it, and adds no failure of its own. This is about the `session.*` hook only. The mod's separate hooks on `session.start`, `session.end` and `session.compact`, listed above by name, still read what the threat model below says they read. The pattern stands in for the two names because Claude Code refuses a whole module that names an event its build does not know, and this pattern always selects `session.start`.

Reach L2, drives Claude. Sees every prompt you type, every model request's timing and every answer's token counts.

The same scan is on [cache-tax's page in Awesome Claude Code Mods](https://mods.aidojo.si/mods/karanb192--cache-tax--cache-tax/), which records what thousands of other mods can reach.

    Threat model for cache-tax (reach L2, drives Claude)
    1. Reads:    of each prompt, whether it starts with a slash and nothing else (the text is passed on untouched, never kept, never logged); the time; which surfaces the session draws on (terminal, desktop app, phone), to decide where the state shows; in its `session.*` hook, of every event other than a client joining or leaving, only which event it is, to hand it on untouched (that hook does not read, keep or log the event's content; the mod's own hooks on session.start, session.end and session.compact read what this list names); the token counts and model id the engine already holds on turn.complete and on the fork's reply; the resume fields Claude Code computes for settings hooks; the command list and Claude Code’s version and build timestamp; the session id, the session's model and the engine's own context figure and start time, once per conversation the process runs, the main cache's lifetime and expiry among the engine's usage figures, there, after each main turn and as a ping timer fires, and under smart at a turn's first response and at a later one where no window is open or the open one was sized 50 minutes ago or more, with the likely causes Claude Code names for the last cache miss, read from those figures after a main turn and kept only for a turn that paid a cold write, and the model again before pricing a cold send and before each ping; the stored guard mode, at start and again before a guarded cold send that a person sent and before the `/cache-tax` card; the reason and session id of a conversation ending under /clear or an in-process resume; each main request's message count; from its own $.store, the keepwarm deadline, ping period, whether `/keepwarm off` paused smart keepwarm (also for the conversation an in-process resume opens), last warm ping clock and record of the conversation's last main request keyed by session id, plus the global always switch (and its window; not under smart) and guard mode with its dollar floor, and, when a stored ping or that record went out under another build, the pairs of builds seen to keep the request prefix; at start, the key list and every other session's last-request record, to find those an hour old; on /cache-tax prune, the name of every stored key and the deadline of each session; at load, its Auto keepwarm, Display, Ping floor and Headless prompts options; whether the session starts interactive
    2. Runs:     one $.model.fork per idle stretch inside a keepwarm window (armed by /keepwarm, by always, after a paid cold write, or with Auto keepwarm smart at a response and after each turn of 50k tokens or more), one per ping period (50 minutes unless the testing knob set it, floor 1 minute), never outside the window, never onto a cache the mod already knows is cold (it learns that from the clock and from the report at a turn's end, and under smart at the responses named above, not from a report of nothing cached that a ping timer reads mid-turn; see Limits), never after a readback that read nothing or wrote at least a tenth of what it read, when prices and receipts are known, only while observed idle spend plus the next estimated ping stays below the rewrite cost divided by Ping floor (0 disables the limit); one question in Claude Code's own dialog before a cold send goes out, or on the next prompt after /cache-tax guard test
    3. Sends:    nothing leaves the machine except the fork, an API request over the session's own transcript with a fixed one-line prompt
    4. Persists: in $.store, the keepwarm deadline and the ping period under this session's id (with always on, rewritten after each turn), and, while `/keepwarm off` has smart keepwarm paused, true under the same id (deleted by the next `/keepwarm` that arms or turns smart on, whatever Auto keepwarm is by then, and from the id of a conversation that ends under /clear or an in-process resume; under smart, `/clear` moves it to the next conversation's id, as the pause itself moves, and an in-process resume stores it there when either the process or the conversation it opens was paused), the last confirmed warm ping’s request time, preceding real response time, exact model and build (and the cache lifetime, when it is five minutes) under the same session id, the build that sent the conversation's last main request with that request's time, the time of the response it got and the tokens it left cached under the same id (rewritten at the end of each turn, deleted by /clear, an in-process resume or a compaction, and at the start of any session once the request is an hour old), and the always switch (true, or its window in milliseconds) and the guard mode (a dollar floor is stored in its place) for every session, with up to eight pairs of Claude Code build ids (version and build timestamp) seen to keep the request prefix across an update, written when the first response after an update settles one and deleted with the last pair; after a refusal, the time of the last response under this session's id, so a resend from a new process (claude -p starts one per turn) goes through, deleted by that resend or /clear; a window that has ended is deleted at stop and at this session's next start, together with the bare keys of a 2.1.0 store; the mod never deletes another session's window keys on its own, because a read followed by a delete cannot be made atomic against that session renewing its window, so a session that armed keepwarm and never came back leaves its window and warm-ping keys behind until you run /cache-tax prune, which deletes those of windows that ended more than 168 hours ago and carries that same limit, and one paused by `/keepwarm off` its pause; its last-request record is, once an hour old, since one is written per conversation and losing one to that race costs only the evidence of one update; the session's main cache-token totals, ping receipt count and estimated spend, cold-write tally, up to five warm ping receipts and idle ping spend live in memory and die with the process
    5. Hostile input: the only text it parses is the argument of its two commands, matched against a duration regex, a dollar amount and a few literals; the dialog's answer is only compared with its own two labels; of the prompt text only the first non-blank character is inspected, for a slash; tool results and files never reach a branch; the fork's prompt is a constant, so nothing crafted can be sent through it; the guard only ever drops the user's own message: after Don't send the resend is asked about again, and after a dismissed or unanswerable question the resend is unconditional; if a hook throws, the engine skips it and the message enters unguarded, with one dim line

## Cost and the plan-limit question

Prices are the list table, where Fable 5.1 reads at $0.25, writes the 1h tier at $20 and answers at $50 per million tokens; Fable 5.2 ($0.20, $16, $40) and Sonnet 5 ($0.20, $4, $10) have their own rows. Only listed versions are priced: a model newer than the table shows `n/a` for dollars and one line saying it has no price row yet, and it never takes an older model's rate. The Prices [option](#options) adds a row for one, or replaces a row with your own rate. On an API key the arithmetic is plain. A ping bills the cache read, its own few uncached tokens at the base rate, and whatever the model says back at the output rate; the displayed ping cost counts all of it, since a fork takes no output cap and a model at high effort may think before it says "warm". A comeback after the lapse is a write. The card prints the read-only upper bound for your model, 80 pings on Fable 5.1, with the idle that covers at the current ping period; a real ping costs a little more than a read, so the true break-even sits below that number. On a subscription the dollars are a yardstick, not the bill, and how a cache read weighs against the 5-hour and weekly limits is not documented anywhere I could find. Watch the rate-limit row of your status line during the first window.

## Which cache lifetime the mod uses

The main conversation's cache lives one hour or five minutes, [depending on billing and settings](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets). From Claude Code 2.1.337 the mod reads the lifetime and the expiry Claude Code reports after each turn, and uses them for the guard, the card, the band and the ping schedule. `/cache-tax` names the lifetime beside the state: `warm, 3m left (5m cache)`.

- **Between reports** a request or ping the mod timed moves the clock: the cache is taken to live its reported lifetime from that moment. The guard does not take a fresh report at the send, so a request the mod never timed (another mod's fork, a turn on another model) cannot make it quieter.
- **Before the first report**, and on Claude Code older than 2.1.337, the mod assumes one hour. On a five-minute cache that clock is wrong: the guard can miss a cold send, and a ping can go out after the cache is gone. On resume it uses Claude Code's own verdict for the resumed session: a cache it calls expired inside the hour is a five-minute one, and cold.
- **Price:** a five-minute write is 1.25 times base input and a one-hour write twice it ([cache pricing](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing)), so a five-minute rewrite is quoted at 0.625 of the one-hour row. A paid cold write is priced by the lifetimes its own usage names.
- **Nothing cached:** when Claude Code's report at a turn's end says the last request left nothing cached, the next send has no cache to read, so the guard treats it as a cold send from that request and no ping goes out. A ping timer does not act on that report while a turn is still running (see [Limits](#limits)). The report does not say why nothing was cached, so the guard's words claim no more than it knows: `Claude Code reports nothing cached after the last request`, then both prices the send can have. With prompt caching turned off no entry is ever written and each send pays ordinary input (half the one-hour write rate); if the send does write a cache, it pays the rewrite. The question promises no saving and no warming in that state, since with caching off the next send costs the same and keepwarm has nothing to hold, and `/cache-tax` shows `nothing cached` with both prices in place of `COLD`. The guard still asks on every send over 50,000 tokens there; `/cache-tax guard warn` shows the prices without asking.
- **Warming:** pings run only at a period shorter than the lifetime. On a five-minute cache the default 50 minutes sends none, Auto keepwarm does not arm after a cold write or, under `smart`, after a turn, and the band, the card and the question say why. A ping timer reads the report again as it fires and takes a shorter lifetime from it, so a turn still running that was answered on a five-minute cache gets no ping from the hour's schedule. The clock and the price shown follow that shorter lifetime, but a send is not let through on the lower price: until a report replaces the timer's finding, the guard's dollar floor is judged at the one-hour price, and the question and the card's `Guard:` row say so. That holds across a compaction, and across a restart that brings no report of its own. Until that timer or the turn's end, the row and the card show the lifetime the last turn reported.

These are Claude Code's figures and the mod's estimate from them, not a check of the server's cache.

## Limits

- Mods require Claude Code 2.1.287+. They are on by default, but local settings, safe mode or organization policy can prevent them from loading. See [mod controls](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off).
- The 50-minute schedule needs a one-hour main cache. Included subscription usage has it by default. Other billing paths need [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) set to `"1h"`. On a five-minute cache no ping goes out at that period; one under five minutes does, such as `/keepwarm 30m every 4m` with Auto keepwarm `off` or `on`, and the card's break-even line counts what those pings cost against one rewrite.
- The cache lifetime is Claude Code's report, and it starts with the first response of a process. Until then a resumed session is judged on Claude Code's resume fields, and on the one-hour clock where those name no lifetime: a five-minute session resumed inside its five minutes can still pass a cold send unasked until that first response, and one resumed more than an hour on is quoted at the one-hour price until then.
- A ping timer acts on a shorter lifetime it reads, not on a report that nothing is cached. If a response of a turn still running left nothing cached, a ping due before that turn ends still goes out and pays ordinary input or a cache write on the context, whichever its usage shows; that usage then stops the loop. 2.5.1 and earlier send the same ping.
- The mod learns a new lifetime at a turn's end and when a ping timer fires, and under smart also at a turn's first response and at a later one where no window is open or the open one was sized 50 minutes ago or more. On a five-minute cache at the default 50-minute period it arms no timer. So under `off` and `on`, a cache that goes from five minutes to one hour inside a turn (usage credits back to plan usage as a window resets) gets no ping until that turn ends: a tool that then runs past the ping period lets the one-hour cache lapse, where a version that always assumed one hour would have pinged. Under smart no window is open on a five-minute cache, so the next response reads the new lifetime and opens one. The other direction, one hour to five minutes, is caught by the timer's own read.
- One transcript-verified return at the default interval, Fable 5.1 on a subscription, 19 September 2026: `/keepwarm` armed at minute 42 of a break, the ping fired at minute 50 and read 157k, and the message sent at minute 62 read 156,886 tokens from cache and wrote 2,255. Claude Code's own cache countdown reset to 58 minutes after the ping, so the fork carried the one-hour TTL. One run, one configuration: it shows the ping kept that cache alive past the hour, not net savings for every setup. Claude Code documents forks in its non-main request bucket, normally five minutes. In this run, the fork still read the one-hour session prefix and reset the native countdown. That is observed behavior in one configuration, not proof that every provider handles the buckets identically.
- A ping that reads warm proves the cache was warm then. Prefix changes can invalidate the cache regardless of time. The exact effect depends on the model and when Claude Code applies the change; see [Claude Code's cache behavior](https://code.claude.com/docs/en/prompt-caching).
- Resume fields let the guard check the first ordinary send after resuming. If those fields are absent, the first turn seeds its clock and context.
- On Team and Enterprise accounts a managed plugin seated above this mod handles the classic events and compaction and continues beneath it, so they never reach the mod. It then learns a `/clear` from the session's end, so keepwarm stops and the new conversation gets its own window; a resumed transcript's context from the engine's figures, with no time of its last response, so from an hour after that transcript's first launch the first message logs what a cold send would cost instead of refusing; and a compaction from a request over fewer than half the previous one's messages (a rewind takes a few off, a summary replaces tens), so a ping or a send between the compaction and that request still sees the old context. The summary written after a compaction is never scored as a cold write; a cold write the same turn paid before it still is, when the host reports usage per request. A window carried through an in-process resume moves to the new session's keys.
- The guard's token count is an upper bound: it is the context the engine reports for the last response, which on a resume includes that response's output, and the mod has no separate output count to subtract.
- The cold-write tally is per session and in memory; /clear empties it.
- The cause beside a cold write is Claude Code's likely cause for its latest cache miss as that turn ended. It is a report, not a check of the server's cache. A turn of several requests can miss more than once: the tokens and the price are the turn's, the cause is the last miss's.
- Context size is the engine's live window figure. A turn's own usage is its responses summed, which on a ten-step turn is ten reads of the context, so it is only the fallback where the host reports no live figure.

## Local development

From a local checkout, load it for one session:

    claude --plugin-dir .

To keep it installed, use the [marketplace commands](#install).

Sending a change? [CONTRIBUTING.md](CONTRIBUTING.md) says what evidence a PR needs.

## Prove it on your own session

The mock-clock tests prove the timer, the guard and the scoring, not that a fork hits the main cache. One ping proves that, and it costs a cache read plus the answer. Smart keepwarm takes no testing period, so set Auto keepwarm to `off` in `/config` for this. In any warm session:

    > Reply with one word: ready
    > /keepwarm 1h every 1m

Watch the row above the prompt after a minute, or the status entry when Display is `status` or the session has no row. `last ping read 20k $0.01` reports the fork's readback. `keepwarm stopped: the ping read ... and wrote ...` means the readback did not meet the warm threshold; the loop has stopped. `API busy, ping retry 1 of 3` means a 429, 529 or 5xx is being retried; the loop stops if the API is still busy after three retries or a minute before the cache goes cold. `nothing to fork yet` means the process has no conversation to fork, as after a restart; the window waits for your next message. `warming was cut off by a restart` means the window was restored after Claude Code had been closed for over an hour, so the cache is cold; the first ping comes after your next turn. Any other API error, an interruption or an empty reply stops the loop with a reason. Older engines that return null show a combined cold-snapshot or API-failure message. Finish with `/keepwarm off`, and set Auto keepwarm back to `smart`. This short check establishes a cache read, not retention across the default 50-minute interval.

## Tests and typecheck

Run from the repository root:

```sh
claude plugin validate .claude-plugin/plugin.json
claude plugin test .
```

The [925 tests](tests/register.test.ts) use a mock clock and engine. Those that came from upstream run with Auto keepwarm `on`, upstream's default. They cover:

- **Prices option:** a row replaces a listed model's price in the card and the guard and adds an unlisted model with no missing-row notice, a model it does not name keeps its built-in row, a row stands at every prompt length, a five-minute rewrite takes 0.625 of it, the card marks a price that is yours without printing it and names your models from a list-price one, a paid cold write stays marked after a model switch, a rate that is no exact binary number still meets a floor set at the price on screen, a floor typed to the estimate's last digit is met with nothing rounded first, the idle budget is met at the figure on screen (five pings of $0.09 against $0.45), a rewrite whose turn ends after a later turn on another model is priced at its own model's row, a model with no row of either kind says so, a resumed session is quoted at your row, and a value that does not parse, a negative, zero, missing, extra or quoted number, a row that is no array, a value that is no object, a model named under two spellings, a line break, a tab or any other character outside plain ASCII inside a model name and one bad row beside a good one each leave every built-in price standing with one line saying why.

- **Cache lifetime:** a five-minute cache asks at minute six at the five-minute price; the reported expiry decides to the second while it describes the last request, and a ping or a later request counts the lifetime from itself; reports change in both directions, an unreadable one is dropped whole, one that says nothing is cached is cold at once, an older read landing late brings neither its report nor its smaller context, a newer read with no readable report does not silence the older one, a startup read that lands after a resume says nothing about the next conversation, a conversation left and come back to during a read keeps that read out, a ping timer takes a shorter lifetime from the report it reads as it fires and nothing that would quiet the guard, and while only the timer has named five minutes the floor and the ceiling are judged at the one-hour price, across a compaction and a restart too, a cold send is judged on the last turn's report and not on one read at the send, a rewrite whose turn lands after the next one is scored once at its own lifetime, one whose turn waited on the store while the next turn ended leaves the later turn's model, keeps the live context size its late read brings, and opens a window only if no later turn's end was read first and its own lifetime could be held, without taking the window from a cold write that overtook it or replacing a /keepwarm typed after the turn ended, nor does that turn bring back an always switch the later turn read as off or renew over a window set since, and one read for a conversation that ended does not reach the next. On resume the engine's expired verdict inside the hour names the five-minute cache, and its rewrite estimate names none. No ping goes out at a period the cache does not live through, and a five-minute ping receipt is good for five minutes after a restart.
- **Nothing cached:** the question, the refusal with no one to ask, the guard warn line and the card say what Claude Code reported and give both prices (ordinary input if prompt caching is off, the rewrite if the send writes a cache), with no "went cold", no warm-turn figure, no saving and no promise of warming; the send button names no price; `guard test` asks with the same two prices; a report that changes while the question is open leaves the line after the answer saying what was asked, and a window armed meanwhile is the one the refusal promises; a model with no price row gets the sentence without figures; a request timed after the report, or a later report with a cache, brings the ordinary wording back.
- **Why a cold write happened:** the line and the card repeat the causes Claude Code reports for it (a changed model or effort, an expired cache, the server side, a name the mod does not list, unknown, none), with no cache report they say nothing, causes on a turn that paid no cold write are not shown, a causes field the mod cannot read does not cost the lifetime and the other way round, names that are not the engine's are dropped, a rewrite that another turn or the next turn's first response follows before its report is read names no cause (held at the usage read and at the store read before it), the card shows the latest write by its turn's place where two end in the same millisecond, and /clear starts the row afresh.
- **Auto keepwarm option:** off scores a paid cold write without arming keepwarm and says so in the refusal and the question; a window armed by hand is promised until its deadline and keeps pinging; always still renews for six hours.
- **Smart keepwarm:** arms after the first warm turn with no cold write paid, is what a session with no option set gets, renews at each turn, opens nothing under 50k tokens, gives an unpriced model nineteen pings and claims no comparison for it, stops at 19 pings or at the budget, whichever is less, across eight pairs of model and Ping floor, stops at the idle budget and names its window in the question and the paid-write line, holds break-even with Ping floor 0, shortens its window at the turn after a dearer receipt, closes it when the context falls under 50k tokens, also after an in-process resume, pauses on `/keepwarm off` until the next `/keepwarm`, opens nothing on a five-minute cache or with nothing cached and closes its window at the turn that reports either, leaves a window alone at a turn that a later turn overtook, says what it does in `/keepwarm status` (and nothing without smart), and reports its mode through `$.cacheTax.status()`. `/keepwarm` on a warm cache opens the window at once, counted from the last request; on a cold one, or before any turn, it says the next turn does; it leaves an open window as it was sized, clears a stopped one's line, and takes back an off typed earlier in a turn still running. A window, a period, `always` or any other word is refused and writes nothing, with a window open or paused, and the command menu offers only what the option accepts. A stored always is never read under smart and stays through an off. An off and then `/keepwarm` while a turn's end reads usage leaves the window `/keepwarm` opened, and a window smart left is restored under `on` and `off`. A turn that closes the window says only that, also after a cold send that re-wrote nothing. Where a send would open no window, the question, the refusal and the warn line give the reason, with an off too: a five-minute cache, no ping that pays, or a context under 50k tokens in `guard test`. A window is stored as its deadline alone: a restored one, with an owner an earlier version stored or a testing period beside it, is sized or closed by the first turn back and pings at 50 minutes, and a `/keepwarm off` during the read at start is not undone. Its announcement comes once, as a transcript line at the crossing turn and not before; it opens no dialog, so the next prompt goes straight through and warming goes on; `/keepwarm off` after it stops and pauses, and `/keepwarm` does not repeat it; `/clear` tells the next conversation again. The pause is stored with the conversation: a restart that resumes it keeps the pause at launch, also when the CLI's classic resume comes before the start and when another Auto keepwarm stored a window since, which then sends nothing and is promised nothing while its last ping still answers for the cache, and through an in-process resume from a new process, which pauses the conversation it opens when either the process or that conversation was paused and carries no window into it; `/clear` hands the process's pause on; an arming command takes it off under any Auto keepwarm, also while the start or the in-process resume still reads it, and so does a turn that opens smart's window during that read; a `/keepwarm off` under another option stores no pause and leaves a stored one in place; and an unreadable value or anything but true pauses nothing, at start as at an in-process resume, which still moves the window to the new id.
- **Smart keepwarm from the first response:** a first turn that stands at a question for five hours is kept warm, told once and sized again at its end; nothing opens under `on`, for a subagent's response, one that reached no cache, one under 50k tokens until the turn grows past it, or one Claude Code reports as a five-minute cache or as nothing cached; a failed usage read leaves the one-hour clock; a `/keepwarm off`, a `/clear` or the turn's end during that read decides instead of it; a restored window with nothing to fork pings from the first response back, and so does one whose budget was spent; a return with minutes left on the window sizes it again; a later response writes nothing while a window sized within the last 50 minutes is open; a window that ends while the response is out is opened again by it, and a compaction or a `/clear` meanwhile makes the response old news; what a first turn writes again of its own is not scored; a rewrite the return paid is scored against the last turn's context, also with a compaction later in the turn; a context grown at the first or a later response is what the pings are budgeted and shown at, under smart only; a five-minute report from the turn before does not outlive an hour-long one; a response or a turn's end half an hour after its request adds no twentieth ping, and a turn that ends hours after its window writes none; the usage read of the turn before, landing after this turn's response, does not take the context back; three hours of work before a question leave the whole window, written once an hour.
- **An older turn's end that comes late:** leaves the record of the request a later turn sent, also when that request was answered before the end was raised, while it waited beneath the mod, or when the end brings no usage; an off typed in either turn counts for that turn; and a compaction while the end waits is the next turn's, whose summary write is no cold write, with no record of the old prefix left by it or by one before the end.
- **A `/keepwarm` typed after a turn ended:** under `on` and `off`, a window typed while that end reads always, or while the conversation after a `/clear` is being seated, stands until the next turn ends; one typed inside the turn is renewed at its end.
- **Ping floor option:** cumulative spend stops a long break, a main turn resets it, re-arming cannot reset it, a recent cheap receipt survives an expensive outlier, a model switch is priced before the next ping, and an off command during the model read cancels that ping. A ping billed across a stop still counts, one finishing after a turn does not, and an errored turn keeps the skip. Existing skip, compaction, clear, unknown-context and disabled-limit coverage remains.
- **Headless prompts option:** opt-in for non-interactive SDK prompts, SDK dialog answers, interactive SDK and remote human guards, explicit refusal and dollar floors, resetting to default, and a prompt arriving while stored preferences are still loading.
- **One setting for every pane:** a mode another pane stored, used at the next cold send and shown on the card, a guard command here winning over a stored mode still being read, a failed read leaving the mode alone, a startup read that finishes after the read at a send, two reads in flight resolving in either order, a read begun while a guard command was still storing, and the headless opt-in waiting for the stored mode.
- **Guard:** the Send anyway / Don't send question, its dismissed fallback and the guard test, refuse once and resend, including from a new process and after an API error with no response, warn mode, a dollar floor (under it, at it, an unpriced model, a model switched since the last turn), slash commands, small contexts, prompts nobody typed, resume seeding and cold-write scoring.
- **Reads a cold send waits on:** a model switched while the clock is read under a dollar floor, a failed model lookup under one (asked, with no price on the question or its button), a guard command while the model is read, a conversation that changes during that read, a dismissal's single resend used up even when the floor would let it through, two prompts in flight on one refusal, a failed refusal read, a resend held until its refusal is deleted and dropped if the conversation changed meanwhile, and a slow usage read at a turn's end that leaves the cache clock alone.
- **Warming:** command defaults and refused windows and periods, always/off, always with its own window and the windows it refuses, always after `/clear`, always rolling from the last turn, idle resets, usage-based stopping, cold-window expiry and delayed timers after sleep.
- **Session state:** isolated store keys, restored windows, legacy cleanup, clear/compaction resets and subagent isolation. A clear during an automatic window's clock or store wait cannot arm the next conversation or erase its manual window.
- **A restart that cut warming off:** a resume into a restored window with the cache cold says when the last ping on record went out, under this build or an older one, or that none is on record since the last response (no record, one of an earlier turn, one with no response time), once and in place of the plain line, with the price only at guard size; the classic resume ahead of `session.start`; the row and the card carrying the note; the plain line kept with no window restored, with always opening its own, for a ping inside the hour under another model and after an in-process resume; the nothing-to-fork line kept for a restart inside the hour; the note cleared by the first turn back, with or without a step, by `/keepwarm off` and by `/clear`; a `/keepwarm off` or `/clear` during the resume's store read leaving no line and no note; and a classic resume that arrives after the first request back finding nothing restored.
- **A warm ping across an update:** with nothing seen of the pair of builds the guard still asks and the one resume line says the estimate may be too high; a first response that reads the context from the cache stores the pair, and a stored pair restores the ping with no line, no question and no second write; only the exact pair in that order counts, and anything else stored there is nothing seen; a pair relied on is removed when the first response re-writes the context, the last one taking the list with it; a rewrite, a read of under half the context or no cache tokens stores nothing; a ping an hour old by the first request, a later request, a host that raises no step, a ping for another model, a model switched before the send, also when a slash command starts the first turn, and the first request of the conversation after a `/clear` prove nothing; a host that calls the cache expired inside the hour keeps its own line; a restart inside the hour tries the pair without a line; the list keeps the eight pairs seen last; a failed read or write of the list breaks neither the guard nor warming; a `/keepwarm off` or `/clear` while the list is being read restores nothing, with a send meanwhile still guarded; and the first step back returns without waiting for the list to be written.
- **The last request across an update:** each turn stores which build sent its last main request, when, and what that request left cached, a subagent's request aside; with no warm ping on record, or only an earlier break's, a return inside the hour under a new build that reads that cache stores the pair, measured against what the request cached rather than the resumed context, and one that re-writes it takes the pair off the list, a pair already held being written no second time; the record of an earlier response or of this very build, a last request more than an hour before the first request back, a model switched before the send or named otherwise by the resume (for a first turn a slash command starts too), a model that cannot be read at the first step, which goes on regardless, and a malformed record settle nothing; a warm ping of the older build goes on trial ahead of the record, so one inside the hour settles a pair when the request is over an hour old; `/clear`, an in-process resume and a compaction forget the record; and at start every other session's record an hour old goes, unreadable ones too, without the start waiting on it.
- **Prune:** only windows that ended more than 168 hours ago go, each with what an earlier version stored of whose it was, with exactly 168 hours, unreadable deadlines, `acked:` records, orphaned keys and global settings kept; a window renewed while an earlier one is being deleted keeps every key, one written again right after its delete keeps the keys beside it, a conversation resumed into while the prune reads its deadline is left alone, a `/keepwarm off` there does not wait on any of the prune's deletes, a window written while the ping period is being deleted keeps its warm-ping record, a ping period the current session is writing is left to it, as are a conversation it is still ending and one it has left with a write still out, a failed delete keeps that window's other keys and goes on, and nothing is removed when the keys cannot be listed or the command carries another word.
- **Compaction readiness:** preparing or skipping a summary leaves warming alone. After an applied compaction, a main response that reads or writes cache lets warming resume while the turn waits on tools or a user answer, and under smart it opens a window again where the old one ended while the response was out. Summary writes stay out of the cold-write tally; failed requests and stale responses after a clear, stop or newer compaction cannot restart pings.
- **Managed plugins above the mod:** `/clear`, resume, a restored window and compaction with the classic and compaction events continued beneath the user tier, the same events delivered twice or out of order without a second window, warning or reset, a window and a model change carried through an in-process resume, a transcript that turns old enough to be cold after its resume, a rewind told apart from a compaction, a summary write that is no cold write beside a cold write that is (a guarded send compacted before its first request, two compactions in one turn), an end of the old conversation that overlaps or outlasts the classic resume, and a `/keepwarm` run before the host reports the next conversation's id.
- **Pricing and display:** a row for every listed model in its dated, provider and display-name spellings, no borrowed row for a version the table does not list, a cold write with no price row counted apart from the dollar total, the Haiku 5.5 long-prompt tier priced per request, a long warm turn whose requests together write half the context kept apart from a cold write, guarded cache hits and large pastes left unscored, partial rewrites separated from new content, later reads that cannot hide a per-request miss, old receipts dropped across a held request or context read during clear, Opus 4 and 4.1 apart from Opus 4.5, output and uncached input costs, context counts, duration formatting and the read-only break-even figure.
- **Indicator:** terminal text icons without image elements, desktop SVGs, a session that starts with no surface gaining its row when the desktop app attaches or first asks to draw it and giving it up when the app leaves (with a slow attach, detach or roster read in either order, and with a draw that waited on what is beneath it while the app left, after a reload with named clients attached, with a theme change or a draw arriving while the row's settings are read, with the app leaving, returning and leaving again in that time, and with a settings read that fails, also after the app left and came back), a roster that cannot be read (a build without the call, a rejected read at the start or later, a read that fails after a newer attach or draw, a start held beneath whose read fails after a client joined or left), the other events of the session namespace handed on with their argument, answer and failure and with no roster read, an attach or detach handed beneath once and not again when it fails there, theme selection, warm/cold transitions, resume, compaction, clear, expiry, surveys, other mods' content and `NO_COLOR` fallback.
- **Display option:** `band` draws the row; `status` moves the text, including its cache-tax and state label, to the status entry and draws no row on a terminal or Desktop surface. Any other value, such as an old `off`, falls back to the row.
- **Preferences:** one read of the theme and `NO_COLOR` each time the session gains its row and none while it has no row, immediate theme updates, denied changes and the effective theme returned by the settings writer.
- **Fork failures:** a busy API is retried while the cache is warm, a retry that wakes too late is dropped, nothing to fork waits for the next turn, one ping is out at a time, a reply that lands after a request, `/clear` or compaction is discarded, and other failures and the null result returned by older releases stop without retrying.

The render tests check the element tree, not native terminal or desktop pixels. They do not validate server-side cache retention. See [the live check](#prove-it-on-your-own-session).

### Typecheck

Load this checkout with `claude --plugin-dir .` to generate declarations beside the plugin. Then, from the repository root:

```sh
npx -p typescript tsc -p .
```

Generated declarations live in `.claude-plugin/types/`. Keep them untracked.

## Reading the state from another mod

cache-tax adds a read-only `$.cacheTax.status()` to the mods API, so a status band can show keepwarm without parsing `/cache-tax`. It is experimental until 3.0: fields may change in a minor release. `cold` is the same estimate `/cache-tax` shows, not a check of the server's cache, and `cacheTtlMs` is the cache lifetime it rests on (300000 or 3600000), or null while nothing has named one and the one-hour clock stands in. It resolves to `{ keepwarm: 'on' | 'off' | 'stopped', leftMs, always, alwaysMs, autoWarm, autoWarmMode, guard, guardFloorUsd, cold, cacheTtlMs, stopped, coldWrites, pingSkipped, idlePingUsd }` (`autoWarm` is true under both `on` and `smart`, and `autoWarmMode` names which: `on`, `off` or `smart`); the types are in `types/index.d.ts`. Where cache-tax is not installed there is no `$.cacheTax`, so a caller wraps the call in `try`/`catch`.

## More Claude Code mods

cache-tax is one of the [prompt cache mods for Claude Code](https://mods.aidojo.si/topics/prompt-cache/) listed in [Awesome Claude Code Mods](https://github.com/karanb192/awesome-claude-code-mods). Browse the full catalogue at [mods.aidojo.si](https://mods.aidojo.si/) to find a mod by task and see what it can access before you install it.
