# Changelog

This page is for the user reading what a release of the companion holds before Claude Code's plugin update installs it,
with one section per release starting at the first release, 0.1.0. A section carries the release's tag, which is the
version in the plugin's manifest. A change that is in no release yet stands under `## Unreleased`, the page's first
section while one waits, and that section carries no tag. The section of a release whose run failed stays as that
release's tag holds it, since the tag stays published.

## Unreleased

- A registration that the router refuses with a code of its own under a `400` or a `413` goes out again under the
  backoff of 1 to 30 seconds, and the mod's other reports wait behind it. The mod writes one line per refusal to Claude
  Code's debug log. The releases up to 0.2.6 drop the registration and register again at once behind the next report,
  round after round.

## 0.2.6

- A subagent that the mod releases together with its child, because the router's answer to a registration names neither,
  gets no `agent_start` behind its release, so the router shows no busy agent line for a run that the mod ended. The
  releases up to 0.2.5 can send that start where the mod met the child ahead of the subagent.

## 0.2.5

- A registration or a heartbeat that something in front of the router answers with a status such as `404` goes out
  again under the backoff, and a session line that shows a row carries `companion: refused by the router` meanwhile. The
  releases up to 0.2.4 drop the report and send no heartbeat behind it until another report goes out.
- Behind a `403` from something in front of the router the mod keeps the report and sends it again under its backoff. In
  the releases up to 0.2.4 one such answer ends the reports of the process until a reload.
- The mod sends a key from `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` only to the origin
  of `ANTHROPIC_BASE_URL`. This breaks a setup with the Management URL set, the Router key empty and the router's key in
  one of these variables: the mod reports there only where `ANTHROPIC_BASE_URL` has the origin of the Management URL,
  and otherwise it sends nothing and writes a transcript line that asks for the Router key. Set the Router key in such
  a setup. The releases 0.1.0 to 0.2.4 send the key to the Management URL whatever `ANTHROPIC_BASE_URL` names.
- The description of Project reports in the `/plugin` menu names each fact that the setting reports: the branch, the
  project directory, the repository without credentials, the repository's root and the working directory. The releases
  up to 0.2.4 name neither the repository's root nor the working directory there.

## 0.2.4

- The Pin section of the session line's dialog shows the row `held until` while the router holds a request of the pin
  for the reset of a window, and the dialog's first line shows the companion mark while the mod's last report or its
  last read of the session route failed. The releases up to 0.2.3 show both on the line alone, so the dialog that a
  press on the `+<n>` of a narrow band opens names neither.
- The note of the row `account` in the Pin section of the session line's dialog reads the account's funding alone for an
  account that the router names no tier for, as an API-key account. The releases up to 0.2.3 print `null` as its tier.
- The allowance tool's description says that a pin's runway reads 0 on the window that closes its account to it where
  the router would move the pin or refuse its next request, and that a window's `fits` and runway read its ceiling
  alone. Release 0.2.3 says that each runway reads no `fable_line`. The description's other sentences are shorter and
  state what they stated.

## 0.2.3

- The allowance tool's description explains an account's `fable_line` and the window words `fable_reserved` and
  `at_ceiling`, which the releases up to 0.2.2 pass on to the model with no explanation. It also says that work an
  account is closed to lands on another account or is refused with `429` `accounts_protected`. Its other sentences are
  shorter and state what they stated.
- The transcript line of a moved pin reads `its account reached the pool's weekly ceiling` or `its account keeps its
  7-day room for Fable`, where the releases up to 0.2.2 show the router's word, `at ceiling` or `fable reserved`.
- The Cache section of the session line's dialog reads `no allowance left` for a probe that the keepalive holds on a
  spent window, on a seat at its spend cap, on an account at the pool's weekly ceiling or on one that keeps its 7-day
  room for Fable, where the releases up to 0.2.2 read `spent`.

## 0.2.2

- With agent teams, a teammate that is first started while the reports are off is reported as parked at the end of its
  turn while a teammate of its own works, where it was reported as released.
- With agent teams, the main agent is reported as parked while a run works whose parent the companion holds no record
  of, where it was reported as idle.

## 0.2.1

- In the first turn that the companion follows behind a start or a reload of the plugin, when no prompt opens that
  turn, the session line reads about once a minute from the main agent's first step, where it read every 10 minutes to
  the end of that turn.
- With agent teams, a teammate that is started again under its name while the reports are off, and that works when they
  are on again, is reported as parked at the end of its turn while a teammate of its own works, where it was reported as
  released.

## 0.2.0

- An agent whose next turn starts while the client's agent list still answers the end of its last turn stays reported as
  busy, where the late answer reported it at rest or as released.
- With agent teams, a tool call of a teammate that was started again under its name counts for that teammate where the
  client's agent list answers out of order, so its background command keeps it parked.
- With agent teams, a teammate that is started again under its name is reported from its first events where the mod had
  released the earlier run.
- With agent teams, a spawn answer that arrives after its run ended no longer takes the name from the teammate that was
  started in its place.
- With agent teams, a workflow's agent that an earlier run of a teammate started counts for the main agent once a new
  run takes the name, as the Reports page says of a loop whose starter is gone.
- With agent teams, a teammate that is started again under its name and rests while a teammate of its own works is
  reported as parked, where it was reported as released.
- A background command that a subagent or a teammate starts while the reports are off no longer parks the main agent
  once they are on again.
- A session shows a session line above the prompt: the state of its prompt cache with the time until the cache goes
  cold, its runway, and a mark while a slow-down, a hold or a failure of the companion's requests to the router is in
  force. A press on a chip of the line opens a dialog with the runway on the own account and after a move, the bind with
  its cause, the keepalive's plan and the pin. The line needs a router that answers the session route ([The session
  line](session-line.md)).
- The transcript gets one line for each action that the router records for the session: a bind that started or ended, a
  bound account that reached its ceiling, a hold that ended, a keepalive that stopped and a pin that moved.
- Two settings, Session line and Session event lines, switch the line with its dialog and the transcript lines. Both are
  on by default and need Session reports on.
- The allowance tool's answer holds a `bind` on each pin where the router answers one, and the tool's description says
  what a bind means for a plan: a pin under a bind of the class `hold` stays on its account, and a move of a pin under a
  bind of the class `release` costs the conversation its web search or advisor results.

## 0.1.1

- The allowance tool's description says that a pin's `binding_window` and `runway_minutes` read null where no window
  binds it.
- A reload keeps its instance for the newest 64 client processes of a user. Earlier versions keep it for eight.
- With Agent reports on, a teammate that Claude Code renamed shows its own name from its first report.
- With agent teams, a background command that a teammate's call starts no longer counts for a new teammate that took the
  name while the call ran.
- With agent teams, a teammate whose turn ends while the client's agent list does not answer is reported at rest at
  once, where the router read it as busy until its next turn ended. A teammate that rests when the mod registers again
  is no longer reported as busy.
- With agent teams, a teammate that is started again under its name keeps a resting parent other than the main agent
  parked on it, where that parent was reported as released.
- With agent teams, a late answer of the client's agent list no longer reports a teammate as released that was started
  again under its name.
- A tool result that the mod is filing when a `/clear` or a `/resume` puts another session in place is dropped. The new
  session's main agent no longer parks on the earlier session's background command, cron or wakeup, and its own wakeup
  stays.

## 0.1.0

Initial release.
