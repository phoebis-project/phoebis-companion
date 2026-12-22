# The allowance tool

The mod declares one tool, `allowance`, which takes no input and sits in the prompt's tool list, so the model sees it
from its first turn and calls it as `mcp__phoebis-companion__allowance`. A call answers the router's JSON body as text,
from a cache or from a fresh read of the allowance route. The start check or an earlier call in the same session fills
the cache, and a call that comes less than ten seconds after the start of that read answers the kept body and costs no
request. A call that starts while a read is out sends a request of its own. A read that fails answers a short text
naming the failure, marked as an error for the model and never thrown, and only a body that is the allowance is cached.
The tool's description tells the model what the answer holds and when a call pays: before a long autonomous run, before
a fan-out of subagents, and after a turn that felt slow. It proposes no model or effort change and names no account by
anything but its pseudonym.

The answer is the key's pool as the router reads it at that instant. The protocol page lists every field with its type
([The companion routes](../router/relay.md#the-companion-routes)). This page says what the model learns from each part.

`pool` carries the pool's `pinning` mode and its `strategy`. `accounts` holds one entry per active account of the pool
under its pseudonym `id`, with its `funding` (`plan`, `usage_based` or `api_key`), its rate-limit `tier`, the
`obstacle`, a hold the selector keeps on the whole account at that instant (`budget`, `budget_unknown`, `cooldown`,
`overage` or `spent`, the last for a usage-based seat at its spend cap, and `null` with no such hold, where each
window's `fit` says whether new work lands), the `slow_down` in force on it or `null`, its `fable_line`, its `windows`,
and its `spend`, one row per spend budget the ledger has reported for the account, with the period, the dollars spent,
the budget and the period's end.

`windows` holds one entry per plan window the account has a reading of, keyed by the window id (`five_hour`,
`seven_day`, or a model's own week, as [The windows the router works
from](../router/routing.md#the-windows-the-router-works-from) names them), and is empty for an API-key account.
`utilization` is the share used now, from 0 to 1 of the window. `burn_per_hour` is the share the account's sessions burn
in an hour, and `demand_per_hour` what they would burn with no slow-down holding them. `horizon_at` is the window's
reset, or the account's subscription end when that comes first, and `null` where neither is known.
`projected_at_horizon` is the predicted share at the earlier of `horizon_at` and five hours from now. `ceiling` is the
share of the window the pool fills an account to, the pool's 5-hour ceiling on `five_hour` and its weekly ceiling on the
other windows. `fit` is the word a fresh placement reads on the window for a request that prices no rewrite: `fits`
where a fresh session at the pool's usual burn stays under the ceiling until the earlier of `horizon_at` and five hours
from now, `rewrite_only` where a request still lands under the ceiling and the usual burn after it reaches the ceiling
before that instant, `least_bad` at or over the ceiling, `ending` where the window has allowance left and the account is
inside its wind-down, `fable_reserved` on `seven_day` alone where the account stands at the Fable line, so it takes no
new work of a model other than Fable, except under `steer` where no other account is open to that work, `at_ceiling` on
a weekly window whose share stands at or over a `ceiling` under 1.0, so the account takes no new work that draws that
window, and `spent` where the share stands at 1.0 or more, so the window holds no allowance until `horizon_at`. A window
reads the first of `spent`, `at_ceiling` and `fable_reserved` that holds, ahead of `ending`, so `seven_day` at both
lines reads `at_ceiling`. An account that a selection closed at a line keeps the line's word through the hold of the
close: at the ceiling line while the window's share stands at or over its `ceiling` less 0.02, and at the Fable line
while the room of `seven_day`, 1 less its `utilization`, stands under `fable_line` plus 0.02. `runway_minutes` is the
whole minutes until the share reaches the pool's ceiling at the current burn, with the band's hours weighed as the
projection weighs them ([The windows the router works from](../router/routing.md#the-windows-the-router-works-from)):
`0` at or above the ceiling, a number while the burn would reach the ceiling before the window resets and before an end
of the account's subscription that lies ahead, and `null` where nothing bounds the runway, because nothing burns or
because the window resets or the subscription ends first.

`fable_line` is the share of the 7-day window that the account keeps for Fable on a pool whose `protect_fable_allowance`
is `steer` or `refuse` ([The ceiling line and the Fable
line](../router/routing.md#the-ceiling-line-and-the-fable-line)). The account stands at the Fable line while the
`utilization` of `seven_day` reads under 1.0 and its 7-day room, 1 less that `utilization`, reads under that figure.
`fable_line` reads `null` on a pool at `off`, for an API-key account and a usage-based seat, for an account with no
Fable reading and under a cost model with no week factor for the Fable week. A router that does not answer the member
leaves `fable_line` out of each account, and no window of its answer reads `fable_reserved` or `at_ceiling`.

`pins` holds one entry per pin of this session under the key: the `agent` (`main`, a subagent's id or a teammate's
address), the `model`, the `account` by its pseudonym, when the pin was placed and last used, `warm` and `warm_until`
for its cache entry, its `runway_minutes` on the window that binds it (`binding_window`), read by the same rule as a
window's with the account's subscription end counted only while it lies ahead, its `slow_down` figures and its `bind`.
`binding_window` and `runway_minutes` read `null` where no window binds the pin. `runway_minutes` reads `0`, with the
window of the line as `binding_window`, where a line closes the account to the pin's next request and the router would
move the pin or refuse that request ([The allowance route](../router/relay.md#the-allowance-route)). A router up to
release 0.4.1 answers the runway to the ceiling there.

A pin's `bind` says whether the pin can move to another account. The router binds a pin to its account while the
requests of the pin's conversation reference state that the one account holds
([Selection](../router/routing.md#selection)). `bind` is `null` where the pin can move, and else it holds the class of
the bind and what started it:

| Member | What it holds |
| --- | --- |
| `class` | `hold` for a pin that stays on its account, `release` for a pin that leaves its account where the account cannot serve it |
| `cause` | What decided the class at the request that started the bind: `container` for the request's top-level `container`, `file` for a block that names a `file_id`, `tool_result` for a server tool's result block, `web_search` for a web search result block. `null` for a bind that the router stored before it kept causes |
| `block_type` | The `type` of the block that started the bind. `null` for the cause `container` and with a `null` cause |
| `message_index` | The index in `messages` of the message that holds that block. `null` for the cause `container` and with a `null` cause |
| `since` | The instant of the request that started the bind. `null` with a `null` cause |
| `request_id` | The router's id of that request, as the console's request drawer shows it. `null` with a `null` cause |

The router gives a web search result and an advisor result the class `release`. A bind that an advisor result started
answers the cause `tool_result` with the `block_type` `advisor_tool_result`. The members name what started the bind and
stay while another member or block of the same class keeps it. A bind ends with the first request of the conversation
that holds nothing of its class, and a compaction can bring that request. A router that does not answer the member
leaves `bind` out of each pin, and its absence says nothing about a bind.

A model reads the answer for pace alone. A window's `fit` says whether new work has room on it, and `fits` leaves room
for a long run or a fan-out. A `null` runway means that nothing burns, that the window resets or the account's
subscription ends before the share reaches the ceiling, or, for a pin, that no window binds it. A short runway on the
account a pin names means the pool is close to its ceiling on that window at the current burn, and the model can finish
its work before then, wait for the reset where `horizon_at` names one, or spread its work out. A pin's runway of `0` on
a `binding_window` whose `fit` reads `fable_reserved` or `at_ceiling` can mean instead that a line closes the account to
the pin's next request. Where `horizon_at` names the account's subscription end, the quota left on the window is lost
there. A pin under a bind of the class `hold` stays on its account: the room of the other accounts does not count for
that agent, so its `runway_minutes` is all it has until the bind ends. A pin under a bind of the class `release` can
move, and a move costs the conversation its web search results or its advisor results, whichever the `block_type` names.
The router keeps the final say on placement: the tool steers no placement, no pin and no shedding round.

Work that an account is closed to at a line lands on another account until the window's `horizon_at`. Where no account
is open to it, the router refuses it with `429` `accounts_protected` ([Refusal
codes](../router/client.md#refusal-codes)), except at the Fable line on a pool that steers, where a closed account still
serves it. The answer does not say which of the two the pool does. A pin under a `hold` bind stays on its account: with
the pool's `migrate_when_spent` on, which the answer does not name either, the router refuses its request at a line that
refuses, whatever the other accounts hold, and serves it at a line that steers. With `migrate_when_spent` off, a session
already on a closed account stays there and is served. A model on Fable loses no room to `fable_reserved`, and a fan-out
on another model does. A window's `fits` and its `runway_minutes` read the window's `ceiling` and no `fable_line`, so
`seven_day` at a `utilization` of 0.59 beside a `fable_line` of 0.40 can read `fits` with a long runway while the
account closes to the models other than Fable once its room falls under 0.40. A pin's `runway_minutes` reads `0` where,
with `migrate_when_spent` on, the router would move the pin at its next request or refuse that request: a pin of a model
other than Fable on an account whose `seven_day` reads `fable_reserved`, and a pin whose model draws a weekly window
that reads `at_ceiling`, the hold of a close included. Where the router serves the pin in place, as at a line that
steers with no open account to move to or with `migrate_when_spent` off, the pin's runway stays the runway to the
ceiling.

The accounts are pseudonymous. An account's `id` is eight lowercase hexadecimal characters, a keyed digest of the
account's id under a key the router derives from its storage key, so the pseudonym is the same across sessions and
router restarts on one installation, differs between two installations, and reverses to nothing. The answer names no
label, email, account id, key id or notes field. The console shows each account's pseudonym as its Companion id on the
account's details, so an operator can tell which account the model named ([Accounts](../router/console.md#accounts)).
