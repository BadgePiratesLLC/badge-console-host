# Named desktops (Nexus 799184b1)

A **desktop** is a named, saved screen setup: kind (`Desk` or `Room Remote`), tiles
and their order, tile colours, display settings. Same thing as the "mode" in 81b2e91a.
It never contains tokens, passwords or API keys (rejected on save/import/send).

Library lives in `cfg.desktops` (host side). Each console record gets
`desktopId`, `lastConfirmed {name, revision, hash, at}`, `previous`, `send {state, message, at}`.

## Console protocol (firmware must provide; the simulator in `src/sim-console.mjs` does)
All calls need the console's own `X-Auth-Token`.

- `GET /desktop` -> `{name, kind, revision, tiles, cardOverrides, display, board, lastStart, previous: {name, revision, at}|null}`
  (`GET /device` also carries `desktop`, `desktopRevision`, `board`, `lastStart`, `mac`.)
- `POST /desktop/stage {desktop, baseRevision, stageId}` -> `{ok, stageId, checksum}`. Writes the WHOLE desktop to an
  inactive slot after checking it fits. Does not change what is running. 409 if `baseRevision` is stale.
- `POST /desktop/commit {stageId, checksum}` -> `{ok, revision}`. Switches only if the staged copy is complete and matches.
- `POST /desktop/rollback` -> `{ok, revision}`. Switches back to `previous`. Also reachable from the console's own settings with no PC.

## Host send flow
check fits -> stage -> verify checksum -> commit -> GET /desktop -> compare canonical hash.
"Confirmed" is recorded only if the console's own reply matches. A failed or cut-off send leaves the old desktop running.
Offline console: send stays `waiting` and is retried when it checks in. Edits made on the console (revision newer than
`lastConfirmed.revision`) are reported as `consoleChanged`; a send then needs an explicit `overwrite: true`.

## Guards
- Kevin's own console (MAC cc:ba:97:33:78:6c) is read only: every write path refuses it. A console whose MAC is unknown and id is
  `desk` is also treated as protected.
- Real (non simulated) consoles refuse send until `cfg.desktopSendEnabled` is true (waits for 81b2e91a).
