<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/cache-tax-dark.svg">
  <img src="site/assets/cache-tax-light.svg" alt="Cache Tax" width="64" height="64">
</picture>

# Cache Tax for Claude Code

**Keep Claude Code's prompt cache warm during breaks.**

Cache Tax is a Claude Code mod that refreshes your prompt cache while you step away and shows the estimated rewrite cost before a cold send. Run `/keepwarm 90m` before a break. Pings cost tokens; choose a window you expect to return within.

**[Install](#install)** · [About this fork](#about-this-fork) · [Website](https://cachetax.aidojo.si/) · [How it works](#how-it-works) · [Costs and limits](#cost-and-the-plan-limit-question) · [Commands](#commands)

![Real recording of cache-tax stopping a cold send with a $6.61 estimate](site/assets/refusal.gif)

A two-line recap in a 330k-token session triggered a **$6.61 estimate**. After resending, the reported cache write was **$6.28**. Recorded on 2.1.1; current wording says “up to” the estimated token count. These are API-equivalent costs, not extra subscription charges.

## About this fork

This is [22nsuk/cache-tax](https://github.com/22nsuk/cache-tax), a fork of [karanb192/cache-tax](https://github.com/karanb192/cache-tax). It takes what it needs from upstream instead of tracking it wholesale. Upstream 2.5.1 is merged; the fork's own version is the one in [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json), raised by each change to what the mod does. This README describes the fork, so it differs from upstream's wherever the mod does.

What the fork adds:

- **Smart Auto keepwarm.** `smart` is a third value of the [Auto keepwarm option](#options). After every turn that reaches the cache with 50k tokens or more of context, keepwarm arms itself before any cold write is paid, for as many pings as cost less than the rewrite they avoid. Each turn sizes that window again, shorter as well as longer, and a context under 50k tokens closes it. The first window in a conversation is announced once with a transcript line, with no dialog to answer, and `/keepwarm off` pauses smart in that session, also across a restart that resumes it, at launch or with `/resume`. `/keepwarm status`, the arming replies and the `/cache-tax` card say what smart does next and whose window is open, and `$.cacheTax.status()` names the mode in `autoWarmMode`.
- **Restart recovery.** Smart keepwarm's ownership of a window is stored beside it, so a window restored after a restart is sized again by the first turn back. A resume that finds its window restored and the cache cold says that the restart cut warming off, in place of the plain cold line, and the row says so until the next turn. A stored warm ping is trusted across a Claude Code update once that pair of builds has been seen to keep the request prefix, which the first request back shows after a ping of the older build or, with no ping on record, inside the hour of the conversation's last request; until then the guard asks as before. [How it works](#how-it-works) has the details. None of it wins back what a restart costs: a process that is not running cannot ping, and a restarted one cannot fork before its first turn.

What the fork leaves out:

- **Upstream's guard limits.** Upstream 2.5.1 has `/cache-tax guard limits`, which on a subscription judges a cold send by the plan windows Claude Code reports and by a dollar ceiling, with a `no-fable` form for Fable and Mythos models. The fork has none of it: the command, its line on the card, the `guardLimits` field of `$.cacheTax.status()`, its README and site text and its tests are removed, and a limits record that upstream's release stored reads as the default guard. The cold-send fixes that came in the same upstream change are kept, and tested without limits: the stored guard mode is read again before a cold send and before the card, so one setting applies in every pane; a prompt whose conversation changed during the guard's reads is not sent; a refusal's single resend is used up before the allow rules and claimed in memory; and a failed refusal read or model lookup is guarded.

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

Needs [Claude Code 2.1.287 or later](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off), a one-hour cache and Claude Code left running. Mods are on by default. Pings cost tokens, including uncapped output.

These two commands install upstream's release. For this fork, see [Installing the fork](#installing-the-fork).

```sh
claude plugin marketplace add karanb192/claude-code-mods
claude plugin install cache-tax@claude-code-mods
```

Restart Claude Code or run `/reload-plugins` in an open session. No early-access flag is needed. If you set `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` previously, remove it; current Claude Code ignores it.

In a warm session, run `/keepwarm` to arm six hours. Use `/keepwarm 90m` for a shorter window, or `/keepwarm off` to stop.

**Check the main cache lifetime.** Included subscription usage defaults to one hour. API-key, usage-credit and cloud-provider sessions default to five minutes, so set [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) to `"1h"` for those billing paths. A 50-minute timer cannot protect a five-minute main cache. See [Limits](#limits) for the fork evidence.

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

    Auto keepwarm:    on | off | smart
    Display:          band | status
    Ping floor:       2 (a number, 0 or more)
    Headless prompts: guard | send

`on` (the default) keeps today's behavior: after you pay a cold cache write, keepwarm arms itself for three hours. `off` leaves keepwarm alone until you arm it with `/keepwarm`; the guard's wording then says keepwarm stays off, or names the time left on a window you armed. `/keepwarm always` still arms it either way.

`smart` arms keepwarm before a cold write is paid, not after. Every turn that reaches the cache with a context of 50,000 tokens or more opens a window from its own end, sized to the pings this break's budget pays for: the rewrite divided by Ping floor, or with Ping floor 0, break-even (the rewrite less the warm read a return pays anyway, a limit smart enforces even with the floor off). Before any receipt a ping is priced at the cache read alone, so the window is an upper bound; from the first receipt the idle spending limit below trims it, and the cache is left to go cold where one more ping would cost more than the budget. Choosing the cheaper path is a bet on when you come back, which nobody knows ahead of time: stopping when warming has spent what a rewrite costs never pays more than twice what the better choice in hindsight would have, and a session you never return to wastes at most that budget. Each turn sizes smart's own window again from that turn's context, price and receipts, shorter as well as longer: a compaction, a dearer receipt or a model switch shortens it, and a context that falls under 50,000 tokens closes it with one line saying why. A window you armed by hand is never shortened or closed this way; it stays until smart's is longer, and from then on smart sizes it. `always` governs while it is on; `/keepwarm off` pauses smart in that session until your next arming `/keepwarm`. On Fable 5.1 at the default floor, a 200k-token context gets 39 pings, 32h55m. Whose window is open is stored beside it, as the deadline smart owns: a window restored after a restart is still smart's own while that record names its deadline, so the first turn back sizes it again, shorter as well as longer. A restored window counts as one armed by hand when the record is missing or names another deadline, or when Auto keepwarm is no longer `smart` at that start; the record is then deleted, so the window stays armed by hand if the option is switched back.

The first window smart opens in a conversation, at the turn where a rewrite first costs more than keeping the cache warm, is announced once with a line in the transcript:

    smart keepwarm is on: this conversation's 200,502 tokens now cost more to re-write after a break ($4.01) than to keep warm (about $0.05 a ping), so up to 39 pings (32h55m) a break keep it warm, within $2.01. /keepwarm off stops it in this session.

It is a line, not a question. A dialog holds the session until someone answers it, so an unanswered question after the first turn kept the next prompt from going anywhere. The only thing an answer could do, stop warming, is what `/keepwarm off` already does: it stops the window and pauses smart in that session until your next arming `/keepwarm`, also when Claude Code restarts and resumes the conversation, at launch or with `/resume`. `/clear` and a resume start a conversation that is told again at its own crossing.

Ping floor divides the estimated cold rewrite cost into an idle-break budget: 2 permits estimated ping spend below half a rewrite; 0 disables the limit. Before a ping, spend already observed in this break plus the next ping's estimate must be below that budget. The estimate uses the cheapest of the five most recent warm receipts, repriced for the current model and context, including its prompt tier. A new main turn resets spend; extending or stopping and re-arming a window does not. A skipped ping leaves the cache to go cold. The log and status say why, and `$.cacheTax.status()` exposes `pingSkipped` and `idlePingUsd`.

The first ping has no receipt, so it goes out. A later answer can cost more than estimated, so this is an estimate-based limit, not a guaranteed maximum bill. With no model price, context or priced receipts, no comparison can be made. Receipts and spend are in memory: a restart or new conversation clears them. Pings may end before the requested warming window.

Display picks where the state shows while keepwarm is armed. `band` (the default) is the row above the prompt, with a text icon in terminals and the cube on Desktop. `status` puts the same text in the status entry under the prompt and draws no row: use it when another mod owns the space above the prompt. There is no setting that hides it: pings cost tokens, so the screen always says when they run.

## How it works

**Before a break:** `/keepwarm` arms a bounded window. After 50 idle minutes, a timer inside Claude Code sends one tool-less fork over the session's transcript. It reads usage after every ping and stops if reads are zero or writes reach 10% of reads. The idle spending limit can skip later pings before the window ends. There is no background transcript-polling loop.

**When you return cold:** for a context of at least 50,000 tokens, the guard asks before your ordinary message goes out when its one-hour clock says cold. The question shows the estimated rewrite cost and warming guidance. **Send anyway** sends that message; **Don't send** drops it. If the dialog is dismissed or the host cannot answer it, the guard refuses once and the resend goes through. SDK hosts that can answer the dialog retain that choice. `/cache-tax guard refuse 5` asks at $5 or more, including a model with no price row; cheaper sends log their price and proceed.

**One guard setting for every session.** The guard mode is stored once. Each session reads it when it starts, again before it decides on a cold send, and when it draws the `/cache-tax` card, so a mode you set in one pane applies in the others without a restart. Of two reads in flight the one that started later wins, and a guard command in the pane itself wins over any read that started before it or while it was being stored. The model is read last whatever the mode, so a mode that changes while a cold send is being checked still decides on the price of the model in use.

`Headless prompts: send` opts non-interactive `sdk`-origin prompts into sending immediately at the default guard setting. Claude Code uses those same fields for both `claude -p` and Agent SDK turns, so the option covers both; it cannot distinguish the CLI from an SDK host. The default, `guard`, keeps asking, or refuses once where nobody can answer. Explicit `/cache-tax guard refuse`, with or without a dollar floor, still applies with `send`; `/cache-tax guard default` clears that explicit preference. Remote human messages (`composer`, `bridge`, `unclassified` and channel origins) keep the guard, even in a non-interactive host. Background notifications and scheduled prompts are sent with the price logged because no person can resend them.

A headless refusal returns its reason and logs it to the transcript/debug log. Use Claude Code's `--debug-file` when diagnosing a script. The mod API cannot set the process exit code or write a refusal to stderr; a refusal need not produce a nonzero exit or a reason on stdout. An opted-in run that hits a dollar floor must still be retried deliberately.

By default, a detected cold write automatically arms at least three hours of keepwarm, the always window (six hours unless you set another) with `always` on, and prints what it cost; the Auto keepwarm [option](#options) turns the automatic part off, or with `smart` arms it after every turn so the cold write is not paid in the first place. `/cache-tax` shows the current cache estimate, warming window and this session's cold-write tally.

The tally follows cache receipts. For each request, it estimates the old context written again as the smaller of the reported write and the prior context minus the reported read. A missing tail smaller than 10% of the read is treated as a cache hit. New content on a hit does not count or arm keepwarm; a substantial partial rewrite still can. Each rewrite uses that request's model and price tier.

The card also totals the main conversation’s cache tokens read and written across completed turns. Repeated reads in a multi-request turn count each time. Warming pings have a separate line with their receipt count and estimated list-price cost, including usage returned by a failed fork. A failed attempt reporting zero tokens and a ping without a receipt add nothing. If only some receipts have a price, the card shows their estimated cost and how many receipts are unpriced. Both lines start fresh on process restart, `/clear` or a switch to another conversation. They survive compaction and `/keepwarm off`. Subagent turns are excluded.

If the host reports only summed turn usage, the estimate can miss a rewrite hidden by later cache reads, and a turn that compacted is left unscored without per-request receipts.

When a guard-allowed send has no detected rewrite, a completion note explains that no automatic cold-write window was opened, or names the existing warming state. This does not confirm the server's cache state from summed usage. A cold-write completion interrupted by `/clear` cannot open its automatic window in the replacement conversation.

Preparing or skipping a compaction leaves warming alone. An applied compaction pauses it until a main request reads or writes the new prefix. An armed window can then resume pinging while the turn waits on a tool or user answer. Summary writes stay out of the tally; a rewrite paid before compaction retains its original context and price.

Windows belong to individual sessions. An already-cold session waits for your next turn before pinging, and so does a window restored after Claude Code restarts, until the new process has a turn to fork. If a ping finds nothing to fork, a one-line note says so once, and the pings start after your next message. A ping refused by a busy API (429, 529, 5xx) is retried after 1, 2 and 4 minutes while it can still land before the cache goes cold. With `always` on, each of your turns that reaches the cache leaves at least the always window (six hours by default) at the default period, subject to the idle spending limit and a successful warm readback. `/keepwarm always 24h` makes that floor 24 hours instead, for every session (1h to 168h; bare `/keepwarm always` goes back to six). The same turn brings back a window that stopped, stretches a shorter one to the always window and resets a testing period; a longer window you set stays. `/keepwarm off` in any session stops every session rolling from its next turn. A window ends at its deadline; `/keepwarm off` also cancels it and clears the always setting.

After a process restart, Cache Tax can use the last confirmed warm ping to estimate the remaining time on an active window. The saved ping must match the conversation’s last real response and exact model, and must have gone out under this Claude Code build or under one this build has been seen to share a request prefix with. The first returning message still uses the real response time for resend acknowledgements. Hosts that omit the resume fields or build timestamp keep their existing fallback.

An update often leaves the request prefix as it was, but nothing says so in advance, so a pair of builds is trusted only on evidence. When the saved ping matches in all but the build and is still inside the hour at your first request back, that request's own cache receipt decides, scored as a cold write is: if it read most of the context from the cache and re-wrote none of it, the pair (the ping's build, then this one) is stored, and later resumes across the same two builds use the ping as they would within one build. With no such ping, as when an update closes Claude Code before the first one, the conversation's last request answers instead: each turn stores which build sent its last main request, when, and what that request left cached, and a first request back under another build, inside the hour of that request, is read the same way against what the request cached, not against the resumed context, whose last answer it never cached. That return needs no restored clock, since inside the hour the guard does not ask; the pair it settles serves a later resume that has only a ping to go by. A first response that re-writes the context removes a stored pair, whichever of the two the trial went by. Until a pair is stored the guard keeps the real response's clock and still asks, and the resume line adds that a ping went out under another build, so the cache may still be warm if the update left the prefix unchanged and the estimate may be too high. Only that first request is read: a later one, a host that reports only summed turn usage, a compaction, a model switched before the send or named otherwise by the resume, or a model that cannot be read at that request proves nothing either way. The pairs are one stored list for every session, the eight seen last; two sessions that settle a pair at the same moment can overwrite each other, which costs at most one more question, or one cold send that goes unasked in each session relying on the pair before its removal lands.

A window that outlived a closed Claude Code is still stored when you come back, but nothing kept the cache warm meanwhile: a process that is not running sends no ping, and a restarted one has nothing to fork before its first turn. When such a window is restored and the last real response is over an hour old, with no warm ping to go by, the resume line says so in place of the plain one: `resuming cold: keepwarm's last ping went out 3h37m ago and none could be sent while Claude Code was closed, so the cache went cold`, or that no ping is on record since the last response, then the price as before. The row reads `warming was cut off by a restart` where it would read `cold now`, until your next turn, `/keepwarm off`, `/clear` or another resume. This explains the loss and removes none of it: the first message back still pays the rewrite, the guard still asks, and pings start again after that turn. The line is worded for a restart because that is all the new process can see; a break that had already reached its idle spending limit before Claude Code closed reads the same. It needs the resume fields and the build timestamp, so hosts that omit them keep their existing fallback, as does a session whose classic events a managed plugin handles.

### A recorded warming ping

![Real keepwarm status showing a 75k-token cache read at $0.02](site/assets/keepwarm-receipt.png)

Sonnet 5, 16 September 2026: the status reported **75k tokens read at $0.02**. Nothing appeared in the conversation during the live run. This capture used the one-minute testing interval on 2.0.0; its card's $0.45 rewrite estimate used an older Sonnet price row, versus $0.30 for the same context with the current row. The two-cent ping is a receipt for that session, not a fixed price.

## Why a short message can cost so much

When the cached prefix expires, even “give me a recap” can trigger a rewrite of the old context before the answer. Cache Tax's Fable 5.1 price row compares a $20 one-hour write with a $0.25 cache read per million tokens: 80x per token, not 80x total savings. See the [pricing assumptions](#cost-and-the-plan-limit-question) and [Anthropic's price table](https://platform.claude.com/docs/en/about-claude/pricing).

[Watch the 23-second overview](docs/assets/cache-cost-explainer.mp4). Its designed scenes label Fable 5.1 list prices; every terminal and status-line pixel comes from the real refusal recording and keep-warm receipt above. The refusal was recorded on 2.1.1 and the keep-warm crop on 2.0.0.

New to caching? [Anthropic explains how Claude Code uses it](https://code.claude.com/docs/en/prompt-caching).

## Commands

    /keepwarm               keep warm for six hours
    /keepwarm 90m           keep warm for a window of your own, 1m to 168h (also 2h30m, 6h)
    /keepwarm always        keep every session warm until six hours after its last turn, remembered across sessions
    /keepwarm always 24h    the same, until 24 hours after the last turn (1h to 168h)
    /keepwarm 6h every 2m   pinging every two minutes; a testing knob, 1m to 59m, forgotten after this window (with always on, at your next turn)
    /keepwarm status        the warming window, next ping and last receipt; with Auto keepwarm smart, also what the
                            next turn arms, whose window is open and this break's ping spend against its budget
    /keepwarm off           stop, forget the window, and turn always off
    /cache-tax              the card
    /cache-tax guard warn   show the price and send (the hook's default)
    /cache-tax guard default
                            restore the default guard and let Headless prompts control non-interactive SDK sends
    /cache-tax guard refuse ask before a cold send, overriding Headless prompts: send
    /cache-tax guard refuse 5
                            ask only at $5 or more; below that, show the price and send
    /cache-tax guard test   ask once on the next prompt you send as if the cache were cold, priced at this session's context; the test scores nothing, a send into a really cold cache is scored as usual

`/keepwarm` rejects extra words, invalid durations and windows outside the limits without changing the current warming window. It also discards invalid or overlong stored deadlines on startup. A window that ends before its first ping is due says so in its reply.

The question, verbatim, with **Send anyway ($4.01)** and **Don't send** beneath it:

    cache-tax: the prompt cache went cold 2h00m ago. Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Don't send saves $4.01; after Send anyway, keepwarm is armed for up to 3h00m. The cache read alone is about $0.05 per ping. Pings may stop sooner at the idle spending limit, leaving the cache to go cold. Send it anyway?

When the question is dismissed or a guarded headless run cannot show it, the refusal appears instead, and the resend goes through:

    cache-tax: the prompt cache went cold 2h00m ago. Sending this re-writes up to 200,502 tokens at $20/MTok = $4.01 (a warm turn would have cost $0.05). Send it again to pay it, and keepwarm will be armed for up to 3h00m, but may stop sooner at the idle spending limit. Or /clear and start from a note.

The figure is an upper bound. The context count the engine reports for a resumed session is the last response's input, cache read, cache write and output together, and the resume payload carries no separate output count to take off; on one 15-day-old session the guard said 330,316 tokens and $6.61 and the write that followed was 314k tokens, $6.28.

While keepwarm is armed, the terminal and Desktop Code tab show a row above the prompt, unless Display is `status`. Terminals use a bold `[>]` text icon with the state color. Desktop shows the Cache Tax cube, with a green lid for warm, orange for cold, and grey before the first turn or after compaction. The bold state label matches; the timer and receipt text use normal weight. A nonempty `NO_COLOR` selects a bold text icon on both surfaces and removes the state color. Both display choices say `warm`, `cold` or `unknown`, so color is never the only signal. These states use the same one-hour clock as `/cache-tax`; they are estimates, not a live server cache check.

Once the mod knows the context size, the armed display adds the token count and the estimated list price to rewrite that context at the one-hour rate. An unpriced model shows only the token count. After compaction, these figures resume when a request establishes the new context.

The row and plain status fallback refresh once a minute while keepwarm is armed, including while idle. Refreshing only updates the display; it sends no model request.

The row includes the warming window, next ping and last readback. A stopped loop shows a neutral symbol and its reason. `/keepwarm off` or an expired window removes the row. Surveys temporarily take priority, and other mods' content stays in the band. Display `status` shows the same labelled text in the status entry; surfaces without a band keep the plain status text when Display remains `band`.

The Desktop cube and the terminal's cold-state color follow Claude's light or dark theme. The embedded SVGs come from the website's official assets; maintainers can regenerate them with `python3 tools/generate-status-icons.py`. No image files are read or fetched at runtime.

The mod reads the theme and `NO_COLOR` once when the session starts. Accepted theme changes update the icon immediately; ordinary redraws do not reread either setting. Set `NO_COLOR` before starting the session.

## Both forms installed

The hook and the mod share a name and a job, so having both means two guards on every cold send. The mod checks at session start whether the hook's `/cache-tax:status` command exists and says so once. Keep one guard. The hook remains an option for people who prefer settings hooks. Before uninstalling it, check your status line: the 🧊 row wired to `cache-tax.js` comes from the hook's files. This mod draws above the prompt while keepwarm is armed; it does not replace your shell status line.

## What it can reach

Validated on Claude Code 2.1.312:

    ❯ ./register.ts hooks: config.set{key=theme}, ui.render{component=AbovePrompt}, session.start, session.end, classic.SessionStart, command.run{command=keepwarm}, command.run{command=cache-tax}, prompt.submit, turn.step, turn.complete, session.compact
    ❯ ./register.ts calls: $.clock.after (via arm, ping), $.clock.every (via updateStatus), $.clock.now, $.command.list, $.command.register, $.config.list, $.env.get, $.model.fork (via ping), $.session.id (via reseat, seat), $.session.model, $.session.usage, $.session.version (via seat), $.store.delete, $.store.get, $.store.set, $.ui.ask (via ask), $.ui.invalidate, $.ui.log, $.ui.resolve, $.ui.status
    ❯ ./register.ts env reads: NO_COLOR

Reach L2, drives Claude. Sees every prompt you type, every model request's timing and every answer's token counts.

The same scan is on [cache-tax's page in Awesome Claude Code Mods](https://mods.aidojo.si/mods/karanb192--cache-tax--cache-tax/), which records what thousands of other mods can reach.

    Threat model for cache-tax (reach L2, drives Claude)
    1. Reads:    of each prompt, whether it starts with a slash and nothing else (the text is passed on untouched, never kept, never logged); the time; the token counts and model id the engine already holds on turn.complete and on the fork's reply; the resume fields Claude Code computes for settings hooks; the command list and Claude Code’s version and build timestamp; the session id, the session's model and the engine's own context figure and start time, once per conversation the process runs, and the model again before pricing a cold send and before each ping; the stored guard mode, at start and again before a guarded cold send that a person sent and before the `/cache-tax` card; the reason and session id of a conversation ending under /clear or an in-process resume; each main request's message count; from its own $.store, the keepwarm deadline, ping period, the deadline smart keepwarm owns, whether `/keepwarm off` paused smart keepwarm (also for the conversation an in-process resume opens), last warm ping clock and record of the conversation's last main request keyed by session id, plus the global always switch (and its window) and guard mode with its dollar floor, and, when a stored ping or that record went out under another build, the pairs of builds seen to keep the request prefix; at start, the key list and every other session's last-request record, to find those an hour old; at load, its Auto keepwarm, Display, Ping floor and Headless prompts options; whether the session starts interactive
    2. Runs:     one $.model.fork per idle stretch inside a keepwarm window (armed by /keepwarm, by always, after a paid cold write, or with Auto keepwarm smart after each turn of 50k tokens or more), one per ping period (50 minutes unless the testing knob set it, floor 1 minute), never outside the window, never onto a cache the mod already knows is cold, never after a readback that read nothing or wrote at least a tenth of what it read, when prices and receipts are known, only while observed idle spend plus the next estimated ping stays below the rewrite cost divided by Ping floor (0 disables the limit); one question in Claude Code's own dialog before a cold send goes out, or on the next prompt after /cache-tax guard test
    3. Sends:    nothing leaves the machine except the fork, an API request over the session's own transcript with a fixed one-line prompt
    4. Persists: in $.store, the keepwarm deadline and the ping period under this session's id (with always on, rewritten after each turn), with Auto keepwarm smart the deadline of the window smart keepwarm owns under the same id (rewritten at each turn that sizes it, deleted when a window is armed any other way and wherever the deadline is) and, while `/keepwarm off` has smart keepwarm paused, true under the same id (deleted by the next arming `/keepwarm`, whatever Auto keepwarm is by then, and from the id of a conversation that ends under /clear or an in-process resume; under smart, `/clear` moves it to the next conversation's id, as the pause itself moves, and an in-process resume stores it there when either the process or the conversation it opens was paused), the last confirmed warm ping’s request time, preceding real response time, exact model and build under the same session id, the build that sent the conversation's last main request with that request's time, the time of the response it got and the tokens it left cached under the same id (rewritten at the end of each turn, deleted by /clear, an in-process resume or a compaction, and at the start of any session once the request is an hour old), and the always switch (true, or its window in milliseconds) and the guard mode (a dollar floor is stored in its place) for every session, with up to eight pairs of Claude Code build ids (version and build timestamp) seen to keep the request prefix across an update, written when the first response after an update settles one and deleted with the last pair; after a refusal, the time of the last response under this session's id, so a resend from a new process (claude -p starts one per turn) goes through, deleted by that resend or /clear; a window that has ended is deleted at stop and at this session's next start, together with the bare keys of a 2.1.0 store; another session's window keys are never deleted here, because a read followed by a delete cannot be made atomic against that session renewing its window, so a session that armed keepwarm and never came back can leave its window, ownership and warm-ping keys behind, and one paused by `/keepwarm off` its pause; its last-request record is, once an hour old, since one is written per conversation and losing one to that race costs only the evidence of one update; the session's main cache-token totals, ping receipt count and estimated spend, cold-write tally, up to five warm ping receipts and idle ping spend live in memory and die with the process
    5. Hostile input: the only text it parses is the argument of its two commands, matched against a duration regex, a dollar amount and a few literals; the dialog's answer is only compared with its own two labels; of the prompt text only the first non-blank character is inspected, for a slash; tool results and files never reach a branch; the fork's prompt is a constant, so nothing crafted can be sent through it; the guard only ever drops the user's own message: after Don't send the resend is asked about again, and after a dismissed or unanswerable question the resend is unconditional; if a hook throws, the engine skips it and the message enters unguarded, with one dim line

## Cost and the plan-limit question

Prices are the list table, where Fable 5.1 reads at $0.25, writes the 1h tier at $20 and answers at $50 per million tokens; Fable 5.2 ($0.20, $16, $40) and Sonnet 5 ($0.20, $4, $10) have their own rows. Only listed versions are priced: a model newer than the table shows `n/a` for dollars and one line saying it has no price row yet, and it never takes an older model's rate. On an API key the arithmetic is plain. A ping bills the cache read, its own few uncached tokens at the base rate, and whatever the model says back at the output rate; the displayed ping cost counts all of it, since a fork takes no output cap and a model at high effort may think before it says "warm". A comeback after the lapse is a write. The card prints the read-only upper bound for your model, 80 pings on Fable 5.1, with the idle that covers at the current ping period; a real ping costs a little more than a read, so the true break-even sits below that number. On a subscription the dollars are a yardstick, not the bill, and how a cache read weighs against the 5-hour and weekly limits is not documented anywhere I could find. Watch the rate-limit row of your status line during the first window.

## Limits

- Mods require Claude Code 2.1.287+. They are on by default, but local settings, safe mode or organization policy can prevent them from loading. See [mod controls](https://code.claude.com/docs/en/plugins/mods/overview#turn-mods-on-or-off).
- The 50-minute schedule needs a one-hour main cache. Included subscription usage has it by default. Other billing paths need [`promptCacheTtl`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) set to `"1h"`.
- One transcript-verified return at the default interval, Fable 5.1 on a subscription, 19 September 2026: `/keepwarm` armed at minute 42 of a break, the ping fired at minute 50 and read 157k, and the message sent at minute 62 read 156,886 tokens from cache and wrote 2,255. Claude Code's own cache countdown reset to 58 minutes after the ping, so the fork carried the one-hour TTL. One run, one configuration: it shows the ping kept that cache alive past the hour, not net savings for every setup. Claude Code documents forks in its non-main request bucket, normally five minutes. In this run, the fork still read the one-hour session prefix and reset the native countdown. That is observed behavior in one configuration, not proof that every provider handles the buckets identically.
- A ping that reads warm proves the cache was warm then. Prefix changes can invalidate the cache regardless of time. The exact effect depends on the model and when Claude Code applies the change; see [Claude Code's cache behavior](https://code.claude.com/docs/en/prompt-caching).
- Resume fields let the guard check the first ordinary send after resuming. If those fields are absent, the first turn seeds its clock and context.
- On Team and Enterprise accounts a managed plugin seated above this mod handles the classic events and compaction and continues beneath it, so they never reach the mod. It then learns a `/clear` from the session's end, so keepwarm stops and the new conversation gets its own window; a resumed transcript's context from the engine's figures, with no time of its last response, so from an hour after that transcript's first launch the first message logs what a cold send would cost instead of refusing; and a compaction from a request over fewer than half the previous one's messages (a rewind takes a few off, a summary replaces tens), so a ping or a send between the compaction and that request still sees the old context. The summary written after a compaction is never scored as a cold write; a cold write the same turn paid before it still is, when the host reports usage per request. A window carried through an in-process resume moves to the new session's keys.
- The guard's token count is an upper bound: it is the context the engine reports for the last response, which on a resume includes that response's output, and the mod has no separate output count to subtract.
- The cold-write tally is per session and in memory; /clear empties it.
- Context size is the engine's live window figure. A turn's own usage is its responses summed, which on a ten-step turn is ten reads of the context, so it is only the fallback where the host reports no live figure.

## Local development

From a local checkout, load it for one session:

    claude --plugin-dir .

To keep it installed, use the [marketplace commands](#install).

Sending a change? [CONTRIBUTING.md](CONTRIBUTING.md) says what evidence a PR needs.

## Prove it on your own session

The mock-clock tests prove the timer, the guard and the scoring, not that a fork hits the main cache. One ping proves that, and it costs a cache read plus the answer. In any warm session:

    > Reply with one word: ready
    > /keepwarm 1h every 1m

Watch the row above the prompt after a minute, or the status entry when Display is `status` or the surface has no band. `last ping read 20k $0.01` reports the fork's readback. `keepwarm stopped: the ping read ... and wrote ...` means the readback did not meet the warm threshold; the loop has stopped. `API busy, ping retry 1 of 3` means a 429, 529 or 5xx is being retried; the loop stops if the API is still busy after three retries or a minute before the cache goes cold. `nothing to fork yet` means the process has no conversation to fork, as after a restart; the window waits for your next message. `warming was cut off by a restart` means the window was restored after Claude Code had been closed for over an hour, so the cache is cold; the first ping comes after your next turn. Any other API error, an interruption or an empty reply stops the loop with a reason. Older engines that return null show a combined cold-snapshot or API-failure message. Finish with `/keepwarm off`. This short check establishes a cache read, not retention across the default 50-minute interval.

## Tests and typecheck

Run from the repository root:

```sh
claude plugin validate .claude-plugin/plugin.json
claude plugin test .
```

The [540 tests](tests/register.test.ts) use a mock clock and engine. They cover:

- **Auto keepwarm option:** off scores a paid cold write without arming keepwarm and says so in the refusal and the question; a window armed by hand is promised until its deadline and keeps pinging; always still renews for six hours.
- **Smart keepwarm:** arms after the first warm turn with no cold write paid, renews from each turn's end, opens nothing under 50k tokens or for an unpriced model, stops at the idle budget and names its window in the question and the paid-write line, holds break-even with Ping floor 0, shortens its own window at the turn after a dearer receipt, closes it when the context falls under 50k tokens, also after an in-process resume, pauses on `/keepwarm off` until an arming command, keeps a longer window armed by hand and does not close one under 50k tokens, steps aside for always, says what it does in `/keepwarm status` and arming replies (and nothing without smart), and reports its mode through `$.cacheTax.status()`. Whose window is open is stored with it: a restored window is still smart's own and is sized again at the first turn back, one whose record names another deadline or whose option is no longer smart counts as armed by hand, the record moves to the new id through an in-process resume and goes with an ended window, also when its read at start fails, and a `/keepwarm off` during the read at start is not undone. Its announcement comes once, as a transcript line at the crossing turn and not before; it opens no dialog, so the next prompt goes straight through and warming goes on; `/keepwarm off` after it stops and pauses, and re-arming does not repeat it; `/clear` tells the next conversation again. The pause is stored with the conversation: a restart that resumes it keeps the pause at launch, also when the CLI's classic resume comes before the start, and through an in-process resume from a new process, which pauses the conversation it opens when either the process or that conversation was paused and carries into it a window armed by hand but not smart's; `/clear` hands the process's pause on; an arming command takes it off under any Auto keepwarm, also while the start or the in-process resume still reads it, and so does a turn that opens smart's window during that read; a `/keepwarm off` under another option stores no pause and leaves a stored one in place; and an unreadable value or anything but true pauses nothing, at start as at an in-process resume, which still moves the window to the new id.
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
- **Compaction readiness:** preparing or skipping a summary leaves warming alone. After an applied compaction, a main response that reads or writes cache lets warming resume while the turn waits on tools or a user answer. Summary writes stay out of the cold-write tally; failed requests and stale responses after a clear, stop or newer compaction cannot restart pings.
- **Managed plugins above the mod:** `/clear`, resume, a restored window and compaction with the classic and compaction events continued beneath the user tier, the same events delivered twice or out of order without a second window, warning or reset, a window and a model change carried through an in-process resume, a transcript that turns old enough to be cold after its resume, a rewind told apart from a compaction, a summary write that is no cold write beside a cold write that is (a guarded send compacted before its first request, two compactions in one turn), an end of the old conversation that overlaps or outlasts the classic resume, and a `/keepwarm` run before the host reports the next conversation's id.
- **Pricing and display:** a row for every listed model in its dated, provider and display-name spellings, no borrowed row for a version the table does not list, a cold write with no price row counted apart from the dollar total, the Haiku 5.5 long-prompt tier priced per request, a long warm turn whose requests together write half the context kept apart from a cold write, guarded cache hits and large pastes left unscored, partial rewrites separated from new content, later reads that cannot hide a per-request miss, old receipts dropped across a held request or context read during clear, Opus 4 and 4.1 apart from Opus 4.5, output and uncached input costs, context counts, duration formatting and the read-only break-even figure.
- **Indicator:** terminal text icons without image elements, desktop SVGs, theme selection, warm/cold transitions, resume, compaction, clear, expiry, surveys, other mods' content and `NO_COLOR` fallback.
- **Display option:** `band` draws the row; `status` moves the text, including its cache-tax and state label, to the status entry on terminal and Desktop surfaces with no row. Any other value, such as an old `off`, falls back to the row.
- **Preferences:** one read per session, immediate theme updates, denied changes and the effective theme returned by the settings writer.
- **Fork failures:** a busy API is retried while the cache is warm, a retry that wakes too late is dropped, nothing to fork waits for the next turn, one ping is out at a time, a reply that lands after a request, `/clear` or compaction is discarded, and other failures and the null result returned by older releases stop without retrying.

The render tests check the element tree, not native terminal or desktop pixels. They do not validate server-side cache retention. See [the live check](#prove-it-on-your-own-session).

### Typecheck

Load this checkout with `claude --plugin-dir .` to generate declarations beside the plugin. Then, from the repository root:

```sh
npx -p typescript tsc -p .
```

Generated declarations live in `.claude-plugin/types/`. Keep them untracked.

## Reading the state from another mod

cache-tax adds a read-only `$.cacheTax.status()` to the mods API, so a status band can show keepwarm without parsing `/cache-tax`. It is experimental until 3.0: fields may change in a minor release. `cold` is the same one-hour estimate `/cache-tax` shows, not a check of the server's cache. It resolves to `{ keepwarm: 'on' | 'off' | 'stopped', leftMs, always, alwaysMs, autoWarm, autoWarmMode, guard, guardFloorUsd, cold, stopped, coldWrites, pingSkipped, idlePingUsd }` (`autoWarm` is true under both `on` and `smart`, and `autoWarmMode` names which: `on`, `off` or `smart`); the types are in `types/index.d.ts`. Where cache-tax is not installed there is no `$.cacheTax`, so a caller wraps the call in `try`/`catch`.

## More Claude Code mods

cache-tax is one of the [prompt cache mods for Claude Code](https://mods.aidojo.si/topics/prompt-cache/) listed in [Awesome Claude Code Mods](https://github.com/karanb192/awesome-claude-code-mods). Browse the full catalogue at [mods.aidojo.si](https://mods.aidojo.si/) to find a mod by task and see what it can access before you install it.
