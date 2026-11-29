# Changelog

This page is for the user reading what a release of the companion holds before Claude Code's plugin update installs it,
with one section per release starting at the first release, 0.1.0. A section carries the release's tag, which is the
version in the plugin's manifest.

## Unreleased

- The allowance tool's description says that a pin's `binding_window` and `runway_minutes` read null where no window
  binds it.
- A reload keeps its instance for the newest 64 client processes of a user. Earlier versions keep it for eight.
- With Agent reports on, a teammate that Claude Code renamed shows its own name from its first report.
- With agent teams, a background command that a teammate's call starts no longer counts for a new teammate that took the
  name while the call ran.
- With agent teams, a teammate whose turn ends while the client's agent list does not answer is reported at rest at
  once, where the router read it as busy until its next turn ended. A teammate that rests when the mod registers again
  is no longer reported as busy.

## 0.1.0

Initial release.
