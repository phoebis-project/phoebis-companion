# The session line

With Session line on ([Configure](install.md#configure)), a session shows one row in the band above the prompt: the
state of its prompt cache with the time until the cache goes cold, its runway, and a mark while a slow-down, a hold or a
failure of the companion's requests is in force. A press on a chip of the line opens a dialog with the detail. With
Session event lines on, the transcript gets one line at each action of the router on the session. Each instant, each
runway and each reason that the line, the dialog and the transcript lines show is the router's: the mod reads them from
the session route ([The action sequence](reports.md#the-action-sequence)), subtracts its clock from an instant, picks a
text for a word and lays out the cells.

The router holds one pin per agent and model of a session, which names the account that this agent's requests for the
model go to ([Selection](../router/routing.md#selection)). The line follows one of them, the conversation pin that main,
the session's own agent, used last. It shows nothing of a subagent or a teammate, whose pins [the allowance
tool](allowance-tool.md) lists. A session whose main changed its model holds two such pins, and the line shows the one
of the model in use from the next read on. Where main's pin lapsed and the router still holds its record of that pin,
the line stays on the record and reads `cache cold for <span>`.

## The line

```text
cache warm, cold in 3 h 41 min · runway 6 h 20 min
cache warm, cold in 3 h 41 min · runway none · slow-down
cache warm, cold in 2 d 23 h · runway 3 h 10 min · held until 18:40
cache cold for 1 d 2 h · runway unbounded · companion: no answer from the router
```

The line has a steady part of two facts, the cache and the runway, and marks that show only while their condition is
true. Each piece is a chip that takes a press.

| Chip | Text | Shows | Paint |
| --- | --- | --- | --- |
| Cache | `cache warm` or `cache cold for <span>` | In each line | The success color while warm, the warning color while cold |
| Cold | `cold in <span>`, joined to the cache chip with a comma | While the cache is warm | None |
| Runway | `runway <span>`, `runway none` or `runway unbounded` | In each line | By the rules below |
| Companion mark | `companion: no answer from the router` or `companion: refused by the router` | While the mod's last report or its last read of the session route failed | The error color |
| Hold mark | `held until <clock time>` | While the router holds a request of the pin for the reset of a window | The warning color |
| Slow-down mark | `slow-down` | While the pin's account is in a slow-down | The warning color |

A dim `·` separates the chips, and the line shows them in the table's order. A span shows its two largest units and is
rounded to the minute, as in `48 min`, `3 h 41 min` and `2 d 23 h`, and a span of less than one minute reads `under 1
min`. The cold instant shows as a span, since a pool's idle limit can put it days ahead. A clock time shows hours and
minutes in the client's local time, led by the month and the day where the instant is on another day, as in `12-01
02:40`.

**The runway.** A runway is the time until a plan window of an account reaches the pool's ceiling at the current burn,
and none where a line of the pool ([The ceiling line and the Fable
line](../router/routing.md#the-ceiling-line-and-the-fable-line)) closes the account to the session's next request and
the router would not serve that request there. So the pin's runway on its own account reads none where the router would
move the pin or refuse the request, a move to an account that a line closes reads none, and the runways of a lapsed pin
follow the placement of its next request ([The session route](../router/relay.md#the-session-route)). A router up to
release 0.4.1 answers the runway to the ceiling at a line. The chip shows the session's runway, which is the longest of
the pin's runway on its own account and its runway after one move to each other account that can take the pin.
`runway unbounded` says that nothing bounds it, and `runway none` that no time is left. A bind of the class `hold` cuts
the session's runway to the own account's, because that pin stays on its account, and a bind of the class `release` cuts
nothing ([The allowance tool](allowance-tool.md) describes a bind). The accounts burn at the same time, so the session's
runway is no sum of their runways. The first rule that applies paints the chip:

1. The error color where the runway is none.
2. The warning color where it is shorter than 30 minutes.
3. The warning color where a bind of the class `hold` cuts it. The line has no word for a bind, so this paint is its one
   sign of one, and a press on the chip shows the cause.
4. No color in each other case.

**The marks.** The hold mark leaves at the instant it names. The companion mark shows over the figures of the last good
read. It reads `companion: no answer from the router` where a report or a read got no answer, a `429`, a `5xx` or a
`2xx` that is no acknowledgment and no body of the route, and `companion: refused by the router` for each other status.
Two kinds of answer to a report raise no mark, since the mod's reports go on behind each: the `429` of the router's
agent limit and a `409` with a router code other than a bare `instance_conflict`. A bare `instance_conflict` raises
`companion: refused by the router`, and the session's start waits for the other instance's lease ([The instance
header](reports.md#the-instance-header)). A `409` with no router code, which something in front of the router gives,
raises the same mark on a registration or a heartbeat, and that report goes out again under the backoff. On each other
kind of report it raises no mark. The mark of a report leaves at the next acknowledgment, and the mark of a read at the
next good read.

**The countdown.** The session route answers instants, and the line counts on the client's clock. At each read the mod
keeps the difference between the router's clock and its own, so a client clock that is off moves no span. The runway
counts down from the instant of its read in the same way. A cold instant that passes turns the cache chip to its cold
form with no read, and the mod draws the line again every 30 seconds while it shows.

## A narrow band

Where the chips are wider than the band, they leave in this order: the hold mark, the slow-down mark, the companion
mark, then the cold chip. A dim `+<n>` at the end of the line counts the marks that left, and a press on it opens the
dialog with each section. The cache chip and the runway chip stay at each width.

## The dialog

A press on a chip opens a dialog, which Escape closes. The mod asks the client for a dialog 72 columns wide. Claude Code
2.1.346 seats the dialog in a dock beside the transcript in its fullscreen layout on a terminal of 110 columns or more,
and above the prompt otherwise. It docks the dialog at no more than 45 % of the terminal's columns, so below 163
terminal columns a docked dialog is narrower and cuts its cells with `…`. Claude Code 2.1.299 docks the dialog as wide
as asked. The topic depends on the chip:

| Pressed chip | Title | Sections |
| --- | --- | --- |
| Cache or cold | `Cache` | Cache |
| Runway | `Runway` | Runway, then Bind while the pin is bound |
| A mark or `+<n>` | `Session` | Runway, Bind while the pin is bound, Cache and Pin |

Claude Code shows the title as the dialog's tab while another pane is open, and draws no title for a lone dialog.

A dialog on one topic ends with the button `All detail`, which opens each section, and a press on another chip replaces
the content of the open dialog. The dialog opens at once with the figures of the last read, whose instant its first line
names. While the companion mark shows, the first line carries it too, behind a dim `·` in the error color, as in
`read at 14:07 · companion: no answer from the router`. Where that read is more than 10 seconds old, the open starts a
read, and the dialog draws the answer when it lands. Behind a report that the router refused, the open starts no read
until the next acknowledgment of a report, and the dialog shows the figures of the last read. A dialog seated above the
prompt keeps the height of its open: the arrow keys scroll to the rows that a later read adds, and a press on its chip
opens the dialog taller (checked on Claude Code 2.1.346). The client gives the dialog the keyboard only while the prompt
has the keys over an empty composer, so over text in the composer, or from a chip that the person holds by keyboard, the
dialog opens without it.

The body is a table of label, value and note with no sentence in a row. A cell that does not fit is cut with `…`, so no
row wraps. With each section, for a pin under a bind of the class `hold` on an account in a slow-down, it reads:

```text
read at 14:07

Runway
  session       48 min        own account only (bound)
  own account   48 min        5-hour window at 74 %, ceiling 90 %
  after a move  closed        3 accounts: 5 h 30 min, 1 h 50 min, none
  window reset  18:40

Bind
  class         hold          the pin stays on its account
  cause         container     top level of the request
  since         14:05
  request       req_phoebis_5c1f0a9e37d24b6c8e1a2f3b4c5d6e7f
  ends          with a request that refers to no account state

Cache
  state         warm          cold in 3 h 41 min, at 17:48
  next probe    in 51 min     at 14:58
  last probe    16:48         planned
  stops at      idle limit    3 h 30 min without a turn

Pin
  account       3fa94c1e      plan, default_claude_max_20x
  placed        13:02
  slow-down     factor 0.5
  agents        5             2 on another account
  last request  97 %          of the prompt read from the cache
```

**Runway.** Each runway counts down from the instant of the read, as the chip does.

| Row | Value | Note |
| --- | --- | --- |
| `session` | The session's runway, painted as the chip | `best of own account and one move`, or `own account only (bound)` under a bind of the class `hold` |
| `own account` | The pin's runway on its own account, or `none` where that account is no longer eligible for the pin. `none` beside a window whose share stands under its ceiling can mean that a line closes the account to the pin's next request, or that the runway ran out since the read | `<window> at <share> %, ceiling <ceiling> %` where a window binds the pin, or `the account is no longer eligible` |
| `after a move` | The longest runway after a move, or `closed` under a bind of the class `hold`, or `none` with no other account | `<n> accounts: <each runway, longest first>`, where an account that a line closes to a live pin reads `none`, or `no other account` |
| `window reset` | The reset of the window that binds the pin. The row shows only where a window binds the pin and the router names its reset | None |

**Bind.** The section shows only while the pin is bound.

| Row | Value | Note |
| --- | --- | --- |
| `class` | `hold` or `release` | `the pin stays on its account`, `a move drops the search results` or `a move drops the advisor results` |
| `cause` | `container`, `file`, `tool result`, `web search` or `unknown` | `top level of the request`, `<block type> in message <index>`, or `stored before the router kept causes` |
| `since` | The instant of the request that started the bind. The row shows only where the router holds it | None |
| `request` | The router's id of that request. The row shows only where the router holds it | None |
| `ends` | `with a request that refers to no account state` for the class `hold`, or `with a request that holds no search or advisor result` for the class `release`. The row is left out for a bind whose cause the router does not hold | None |

**Cache.** The rows state the keepalive's plan for the pin ([Keepalive](../router/keepalive.md)).

| Row | Value | Note |
| --- | --- | --- |
| `state` | `warm` or `cold` | `cold in <span>, at <clock time>`, or `for <span>, since <clock time>` |
| `next probe` | `in <span>`, `passed` once the clock reaches the instant, or `none` | `at <clock time>` |
| `last probe` | The plan's final probe, or the newest probe sent where the plan stopped, or `none` | `planned` for a probe that lies ahead |
| `stops at`, or `stopped at` where the plan stopped or the clock reached its final probe | `break-even` where the ceiling that ends the plan is the break-even, else the keepalive's reason in words: `idle limit`, `no allowance left`, `parked limit`, `wake horizon`, or another word of the router with spaces for its underscores. `no allowance left` stands for the reason `spent`, under which the keepalive holds the probes on a spent window, on a seat at its spend cap, on an account at the pool's weekly ceiling and on one that keeps its 7-day room for Fable ([The ceiling line and the Fable line](../router/routing.md#the-ceiling-line-and-the-fable-line)). The row is left out where the router answers no reason | `<length> without a turn` for the idle limit where the router names its length, `a probe costs more than a cache write` for the break-even, else none |

**Pin.** The account shows under the pseudonym that the allowance tool gives it.

| Row | Value | Note |
| --- | --- | --- |
| `account` | The account's pseudonym | `<funding>, <tier>`, or `<funding>` alone where the router names no tier, as for an API-key account |
| `placed` | The instant of the pin's placement, or `lapsed` for a lapsed pin | None |
| `held until` | The clock time until which the router holds a request of the pin for the reset of a window, in the warning color. The row shows while that instant lies ahead, as the hold mark does | None |
| `slow-down` | `factor <factor>`, or `none` | None |
| `agents` | The count of the session's agents that hold a pin | `<n> on another account`, where n is above 0 |
| `last request` | The share of the last request's prompt that the cache served. The row is left out where the router holds no such request | `of the prompt read from the cache` |

## The transcript lines

With Session event lines on, the mod writes one transcript line for each action that the router records for the session
and that the mod has a text for. Claude Code shows each line under the mod's name, and a line raises no toast. A line
states a change of state, and a single request gets none: a hold is a period that shows as a mark of the session line
while it runs and gets one line with its totals when it ends.

| Action | Line, with example values |
| --- | --- |
| `bind_ended` | `the bind ended: the last request carries no container`, or `the bind ended: the block left the conversation` for another cause, or `the bind ended` where the router holds no cause |
| `bound`, class `hold` | `the session is bound to its account: its requests carry a container. Its runway is now 48 min, and the 5 h 30 min that a move gives no longer count`. The cause reads `its requests carry a container`, `a block names an uploaded file` or `the conversation holds a result of the server tool <block type>`. The clause on a move shows only where a move gave more runway than the own account |
| `bound`, class `release` | `the session holds web search results: a move to another account drops them. Its runway counts what a move gives`, with `advisor results` for a bind that an advisor result started |
| `bound_account_full` | `the bound account reached the pool's ceiling on the 5-hour window, reset at 18:40`, or `the bound account spent its 5-hour window, reset at 18:40`. The line names no reset where the router names none |
| `hold_ended` | `the router held 7 requests for 4 min 10 s in total (slow-down on the 5-hour window, 14:02 to 14:31)`, with `reset of the <window>` as the reason of a wait for a window's reset. No line where the period held no request |
| `hold_started` | No line. The hold mark or the slow-down mark of the session line shows |
| `keepalive_stopped` | `the keepalive stopped at 01:10 (idle limit). The cache goes cold at 02:05, and the next turn after that writes the prefix again`. The reason reads `break-even`, `idle limit`, `parked limit` or `wake horizon` |
| `pin_moved` | `the pin moved to account a81d0c2f (a window of its account was spent): the move rewrote the cache and dropped the earlier thinking`. The reason reads `a shedding round moved it`, `a window of its account was spent`, `it returned to plan quota`, `its account is winding down`, `its account keeps its 7-day room for Fable`, `its account ran into overage`, `its account reached the pool's weekly ceiling` or `the earlier pin had expired`. The clause on the cache shows only where the move rewrote one, and the clause on the thinking only where the router counted dropped thinking |

A reason word of the router that the mod has no text for shows as the router's word with spaces for its underscores.

The mod keeps the sequence number of the newest action that it took in the plugin's host state, beside its tracked work
([What the mod reports](reports.md)), and asks the session route for the actions above it, so a reload writes no line
twice. A client process whose state holds no such number for the session takes the action sequence of its first
acknowledgment in its place and writes no line for an earlier action, so a resumed session gets no line for an action
that an earlier process already showed. An action of a kind that the mod does not know moves the number and writes no
line. The number moves with Session event lines off too, so turning the option on writes no line for an action of the
time before.

## The two options

| Setting | What it switches |
| --- | --- |
| Session event lines (`session_events`) | The transcript lines |
| Session line (`session_line`) | The line above the prompt and its dialog |

Both are on in a default install, and both need Session reports on ([Configure](install.md#configure)), because each
read of the session route follows the acknowledgment of a report. With Session line off and Session event lines on, the
mod reads the session route only where the action sequence moved. With both off it sends the route no read.

## When no line shows

The mod draws no row in each of these cases:

- A survey of Claude Code holds the band.
- Session line is off.
- Session reports is off, the session has no usable router configuration ([The start check](start-check.md)), or the
  router acknowledged no report of the session yet.
- The router's acknowledgments carry no action sequence, because the router serves no session route.
- The session route answered no pin: main sent no conversation request yet, the router holds no record of its lapsed pin
  any more, or a helper call moved main's pin and main's next turn has not used it yet.
- The session route refused the key with the code `companion_not_permitted`, because the key's permission set lacks
  `allowance` ([The key's permissions](../router/companion-mod.md#the-keys-permissions)).

For a router without the session route the mod writes one line to Claude Code's debug log, once for the session: `the
router's acknowledgment carries no action sequence, so the mod reads no session route: it draws no session line and
writes no session event line`. For a refused key it sends no further read for the session and writes `the router key may
not read the session route (companion_not_permitted), so the mod draws no session line and writes no session event
line`. Neither case writes a transcript line. A `/clear` or a `/resume` takes the line of the conversation that ended
out of the band, and the next conversation gets its line with its first read that answers a pin.

A client whose band holds one tree for all plugins, as Claude Code 2.1.299 does, shows the row of one plugin, so the
session line can be missing there while another plugin draws in the band.

## The delay of a change

An action of the router shows within one heartbeat. Each acknowledgment of a report carries the session's action
sequence, a sequence that moved starts a read, and a heartbeat goes out about every 25 seconds ([The
relay](../router/relay.md#the-companion-protocol)). That read brings the action's transcript line and the line's figures
together.

A figure is as old as the last read. Where no action falls, the mod reads about once a minute while main is busy, at the
end of each of main's turns and every 10 minutes while main rests ([The action
sequence](reports.md#the-action-sequence)), and the line counts its spans down on the clock in between. The first line
of the dialog names the instant of the read that it shows. While the companion mark shows, the figures are those of the
last read that the router answered.
