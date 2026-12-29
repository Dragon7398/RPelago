# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev       # Vite dev server (localhost:5173)
npm run build     # tsc -b then vite build → dist/
npm run lint      # ESLint check
npm run preview   # Preview production build
npx tsc -b        # Type-check only (no emit) — see the warning below
```

> ⚠️ **`npx tsc --noEmit` type-checks NOTHING here.** The root `tsconfig.json` is
> `{ "files": [], "references": [...] }`, so that command resolves to an empty
> program and exits 0 however broken the code is. Use **`npx tsc -b`** (add
> `--force` to bypass the build cache), which is what `npm run build` runs. The
> functions package is a normal tsconfig, so `cd functions && npx tsc --noEmit` is
> correct there — **the two halves take different commands.**

The build is a **multi-page Vite app** with two HTML entry points (configured in `vite.config.ts`):
- `index.html` → main game app (`src/main.tsx`)
- `casino/table.html` → casino table mini-app (`src/casino/main.tsx`, served at `/casino/table.html`)

Firebase Cloud Functions are in `functions/` and deploy separately:

```bash
cd functions && npm run build   # tsc → functions/lib/
firebase deploy --only functions
```

### Deployment

- **Frontend (hosting)**: the site is hosted on **Netlify** and **auto-deploys on every commit pushed to GitHub** — there is no `firebase deploy --only hosting`. To ship a frontend change, commit and push; Netlify builds and publishes. (A launch step that bumps `minClientVersion` force-reloads clients, so the pushed build must be live on Netlify *before* that flip.)
- **Backend (functions / database rules / storage rules)**: deploy via the Firebase CLI — `firebase deploy --only functions,database,storage` (or a subset). **Deploy functions before the frontend push** so a new client never calls a callable the server lacks.

### Tests

```bash
npm run test:unit            # vitest run tests/casino tests/lib (pure logic — no emulator)
npm run test:rules           # database.rules.json against the RTDB emulator (demo-rpelago)
npm run econ                 # model casino table economics from live engine values
npx vitest run tests/casino/engine.test.ts          # single file
npx vitest run tests/casino -t "blackjack"          # single test by name
```

`test:unit` is the fast gate that runs everywhere; `test:rules` needs the Firebase
emulator (`firebase emulators:exec` wraps it). **Re-run `npm run econ` after touching
any casino ante / card value / pot formula** — the economy is balanced as a whole.

## Styling

When creating styling for new features, review the existing themes and ensure the style works for all themes, reusing or defining new theme-aware colors as necessary. This is particularly important for the color-blind friendly styles and the light-mode styles.

## Environment

This project runs on Windows: use PowerShell-compatible syntax in all scripts and hooks (no Unix-only commands), and assume the `claude` CLI may not be on PATH.

## Architecture

**RPelago** is a real-time collaborative metagame overlay for Archipelago randomizer sessions. Players log in via Discord, send adventurers to tiles on a grid map, and an admin controls tile progression. All state lives in Firebase Realtime Database.

### Season architecture (read this first)

The app is **multi-season**. All game data lives under `seasons/{seasonId}/…`, never at a top-level `game/` node. A season has a **shell** — `map` (the tile game described below) or `casino` (the casino-only interim season) — that drives which UI and admin tabs render.

- **Path helpers** ([src/firebase/season.ts](src/firebase/season.ts)): the active seasonId is held in module state (`setCurrentSeason`), so `db.ts` functions don't thread it. `sPath`/`sRef` resolve `seasons/{active}/…`; getters **throw** if no season is set. `whenSeasonReady()` awaits the first resolution for callers that may run pre-config (e.g. AuthContext).
- **`SeasonProvider` / `useSeason`** ([src/contexts/SeasonContext.tsx](src/contexts/SeasonContext.tsx)): resolves `config/` (`activeSeasonId`, `seasonList`, `draftSeasons`) into a `ResolvedSeason` and calls `setCurrentSeason`. Admin/alpha users can `previewSeason(draftId)` to playtest a draft that's invisible to everyone else. `season.writable` gates writes (archived = frozen).
- **Global admin**: admin is **`config/adminId`** (one global admin, NOT per-season). Client reads it via `useIsAdmin()`; Cloud Functions enforce it via `requireAdmin`. The old `gameState.meta.adminId` comparison is legacy.
- **Secrets tree**: RTDB read rules cascade downward, so anything secret **cannot** live under the world-readable `seasons/{id}/`. Secrets (casino hands/decks, gambit decks) live in a parallel `seasonSecrets/{seasonId}/…` tree — clients may read only their own hand; decks are server-only (`secretPath`/`secretRef` client-side, `secret()` in functions). See [docs/season-architecture-plan.md](docs/season-architecture-plan.md).
- **Firebase Storage**: casino config YAMLs live in the Storage bucket at `casino/{seasonId}/{missionId}/{uid}.yaml` (owner-scoped, see `storage.rules`) — not in RTDB.

### Season 2 (the `s2` board) — in progress on `s2/board-foundation`

S2 is a **map** season on a different board, so most of it is the per-board
branching described elsewhere rather than new systems. The plan and every recorded
deviation live in [docs/season-2-map-plan.md](docs/season-2-map-plan.md); that file
is the source of truth for intent, this section for what exists.

- **Board** — 6×7, starts at the **Castle** (`D6`), no towns, no boss, no shop
  tiles. Generated by `src/lib/tileGenS2.ts` (pinned to `BOARD_SPECS.s2`), which
  `initializeGrid` / `buildDefaultTileData` dispatch to. New tile types: `castle`,
  `dungeon`, `tower`.
- **Pass-through cascade** — dungeon / tower / castle tiles reveal their neighbours
  WITHOUT being completed. `computeRecalcUpdates` takes an injected
  `isPassThrough` predicate and iterates to a fixpoint (one pass is not enough when
  pass-through tiles chain).
- **The Capital Ward** (`src/components/districts/`) — with no town tiles there is
  nowhere to hang missions and the shop, so four districts render below the map:
  **Town Hall** (`basic` + `patrol` commissions), **Shop**, **Casino**, **Barn**
  (Phase 2 stub). `App` holds `districtView`; three open as modals over the map and
  the **Casino SWAPS the landing** — `App` returns `<CasinoShell onBack=…/>` EARLY,
  above its own Header / PlayerHUD / modals. It has to: `CasinoShell` owns a full
  page of chrome the map also renders, and the casino palette is coupled to
  `body.casino-scope`, which would repaint the map's header in felt tones.
  **The ward's predicate is `!activeBoard().hasTowns`**, not a board id — that is
  precisely the condition that makes it necessary.
- **Leveled traits** — `src/lib/traits.ts` is the S2 trait model: 10 of the 16 carry
  3–5 levels, `resolveTrait(id, entry, _player?)` resolves one (the ignored player
  param is the future equipment seam), and `stunning` / `taunt` / `thief` roll
  MULTIPLE targets (`stunnedAdvIds` / `tauntedAdvIds` / `thiefAdvIds` — the legacy
  singulars are deprecated but still cleared). **Thief is system-rolled, never
  admin-picked.** The read path is live; the admin write path still writes `{ value }`,
  which `traitLevel` tolerates as level 1.
- **`TILE_ROLL_FIELDS`** (`db.ts`) single-sources the clearing invariant — the fields
  `setTileState` must null on every transition. Add a roll field THERE and nowhere else.

#### Universal config (YAML) at join

**Every S2 challenge and mission collects an Archipelago config at join**, not
afterwards. The casino is unchanged (it collects at `manifest`, because the games
depend on the committed cards).

- **Storage**: `yaml/{seasonId}/{kind}/{containerId}/{uid}.yaml`, `kind` =
  `challenge` | `mission` (`src/firebase/yamlPaths.ts`, mirrored in
  `functions/src/yamlPaths.ts`). The `containerId` may contain `:` for a dungeon
  interior coord — **do not tighten `storage.rules` to alphanumerics.**
- **Tile joins are SERVER-ONLY** because *a database rule cannot see a Storage
  object*. `joinChallenge` / `claimChallengeSlot` (`functions/src/challengeJoin.ts`)
  own it, and the `adventurers/$advId` `.write` blocks CREATION via the `owner` term
  alone. **Do not express that as `!newData.exists()`** — that forbids every
  non-delete write, silently killing `setAdventurerStatusNote` and making the
  `statusNote` `.validate` unreachable.
  > ⚠️ **A guard that lives only in the rules does not run on S2.** The Admin SDK
  > bypasses them, so `claimChallengeSlot` carries the kicked/restricted claim
  > refusal itself, mirroring `claimMissionSlot`. This is a recurring trap: main
  > hardens a client write path, S2 has already moved it server-side, and the
  > hardening lands where it cannot fire.
- **`yamlAt`** (on `TileAdventurer` / `GMParticipant`) is the TYPE-AGNOSTIC submitted
  marker, stamped in the same write as the join. `seatOwesConfig` reads it because
  the host board renders from mission state alone, and `played` is casino-only.
- **Screening runs in the player's browser** (`JoinChallengeForm`) with the SAME
  four checks as the casino table — `checkProgressionBalancing` (can block),
  `checkBlanketTargets` (always blocks), `checkBannedGames` (always blocks) and `checkWorldCount` (must match the
  declared slots) — plus the advisory caps. The server verifies a config EXISTS,
  never what is in it, so these must stay in step with `CasinoTable`'s copy.
  Attaching also **fills the declared slots from the file**; the notice above them
  exists because that fill lands in step 2 while the player is looking at step 3.
- **Host review — download / deny / resubmit — is the CASINO'S, shared.** The
  three challenge callables (`functions/src/challengeYaml.ts`) mirror the casino
  three, with storage and flag writes in `functions/src/yamlStore.ts`. The panel
  is one component, `admin/YamlReview.tsx`, rendered by both the mission card and
  the challenge card. **Change review behaviour there, once.** A player answers
  a deny through `ConfigResubmit`, which is the join form in `resubmit` mode
  (so its screening is the join's own). Slots pair BY POSITION
  (`functions/src/resubmitSlots.ts`): an unchanged slot keeps its status, a
  changed one keeps only its merc and bonuses. Every slot is stamped with the
  adventurer's `room`, and absent `details` means "unchanged", not "erase".
  > ⚠️ **The owner can write `adventurers/$advId`, so the `$advId` `.validate`
  > pins `yamlAt` and the three `yamlDenied*` fields.** Only the callables
  > (Admin SDK) move them. A field added to that set needs a line there, or a
  > player can clear their own deny with one client write. Pinned in
  > `tests/rules/seasons.rules.test.ts`.
  >
  > Self-recall deletes the file; a kick deliberately does not (§0.5.8). So the
  > host's list can hold a config whose owner has left the tile. It renders
  > **LEFT**, with no ⛔.

### Data flow

```
Firebase RTDB (seasons/{active}/)
  └─ subscribeToGame() ─→ GameStateContext ─→ all components
```

`GameStateContext` is the single source of truth for map/mission UI. It subscribes to the whole active-season node via `onValue` and re-renders on any change (so children like `goldTopUpLog` arrive for free even when untyped). All mutations go through the context's exported callbacks, which call `db.ts` functions that write via the season path helpers.

### Key invariants

- **Admin identity**: global `config/adminId` (see Season architecture). Client: `useIsAdmin()`; server: `requireAdmin`. `AuthUser` has no `isAdmin` field.
- **Tile state machine**: `hidden → available → inprogress → complete`. The `available` set is always derived from adjacency to `complete` tiles. Any time a `complete` tile is un-completed, `computeRecalcUpdates()` (in `gameLogic.ts`, imported into `GameStateContext`) re-derives all `available` states and writes them atomically via `setTilesAvailability()`.
- **`adminOverride` flag**: When admin manually edits tile stats, `updateTileAdmin()` sets `adminOverride: true`. Regen Stats (`resetTileStats()`) clears it to `false` by re-applying seeded defaults.
- **Seeded map generation**: `gameState.meta.seed` drives everything in `tileGen.ts`. `initializeGrid(seed)` populates a module-level grid array used by `getTypeKey(r, c)`. This must be called before any type lookups; it's called automatically in `subscribeToGame` when the state first loads.
- **Stun/taunt clearing**: `setTileState()` always writes `stunnedAdvId: null` and `tauntedAdvId: null` alongside the state, so any admin-driven transition away from `inprogress` resets these fields. They are only re-set by `setTileInProgress()` / `setTilesAvailability()` when transitioning into `inprogress`.

### Map grid

- **Geometry is PER-SEASON, not fixed.** `src/lib/board.ts` holds a `BoardSpec` per
  board id — **s1 = 5×7** starting at `D3` (`town_center`), **s2 = 6×7** starting at
  `D6` (`castle`) — plus the `hasTowns` / `hasBoss` / `hasShopTiles` flags the UI
  branches on. `SeasonProvider` publishes the active board via `setActiveBoard`;
  `activeBoard()` reads it. The old `ROWS` / `COLS` / `COL_CHARS` / `CENTER_COORD`
  constants are GONE from `constants.ts`.
  > **`activeBoard()` defaults to s1 and never throws.** `tileGen` builds its type
  > grid at MODULE SCOPE in the main bundle, so a throwing accessor broke app load
  > for everyone — casino players included — before any season resolved.
  > Every geometry helper (`coordFromRC`, `rcFromCoord`, `getAdjRC`, `isEdgeTile`,
  > `allCoords`, …) also takes an optional explicit spec, which is how `tileGen`
  > pins itself to s1 while an s2 season is active (admin previewing a draft).
- Coordinates are column-letter + row-number strings like `"D3"` (col D, row 3). Helpers: `coordFromRC(r,c)`, `rcFromCoord(coord)`.
- Tile types: `town_center` (always D3), 3 `town`s, 5 `elite`s, 9 `puzzle`s, 1 `boss` (corner, seed-determined), rest `battle`.
- Town tiles are auto-completed and reveal adjacent tiles when a neighbor completes.

### Orb system

Nine elemental orbs (`ALL_ORBS` in `constants.ts`): fire, water, earth, air, light, dark, metal, wood, soul. Which orb goes where is configured in `orbConfig` (stored in Firebase).

**Sourcing is per-board.** S1: 5 elite tile drops, 2 shop purchases, 1 edge battle, 1 edge puzzle. **S2: all nine come from Elites** (3 on the surface, 6 across the dungeons) — there are no shop orbs, which is why `purchaseShopOrb` was removed. `defaultOrbConfig()` in `db.ts` and the admin Orbs page both branch on the board; `OrbsPage` guards its shop scan with `!isS2`.

`ELEMENTAL_ORB_TRAITS` maps four of the orbs to boss traits they keep locked:
- **fire** → cursed, stunning
- **air** → aerial, agile
- **water** → camouflage, taunt
- **earth** → enduring, sturdy

The boss starts with all eight of these traits applied. When an orb is written to `game/orbState/{orbId}`, the `onOrbAcquired` Cloud Function trigger removes the corresponding traits from the boss tile, skipping `BOSS_SOFT_TRAITS` (camouflage, enduring) if the boss is already `inprogress`.

> **`onOrbAcquired` returns early unless the season's board has a boss** (`seasonBoard` + `BOARD_HAS_BOSS` in `functions/src/seasonPaths.ts`, the latter mirroring `BOARD_SPECS[id].hasBoss`, pinned in `tests/lib/seasonBoard.test.ts`). Its boss coord is S1 geometry, and S2 writes `orbState` on every Elite completion — unguarded, each orb stripped traits off whichever S2 tile sat on the computed S1 corner.

`OrbAcquisition` records how each orb was obtained: `method` ('battle' | 'puzzle' | 'elite' | 'boss' | 'shop' | 'admin'), `tileCoord`, `tileName`, and `buyerName`.

### Trait system

16 traits defined in `TILE_TRAITS` (`constants.ts`). Traits with `hasValue: true` carry a numeric parameter (e.g. `agile: 250` means ≤250 checks):

| Trait | Value | Effect |
|-------|-------|--------|
| aerial | — | Slot needs Fly or Ranged Weapon |
| agile | checks | Slot may not exceed N checks |
| bifurcated | — | Challenge splits into Room 1 / Room 2 |
| camouflage | — | Hints off until one slot has goaled |
| confounding | — | Adds a Simon Tatham puzzle as a public slot |
| cursed | — | One or more YAML settings randomized after submit |
| enduring | % | Must send N% of all checks, not just goal |
| horde | count | Slot must have at least N games |
| magicresist | — | Slot must not involve magic |
| physresist | — | Slot must involve magic |
| puzzling | — | Adds a Jigsaw as a public slot |
| sturdy | checks | Slot must have at least N checks |
| stunning | — | Random slot gets all locations excluded |
| taunt | — | Random slot gets all locations prioritized |
| thief | — | One or more slots steal items from others |
| unbalanced | — | Progression balancing set to 0 |

Items can negate specific traits; `ITEM_TRAIT_REFS` maps item IDs to the trait IDs they counter, used to underline trait names in shop descriptions.

### Bifurcated tiles

When a tile has the `bifurcated` trait, `adminSetTileState()` splits it into Room 1 and Room 2 when transitioning to `inprogress`. Each `AdvSlot` and `TileAdventurer` has an optional `room?: 1 | 2` field for assignment. `InProgressState.tsx` renders the two rooms separately. Admin can assign public slots and claimable slots to a specific room.

The stunned/taunted adventurer IDs are tracked on the tile as `stunnedAdvId` and `tauntedAdvId`. Both are cleared whenever the tile leaves `inprogress` (handled automatically by `setTileState`).

### Auth

Discord OAuth → `exchangeDiscordCode` Cloud Function → Firebase custom token → `signInWithCustomToken`. After sign-in, `AuthContext` upserts the player record, then `GameStateContext` initializes the game (the first authenticated user becomes admin via the two-phase write in `initializeGameIfNeeded`).

### Cloud Functions

All in `functions/src/index.ts`:

| Function | Trigger | Purpose |
|----------|---------|---------|
| `exchangeDiscordCode` | HTTP request | Discord OAuth code exchange → Firebase custom token. **Consults `config/bannedDiscordIds` first** (see Bans). |
| `adminBanDiscordId` / `adminUnbanDiscordId` | Callable | Add/remove a pre-emptive ban keyed on Discord snowflake; ban also sweeps `disabled` across all seasons + disables the Auth account. |
| `purchaseShopItem` | Callable | Validates and deducts gold, adds item to inventory. Rejects disabled players. **`coord` is OPTIONAL**: with one it validates the S1 town shop that tile names, without one it validates S2's single global `shop` node. |
| `joinChallenge` | Callable | **S2's tile join.** Replaces the client write: verifies the config object exists in Storage, the tile is `available`, the adventurer is free and owned, the slot count is 1–5 and clears any Horde floor. Stamps `yamlAt`. |
| `claimChallengeSlot` | Callable | **S2's tile claim.** Consumes the `claimableSlots` entry under the Admin SDK. Takes no config (the claimant adopts a live slot) and **refuses a kicked or restricted claimant itself** — see the note below. |
| `adminGetChallengeYamls` / `adminDenyChallengeYaml` | Callable | The challenge twins of `adminGetCasinoYamls` / `adminDenyCasinoYaml`. They return every file under the tile's config folder, including a kicked player's file. Deny refuses a player who isn't seated, and a pure claimant. |
| `resubmitChallengeYaml` | Callable | The challenge twin of `resubmitCasinoYaml`. Redeclares the player's slots and re-verifies the file. Free while `available`; once `inprogress`, allowed only if a config is owed. Clears the deny and restamps `yamlAt`. |
| ~~`purchaseShopOrb`~~ | — | **REMOVED** (S2 sources every orb from an Elite). Deleting it from the source deletes the deployed function. |
| `onTileComplete` | DB write on `game/tiles/{coord}/state` | Fires when a tile reaches `complete`; updates `profiles/` with XP snapshot and game stats. Also auto-warns players with ≥5 status incidents (see Status reports). |
| `onOrbAcquired` | DB create on `game/orbState/{orbId}` | Removes boss traits unlocked by the acquired orb. |
| `pruneActivityLog` | DB create on `game/activityLog/{entryId}` | Trims the activity log to the most recent 25 entries. |
| `fetchCheesetracker` / `fetchCheeseDetails` | Callable | Server-side proxies to cheesetrackers.theincrediblewheelofchee.se (no CORS from the browser). Used by the admin **Sync** buttons. |
| `tickSlotStatuses` | Scheduled every 15 minutes | Auto-syncs slot statuses + activity timestamps from Cheesetracker across live + draft seasons (see Archipelago / Cheesetracker sync). Also **auto-reclaims mission claims** — frees `activeMissions/{id}` when a participant's slots go all-terminal (mirrors its tile adventurer-free block). |
| `enlistInMission` | Callable | Adds player to a forming mission; auto-deploys if now full. Rejects `no-claims-free` when the player's held claims (`activeMissions`) meet `MISSION_CLAIM_CAPACITY`. |
| `standDownFromMission` | Callable | Removes player from a forming mission (not allowed once deployed); frees that mission's claim. |
| `setMissionParticipantStatusNote` | Callable | Updates a participant's **seat-wide** status note. |
| `setSlotStatusNote` | Callable | Updates one **slot's** note + stamps `lastReported` (see Slot status notes). |
| `setSlotMerc` | Callable | Hires (by Discord handle) / replaces / removes a **merc** on one tile or mission slot. Owner may hire onto an empty slot; **only admin may replace or remove** (see Mercenaries). |
| `claimMissionSlot` | Callable | Atomically claims a claimable slot on a mission (parallel to tile claim logic). **Casino claims are free** — no gold, no mission claim consumed; see Casino: void vs kick. |
| `adminKickMissionParticipant` | Callable | Kicks a participant and creates a claimable slot — **one per card** for a casino seat. |
| `adminVoidCasinoSeat` | Callable | Removes a whole casino seat with no replacement; releases all its pot weight, writes no warning. |
| `adminReleaseClaimableSlot` | Callable | Withdraws an unclaimed open slot and returns its reserved pot weight to the table. |
| `adminForceDeploy` | Callable | Admin-forces a forming mission into `inprogress`. |
| `onMissionComplete` | DB create on `game/missionsHistory/{missionId}` | Fires when a mission is completed; updates `profiles/` with XP snapshot and mission count. Also auto-warns players with ≥5 status incidents. |
| `tickGuildmasterMissions` | Scheduled every 15 minutes | Auto-deploys any forming mission whose decay has reduced max slots to the current fill count. |

> DB triggers now watch the **season-scoped** paths (`seasons/{id}/…`), not the legacy top-level `game/…` shown above.

The **casino/season** functions (also in `index.ts`) are the money-and-secret-authoritative half — clients are never trusted with hands, decks, gold, or the pot. Key ones: `dealCasinoHand` / `dealHoldemHole` / `holdemPlayOn` / `holdemFold` / `casinoFold` (deal & seat lifecycle), `dealGambitOffer` + `playCasinoGambit` (server-authoritative shared gambit deck), `lockCasinoResult` (commit → slots + gold), `resubmitCasinoYaml` / `adminDenyCasinoYaml` / `adminGetCasinoYamls` (config workflow), `weeklyGoldTopUp` (Sat 06:00 America/Chicago floor top-up → `goldTopUpLog`; **skips any player seated at an `inprogress` table** — held or freed claim — since the floor is for players falling behind, not ones winning fast enough to hold several tables), and `resolveWriteSeason` (the shared seasonId resolver every casino callable runs first). **Deploy functions before the frontend** so a new client never calls a callable the server lacks.

> **Disable is a two-part kill-switch.** `adminSetPlayerDisabled` (what `setPlayerDisabled` → the admin Players toggle calls) sets the per-season RTDB flag `players/{uid}/disabled` **and** disables the Firebase Auth account (+ `revokeRefreshTokens`). The RTDB flag alone can't stop the direct client→Storage YAML upload — Storage rules can't read RTDB — so the Auth disable is the only thing that gates uploads (an already-issued ID token lingers up to ~1h). It refuses to disable the caller's own account.

### Player status: active / restricted / disabled

Three states, derived by **`playerStatus(player)`** (`gameLogic.ts`) from **two independent booleans** on the player record — `disabled` and `restricted`. It is deliberately NOT a single `status` string: `disabled` is load-bearing in a dozen callables, the ban sweep and the Auth kill-switch, and re-keying it would be a wire migration for no gain. The UI (the Players card's segmented control) sets **exactly one flag at a time**, so a player who went restricted → disabled → active does not silently come back restricted, and `disabled` outranks `restricted` for display either way.

**`restricted` is one rule and one rule only: the player does not get a claim back early.** Everyone else's mission claim / tile adventurer is released the moment *their own* slots go terminal (see the pooled-claims note under Guildmaster Missions); a restricted player's is held until the **world itself resolves** — the mission or tile completing frees it, via the same completion paths that run for everybody (`completeMission`, `awardTileRewards`). That is the pre-pooled-claims behaviour, applied to one player as a penalty. Nothing else changes: they log in, enlist, play, and settle normally.

- **The gate is `releasesClaimsEarly(player)`**, and every early-release site calls it: the two tile syncs (`ChallengesPage`, `MapPage`), the admin slot edit (`GameStateProvider.adminSetAdventurerSlots`), and the mission sync (`MissionsPage`). `tickSlotStatuses` inlines the same check for **both** its tile and mission blocks, the way it already inlines `deriveStatus` — **a change to one must be made in both.** Seat *removals* (fold, stand-down, kick, void, the deadline sweep) free the claim regardless and are deliberately untouched: the player has left the world.
- **`setPlayerRestricted` is a CLIENT write**, unlike disable. There is nothing to enforce Auth-side — no token capability is gated on it — and enforcement lives entirely in the release sites, one of which is already the server's scheduled tick. Cleared by writing **null, not `false`**, so the tri-state never leaves a dead key.
- **Rules**: admin-only *by construction*. `players/$playerId` has no `.write` at or above the `restricted` leaf except the season's admin one (the player-writable leaves are `adventurers` / `nameColor` / `feats`), so a player cannot lift their own penalty; the `.validate` is a shape guard, not the boundary. Pinned in `tests/rules/seasons.rules.test.ts`.
- **Say so where it bites.** A restricted player who finished their slots and still can't sit down would otherwise just see a broken button. `computeMissionCard` takes a `restricted` flag purely to swap the no-free-claim copy (the default *"finish your part of it to free your claim"* is a lie for them), and `CasinoShell` renders a `lockNote` above the open tables.

> **The admin Players roster sorts into three claim-activity bands, then Discord username** (`comparePlayersForAdmin` / `claimActivity` in `gameLogic.ts`), each drawn under its own heading: **active** (In Play) → **settled** (Played This Season) → **none** (Not Yet Playing). The band tracks the **TABLE, not the claim** — a settling seat, whose claim came back the moment its own slots went terminal, is still `active`, because the question the roster answers is "who is still at a table". The same on the tile side, which is why the tile scan reads `tile.state` (`available`/`inprogress` = live, `complete` = settled) rather than the adventurer's `busy` flag: an early-released adventurer has no `busy` left to read. Held vs freed is shown by the card's own `· settling` tag, not the band. `PlayersPage` cuts the bands as contiguous runs off the already-sorted list, so the headings can never disagree with the order, and their counts follow the filter.

### Bans (pre-emptive) vs Disable (reactive)

**Disable can only act on someone who already exists** — it needs a `players/{uid}` record and an Auth account. To keep someone out *before* they ever sign in, use the ban list.

- **`config/bannedDiscordIds/{discordSnowflake}`** — global (not season-scoped), `{ reason, ts, by, handle?, lastAttemptAt? }`. Keyed on the **immutable Discord snowflake, never the username** — handles are renameable, so a handle-keyed ban falls off the moment they rename.
- **The gate is in `exchangeDiscordCode`, deliberately placed BEFORE `createUser` / `createCustomToken` / the profile stub / `createSeasonPlayer`.** That is the only place a Discord login becomes a Firebase identity, so it is the only point where a ban can be pre-emptive. A banned ID gets a 403 (`{ error, banned: true }`) and leaves no trace anywhere in the tree. **Anything added to that function must stay below the ban check.**
- **Rules**: `.read` is **admin-only — not alpha** (it's a roster of banned IDs), and `.write` is **`false` for everyone including admin**. Both mutations go through `adminBanDiscordId` / `adminUnbanDiscordId`, because a raw client write would set the flag while leaving the Auth account live — a ban that doesn't ban. Pinned by tests in `tests/rules/seasons.rules.test.ts`.
- **Ban ⊃ disable**: `adminBanDiscordId` also sets `disabled` in every season **the player actually has a record in** (not just the active one) and disables the Auth account, so it works whether or not the person has ever played. ⚠️ It must probe `players/{uid}/id` before writing that flag — RTDB creates missing ancestors, so a blind write to `players/{uid}/disabled` in a season the player was never in **creates a phantom record** holding only that flag, which renders as a nameless RESTRICTED card on the admin Players page. Skipping absent seasons costs nothing: the sign-in gate stops them before `createSeasonPlayer` could ever run. The same call nulls any phantom it finds, and `PlayersPage` drops records with no `id` as a second line of defence. **Unban is deliberately asymmetric** — it clears the ban and re-enables Auth but leaves the per-season `disabled` flags alone, so "may sign in again" stays a separate decision from "season records reinstated".
- **Limitation**: this blocks a Discord *account*, not a person — a new account gets a new snowflake. An allowlist is the only structural answer.

### The `profiles/` tree (the external profile site)

`onTileComplete` / `onMissionComplete` / `syncPlayerProfile` are the only writers
of top-level **`profiles/`**, which the separate profile site renders. See
[docs/profile-site-handoff.md](docs/profile-site-handoff.md) for the wire contract.

> **Every key under `profiles/` goes through `functions/src/profileKeys.ts`** —
> `gameKey()` for a game name, `handleKey()` for a Discord handle. **Never build
> one with a bare `encodeURIComponent`**: it escapes every RTDB-illegal key
> character *except* `.`, which it treats as unreserved. That gap cost real data.
> These keys are merge paths of ONE multi-path `update()`, so the SDK validates
> the whole batch up front and **throws before writing anything** — meaning a
> single seat bringing "Plants vs. Zombies" silently wiped the profile write for
> *every* player at that table, counters and games alike. It went unnoticed for 7
> of `casino_s1`'s first 32 tables (40 seat-writes) because the failure is
> invisible in-app: `missionsHistory` is the source of truth the game itself
> renders, and only the external site was short. `gameKey` emits `%2E`, which
> `decodeURIComponent` round-trips, so the site needed no change.

> **`syncPlayerProfile` is the repair path, and it must mirror the triggers'
> shape exactly.** It re-derives counts from `tiles` + `missionsHistory` rather
> than incrementing, so it is idempotent and is what backfills a lost write. It
> splits casino vs non-casino on the **mission's `type`** (a map season can run
> casino tables) but suppresses `xp`/`tiles`/`missions` under a **casino shell**,
> per the handoff doc's §2b shape. `firstEvent` is **set-once** here too — it used
> to write unconditionally, which let an audit run in a later season stomp the
> event a player first scored in.

> **Admin SDK pitfall**: When using `admin.database().ref(path).transaction()`, passing a child path (e.g. `profiles/{uid}/gold`) instead of the parent node can cause the transaction callback to receive `null` on the first invocation — even when data exists. Always verify the transaction ref resolves to a node that exists, and after fixing a null-transaction bug in one function, audit sibling functions (e.g. `purchaseShopItem`, and `purchaseShopOrb` before it was removed) for the same pattern.

### Shops and items

**There are two shop models, chosen by the board's `hasShopTiles`.**

**S1 — four town shops.** Centralia, Frostshear, Flamefell and Pinereach are assigned to town tiles via seeded shuffle; each has an optional orb slot (`orbId`) and an `itemIds` array, stored per shop at `seasons/{id}/shops/{shopId}` and admin-editable. Orbs cost `ORB_SHOP_COST` (1500). `DEFAULT_SHOPS` is gone — the S1 nodes live in that season's data and nothing needs to re-seed them.

**S2 — one global shop**, at `seasons/{id}/shop = { itemIds }` (`GlobalShop`). No orb slot, no name, no id: there is one and it lives at a fixed path, reached from the Capital Ward's Shop district. Seeded from `DEFAULT_S2_SHOP_ITEM_IDS` by a map reset **only when absent** (never clobbering admin stock), or by **Stock defaults** on the admin tab. It is **admin-only by INHERITANCE** — `seasons/$seasonId` grants `.write` to the admin and every player write is a child carve-out, so `shop` needs no rule of its own. Pinned in `tests/rules/seasons.rules.test.ts` precisely because no rule names it.

Purchases go through `purchaseShopItem` (Admin SDK, to bypass DB write rules for inventory). Its `coord` is optional — see the functions table.

> **The four PASSIVE items are retired in S2** (Wand of Piercing, Throwing Dagger, Ring of Resistance, Warhammer): each negated a trait, and the trait rework replaced that mechanic. They are **not removed from `SHOP_ITEMS`**, which is a CATALOGUE rather than a stock list — `ProfileLightbox` and the admin `PlayerCard` look an owned item up there by id, so dropping the entries would blank the inventory of every S1 player who bought one. Deprecated means "not sold": `DEFAULT_S2_SHOP_ITEM_IDS` controls stock, and the admin tab badges the retired four `RETIRED` rather than hiding them. For the same reason `traitEffect()` and `ITEM_TRAIT_REFS` stay put — both are keyed by item, so they no-op for a player who owns none.

> **`ShopItemList` (`src/components/shop/`) is shared** by S1's `TownLightbox` and S2's `ShopPanel`, so the purchase flow, the owned/afford states and the trait underlining have one implementation. `TownLightbox` is **not deleted** — it is still the only renderer for town tiles, and S1 is archived rather than gone. Its orb slot renders as a RECORD (`CLAIMED` / `UNCLAIMED · price`) with no control, since the callable behind it is gone and an archived season is read-only anyway.

Eight shop items are defined in `SHOP_ITEMS` (`constants.ts`):

| Item | Cost | Type |
|------|------|------|
| Map | 250 | Consumable — request one hint |
| Scroll of Magnetism | 1000 | Consumable — enables Collect On |
| Scroll of Generosity | 1000 | Consumable — enables Release On |
| Coat of Many Colors | 750 | Cosmetic — unlocks name color picker |
| Wand of Piercing | 300 | Passive — ignore Magic/Physical Resist |
| Throwing Dagger | 400 | Passive — ignore Aerial; +25% checks on Agile |
| Ring of Resistance | 500 | Passive — immune to Cursed and Stunning |
| Warhammer | 600 | Passive — –1 game on Horde; –50% checks on Sturdy |

> **Dual-copy item costs**: `SHOP_ITEMS` in `src/lib/constants.ts` defines costs for the UI. `ITEM_COSTS` in `functions/src/index.ts` is a separate hardcoded copy used by the `purchaseShopItem` Cloud Function to enforce the price server-side. **Both must be updated together** whenever a price changes.

> **Starting gold is PER SHELL, and the two figures are separate constants.**
> `createSeasonPlayer` branches: a `casino` shell player starts at
> `CASINO_START_GOLD`, a `map` shell player at **`MAP_START_GOLD`**. Both are 500
> today but answer different questions — a casino bankroll vs. enough for one S2
> companion-capture mission before earning anything — so they are deliberately not
> one shared constant. All three gold figures (`CASINO_START_GOLD`,
> `CASINO_GOLD_FLOOR`, `MAP_START_GOLD`) are **dual-copied** between
> `src/lib/constants.ts` and `functions/src/index.ts`.
>
> A map season created players at `gold: 0` through S1, which is why S1's records
> show that; S2 charges for companion captures, hence the change. **It does not
> migrate anyone** — existing S2 draft players keep whatever they were created
> with (🪙 Adjust Gold on the admin Players card fixes one by hand). **S2 has no
> weekly top-up**: its challenges are free to join, so there is no ante to fall
> behind on.

### Feats system

Players unlock one feat at each of levels 3, 5, and 7, stored in `player.feats` (`PlayerFeats` type). Feats are permanent and modify YAML submission limits and/or provide passive bonuses.

Level thresholds: `[0, 100, 300, 500, 800, 1150, 1500]` XP (index = level − 1). Level 3 requires 300 XP, level 5 requires 800 XP, level 7 requires 1500 XP.

**Level 3 feats** (pick one):
- **Knowledgeable** (📚) — +1 Starting Hint, +2 Hinted Locations per YAML
- **Picky** (🚫) — +4 Excluded Locations per YAML (max 6)
- **Helpful** (📌) — +2 Priority Locations per YAML (max 4)

**Level 5 feats** (pick one):
- **Mentor** (🎓) — teammates gain 5% bonus XP; you gain 1% per extra player
- **Treasurer** (💰) — teammates gain 10% bonus Gold; you gain 3% per extra player

**Level 7 feats** (pick one):
- **Seeker** (🔍) — challenges you join have 1% reduced hint cost (stacks, min 1%)
- **Prepared** (🎒) — +1 starting inventory item per YAML

Feats with `yamlEffect` affect the YAML limits displayed in the help modal (`SectionYaml.tsx`) and screened against at attach (`yamlLimitsForPlayer`).

> **FEATS ARE RETIRED AS OF S2, AND DISPLAY-ONLY.** Nothing can select one again in
> any season: S1 is archived (so read-only) and S2 replaces the level-up reward with
> the **Advisor**. Gone with the picker: the `ProfileLightbox` selector, `PlayerHUD`'s
> `!` badge, `SectionFeats` and its help tab, `getAvailableFeatsForSlot`,
> `pendingFeatSlot`, the `feats/$slot` player `.write`, and `selectFeat` end to end
> (db → provider → context).
>
> **`feats` is therefore ADMIN-ONLY now**, by inheritance — the rule block came out
> and the field fell back to the season default. That is pinned, because live code
> still READS the field: a player who could write it could raise their own YAML caps.
>
> **What stays, and why it is not "legacy":** `calcFeatBonuses`, the two tooltip
> builders, `calcSeekerHintReduction`, `getPlayerFeatIds`, `getFeatWarnings` and
> `yamlLimitsForFeats` are each keyed off the player record, so they no-op for an S2
> player while an archived S1 panel still renders its historical multipliers — and
> `yamlLimitsForFeats` is **live in the casino table today**. A `legacyFeats.ts`
> holding it would be mislabelled, which is why that move was dropped.
> `ProfileLightbox` likewise keeps the earned-feats DISPLAY: retiring a mechanic
> should not erase the record of it.

> **The Advisor replaces it — as a SHAPE, not yet a curve.** `ADVISOR_LEVELS`
> (`gameLogic.ts`) is `[]`, so `advisorCountForLevel` returns 0 and
> `missionClaimCapacity(player)` is provably still 1 — but it now takes and uses the
> player record, so no call site changes when the curve lands.
>
> ⚠️ **It is NOT mirrored server-side, deliberately.** `functions/src/index.ts` has no
> level math at all — no `LEVEL_THRESHOLDS`, no `calcLevel` — so a true mirror meant a
> third copy of the level curve for thresholds that are still TBD.
> `MISSION_CLAIM_CAPACITY` stays a flat 1, and **`tests/lib/advisor.test.ts` FAILS the
> moment `ADVISOR_LEVELS` gains an entry** — at that instant the UI would offer a
> second table that `enlistInMission` / `claimMissionSlot` still refuse with
> `no-claims-free`. Fill the array only together with the server. The same signal is
> also meant to grant a second adventurer, so `adventurerCountForLevel` carries a note.

### Public and claimable slots

Two distinct slot types exist on tiles:

- **`publicSlots?: AdvSlot[]`** — Admin-set open slots. Anyone can play them; they are never consumed or removed.
- **`claimableSlots?: Record<string, AdvSlot[]>`** — Created when an admin kicks a player from an **in-progress** tile, or when a **player reset** removes a player who is currently on an in-progress tile. Any eligible player can claim one: the claim atomically deletes the slot entry and adds the player as a `TileAdventurer`. Keyed by Firebase push keys so individual entries are deletable.

The DB rule for `claimableSlots/$slotKey` allows any authenticated player to **delete** (claim) an existing entry but not create one. The `adventurers/$advId` validate rule uses a Firebase pre-write evaluation trick: during an atomic claim `update()`, the claimable slot still exists in `data`/`root` (pre-write state), so the rule `claimableSlots.exists()` passes even though the same update deletes it.

`AdvSlot` supports `bonusXP` and `bonusGold` for extra rewards on specific slots, and `room?: 1 | 2` for bifurcated tiles.

### Kicked and restricted players can't claim (or merc)

**`kickedPlayers/{uid}: KickRecord`** (`{ at, name? }`) on the mission or tile records a player kicked off a world **while it was in progress** — the abandonment that reopens their slots. It is never cleared, and is written by every live kick path: `adminKickMissionParticipant` (in-progress only), `adminRemoveCasinoSlot` `mode:'kick'` (the player keeps the rest of their seat but is still recorded — the kicked card is abandoned work), `adminKickAdventurer` with `convertToClaimableSlot`, and `playerReset` for in-progress tiles and missions. A forming removal writes none.

- **Claims** (`claimRefusal` in `slotHelpers.ts` — `kicked` | `restricted`): a player kicked off a world may not claim its open slots, and a **restricted** player may not claim any (a claim is extra capacity, which restriction exists to curb). **The casino finale is the one exception — a restricted player may claim there; see the finale block below, and note the rule is duplicated in `claimMissionSlot`.** Missions: `claimMissionSlot` refuses both. Tiles are a client write, so the **database rules** enforce it — the `$advId` `.validate` for joining an in-progress tile and both `claimableSlots/$slotKey` delete rules (tile and mission — the latter so a client delete can't grief) require the claimant not be in `kickedPlayers` and not `restricted`. Every claim surface (casino `OpenSlots`, map-mission `ClaimableSlots`, tile `ClaimableSlots`) shows `CLAIM_REFUSAL_TEXT` instead of a button that can only fail.
- **Mercs**: see `mercCandidateBlockers` under Mercenaries.
- Open slots created before `kickedPlayers` existed have no record, so a kick that predates it isn't caught.

### In-progress join restriction

Once a tile is **in progress**, players cannot join it as a fresh adventurer — the Archipelago game is locked in at that point. The only entry path is claiming a claimable slot. This is enforced in two places:
1. **UI**: The "JOIN THE CHALLENGE" picker is absent from the in-progress lightbox section.
2. **DB rule**: The `adventurers/$advId` validate rule rejects non-admin writes to in-progress tiles unless `claimableSlots` exists on that tile.

### Mercenaries ("mercing" a slot)

A **lighter claim**: the slot's owner (or the admin) hires another player to help play one slot. The slot stays the **owner's** in every respect — their adventurer / mission claim, their early-release clock — and the merc holds no seat, with one exception: **the status report holds the MERC to account** (see Status reports). The merc holds no seat and spends no claim or adventurer. At settle the merc takes **60% of that slot's value**, XP and gold alike; the owner keeps the other 40%. The split is one constant, `MERC_SHARE_NUM / MERC_SHARE_DEN` (3/5) in `mercLogic.ts` — a ratio rather than `0.6` so the integer math floors exactly — and the UI copy reads `MERC_SHARE_PCT`, so the two can't drift.

- **Data**: `AdvSlot.merc?: SlotMerc` (`{ playerId, playerName, since, by }`) on the slot itself, so it works for tile adventurer slots, mission slots and casino seats alike. Both status-sync paths write leaf fields, so it survives syncs.
- **Hire / remove only via `setSlotMerc`.** The owner types a Discord handle; the server resolves it against the season's `players/*/discordHandle` (`normalizeHandle`: trim, strip `@`, lowercase — mirrored in `mercLogic.ts` for the picker's live preview). **The owner may hire only onto a slot with no merc; only the admin may replace or remove one** — an owner who could shed their merc could hire help early and boot it before settle to keep the full reward. In-progress worlds only. Mission seats are already server-write-only; **tile adventurer entries are owner-writable, so `database.rules.json` pins the merc there**: a per-slot `.validate` keeps `merc/playerId` unchanged for non-admins, and because `.validate` never runs on a *deleted* node, the `$advId` `.write`/`.validate` also refuse dropping a merced slot, the slot list, or the adventurer (indices 0–9 spelled out — rules can't iterate). Pinned in `tests/rules/seasons.rules.test.ts`.
- **Hiring limits** (`mercHireBlockers`, client in `mercLogic.ts` + server mirror in `index.ts` — change both): **HARD for players, SOFT for the admin** (the callable refuses a player; for the admin it throws with `details.mercWarnings` unless `confirm: true`, and `MercControl` shows the reasons with a **Hire anyway** button). (1) **`claimed`** — a claimed slot can't be merced; tile (`claimClaimableSlot`) and non-casino mission (`claimMissionSlot`) claims now stamp `claimed: true` too (casino always did; non-casino settlement never reads it), and the tile rules forbid a non-admin clearing it. Slots claimed before that stamp carry no flag and aren't caught. (2) **`casinoLimit`** — an owner may have at most ONE merced slot per casino table. (3) **`allSlots`** — an owner may never merc every slot they hold on a world (their seat; every adventurer of theirs on a tile). The target is excluded from the "already merced" count, so replacing a merc never trips a limit. **`mercCandidateBlockers`** (same file, same mirror, same hard/soft handling) judges **who** is hired: `mercRestricted` (a restricted player can't take merc work — extra capacity again) and `mercKicked` (a player in the world's `kickedPlayers` can't merc anywhere on it — it would put them straight back into the game they abandoned). The callable checks both sets together, after resolving the handle; `MercControl` looks the world up from `gameState` for the live preview.
- **"The slot's value"** (`src/lib/mercLogic.ts`, pure; settlement is client-side so there is no server mirror):
  - **Casino** — explicit per card: 60% of the card's gold (deck-boosted for an own card, flat for a claimed one, mirroring `seatGoldSwing`) and 60% of its pot weight (`1/lockedCount`, or `claimedFraction`). `casinoTableSettlement` moves that weight from the owner's entry to the merc's under a separate key, so **total weight is unchanged** (no minting, denominator untouched) and a merc who is also seated gets two separately-floored shares. `casinoTableShares` is the merged view.
  - **Tiles / non-casino missions** pay per *player*, not per slot, so a slot is worth the owner's **feat-multiplied** base ÷ their slot count, plus that slot's own `bonusXP`/`bonusGold`. The merc gets no feat bonuses of their own. Casino XP uses the same even-share rule.
  - Every merc cut is **floored**; the remainder stays with the owner.
- **`completeMission` accumulates awards per player before writing** — player writes are absolute values, and one player can be owed from their own seat *and* a slot they merc. Mercs get gold (+XP and a `(merc)` history entry in a map season) but no claim release, Coat credit or Basic Training. The archive stamps `mission.mercPayouts` and, on casino seats, `mercOut` (card gold handed over; `net` subtracts it — the pot share already excludes the merc's weight). `awardTileRewards` pays mercs after every owner, from the updated records.
- **Kicks drop the merc** (`makeClaimEntry`, the player-reset casino path; the non-casino paths whitelist fields so never carried it) — the claimant picks their own help. A **void** kills the slot and the merc with it. A host-deny **card re-pick** carries each own card's merc forward by card uid; a card dropped takes its merc along. Admin slot editors spread slots, so edits keep it.
- **The merc may write the slot's status note** (`setSlotStatusNote` with `ownerId`), which refreshes `lastReported` for the owner exactly as the owner's own note would.
- **UI**: `MercControl` renders the `⚔ Name` tag plus hire/change/remove on every slot surface (casino landing tiles, map tile lightbox, map mission roster, admin Missions + Map slot editors — where the 🔒 lock passes `readOnly`, leaving the tag and hiding the buttons). `MercWork` on the casino landing lists the slots a player is mercing, since they hold no seat to see them by. The settle ledger shows `Hand` net of `mercOut` and a row per merc. Theme tokens: `--merc-fg/bg/border` (index.css, flipped for light themes); the casino variant reuses `--mission`.
- **Not yet**: `profiles/` credit for mercs (the triggers and `syncPlayerProfile` would have to agree), and more than one merc per slot.

### Player warnings

Players have a `warnings?: Record<string, PlayerWarning>` field (push-keyed for individual deletion). Warnings are:
- **Auto-generated** when an admin kicks a player from an in-progress tile (written atomically in the same `update()` call as the kick).
- **Manually added** by admin via the Players page in the Admin Dashboard.

The Players page shows a count badge and an inline list with AUTO/ADMIN tags, dates, per-warning delete, and a "Clear all" button.

### Player reset

`playerReset()` in `db.ts` archives the player's XP, zeroes all stats, clears inventory and feats, and trims to one adventurer. It mirrors kick behavior for any tiles the player is currently on: tile adventurer entries are removed, and a claimable slot is created for any tile that is `inprogress`. All writes are atomic in a single multi-path `update()`.

### Manual gold grants

**🪙 Adjust Gold** on each admin Players card (`adminGrantGold` in `db.ts`) hand-adjusts a balance — comping a player for a bug, or funding alpha testing. It stays a **client** write, like the other admin player actions: the `players/$playerId` rule already validates that `xp`/`gold` only move for `config/adminId`, so no callable (and no functions deploy ahead of the frontend) is involved. Two things make that safe:

- **The balance moves via `increment`, never read-then-set**, so a grant landing at the same instant as a casino ante can't clobber the debit.
- **The audit entry is written in the SAME atomic `update()`.** Manual gold is *outside* money entering the economy — exactly what the season money-in audit totals — so `goldTopUpLog` gains a second writer alongside `weeklyGoldTopUp`. Entries are tagged **`kind: 'manual'`** with an optional `reason`; `kind` is **absent on every entry the weekly job has ever written, so a missing value reads as `'weekly'`** — never default it the other way.

A **negative amount is a clawback**, clamped client-side to a zero floor (the DB rule `gold >= 0` would otherwise reject the whole update, which just looks broken). `granted` is therefore **signed** — anything rendering it must format the sign rather than hardcoding `+`. The `GoldTopUpAudit` panel (top of the admin Casino tab) splits its totals into floor top-ups vs admin grants and badges manual rows `ADMIN`.

### Guildmaster Missions

A parallel progression system independent of the tile map. Missions are stored in `game/missions/` and completed missions are moved to `game/missionsHistory/`. Three mission types are defined in `MISSION_DEFS` (`constants.ts`):

- **Basic Training** (`basic`) — one-time per player, requires a Sturdy L1 slot (250 checks; dual-copied in `MISSION_DEFS` client and server), tracked via `player.basicTrainingDone`.
- **Patrol** (`patrol`) — repeatable, no traits, earns steady gold.
- **Casino** (`casino`) — repeatable; slots are chosen via the casino mini-app card game. Reward is variable (`variableReward: true`): XP floor is 50 + gambit XP settled at deploy; GP is drawn from a shared `pot`. `casinoStats` (release %, collect %, hint cost) are rolled at deploy from the cohort's shared odds table.

Mission state machine: `forming → inprogress → complete`.

**Pooled mission claims + early reclaim.** A player's mission "claim" (the guildmaster; S2 adds an advisor) is the mission analogue of a Challenge **adventurer**, and behaves the same way: it is **released early** the moment all the player's slots on a mission reach a terminal status (`100% | Goaled | Done`), letting them take another mission while the old one is still `inprogress` (they stay a participant and still pay out at settle). Held claims live in **`player.activeMissions: Record<string, true>`** (replaces the old scalar `player.activeMission`, which is gone). Capacity is a **per-player** helper `missionClaimCapacity(player)` in `gameLogic.ts` (base 1 — guildmaster; S2's advisor level-up bonus raises it to 2 *and* grants a second adventurer, both keyed off the same signal), NOT a season constant. Functions carry a server copy `MISSION_CLAIM_CAPACITY` + `heldClaimCount()`; enlist/claim reject with `no-claims-free` when `heldClaimCount >= capacity` (a **settling** table — slots done, claim already freed — does not count).

**A `restricted` player is exempt from the whole early-release mechanism** — their claim is held to world completion instead (see Player status). The reclaim is **auto, on status sync** (mirrors the tile adventurer-free path): both the scheduled `tickSlotStatuses` mission loop and the admin **Sync** on MissionsPage null `players/{uid}/activeMissions/{missionId}` when a participant's slots go all-terminal (client path via `freeMissionClaim` in `db.ts`). The completion predicate is the shared **`slotsAllFree`** in `slotHelpers.ts` (which also backs `hasUnfinishedSlots`/`hasUnfinishedTileSlots` via `countUnfinishedSets` — the two are now thin wrappers, not parallel impls). Server-side (functions) inline a copy of the terminal check, like `deriveStatus`.

**Decay mechanic**: max slots reduce by 1 per 24h after the first participant joins — 36h for casino tables (`currentMaxSlots()` in `missionLogic.ts`). `tickGuildmasterMissions` (scheduled every 15 min) auto-deploys any forming mission where fill count has reached the decayed max. Deployment also fires immediately on enlist if full.

> **Display seats with `seatTally`, never `currentMaxSlots`.** Decay lowers the cap but never evicts a seated player, and a casino cohort keeps decaying while it waits for every seat to lock in (`shouldDeploy` also demands `allSeatsPlayed`) — so the cap legitimately slides *below* the fill count and a raw `{filled}/{currentMaxSlots}` renders the nonsense **"7/6"**. `seatTally(m, now)` floors the shown max at the fill count and returns `{ filled, max, over, label, title }`, rendering **"7/7\*"** with an explanatory tooltip. Anything indexed by max seats (seat rails, pips, `SeatGrid`) must use it too, or an occupied seat gets drawn as closed — or dropped entirely. `GMMissionCard.seats` carries the tally for card consumers. Gameplay math (deploy, `takeable`, pot split at settle) keeps using `currentMaxSlots`.

> **The admin mission board is a work queue, sorted by `compareMissionsForAdmin`.** Both columns put whatever is **waiting on the host** first, then longest-waiting first. `missionPendingAction(m, now)` is the single source of that judgement and returns at most one action: forming → `configs` (full but a seat has no usable YAML) / `deploy`; in progress → `denied` / `generate` (no room link) / `complete` (`missionReadyToComplete` — every slot Goaled/Done, **including every unclaimed `claimableSlots` entry**: an unanswered kick leaves a live Archipelago slot nobody is playing, so the room is unfinished even when every seated player is done, and settling would silently write off its reserved pot share. An entry whose slot already goaled does not block. The hint is advisory only — the host can still settle, and the card's OPEN SLOTS panel is where they wait for a claim or ⊘ release it). **`tileReadyToComplete` is the tile twin**, behind the ✓ on the admin Challenges card: the same hoisted `goaled` predicate, plus the two slot kinds a mission has no equivalent of — an ungoaled **`publicSlots`** entry blocks (it is as much a part of the Archipelago room as an adventurer's slot) and so does an unclaimed **`claimableSlots`** one (tiles store those as bare `AdvSlot[]`, not the casino `ClaimableEntry`). It replaced an inline copy over `adventurers` alone that could see neither, and which therefore kept showing ✓ after the mission rule changed. **`missionSettleBlockers` is the third reader of that same rule** — the gate behind `completeMission`'s Complete-anyway dialog, itemised (`seats` / `open`) so the copy can name what is unfinished rather than calling an unclaimed slot a participant. It deliberately does **not** reuse `hasUnfinishedSlots`, which counts a `100%` seat as finished because it reads `FREE_COMPLETED_STATUSES` — the right question for claim capacity, the wrong one for settlement. Its one divergence from the hint: an **empty cohort** is not "ready" (nothing to settle) but has no blockers, so completing it warns about nothing. It supersedes MissionCard's old ad-hoc `needsRoom` flag, which fired on **any** full forming table — including a casino one still short a config, which will *not* auto-deploy (`shouldDeploy` demands `allSeatsPlayed`). A seat owes a config (`seatOwesConfig`) when `yamlDenied === true` **or** `played !== true` — a deny deletes the stored file but deliberately leaves `played` true, so a denied seat looks locked-in and is exactly as unusable. **The exception is a pure claimant**: `claimMissionSlot` creates its participant record with `played` left unset and it stays unset forever, so testing `played` alone accuses every claimant of never submitting. They are told apart by their slots being entirely `claimed`. Because a denied file is *deleted* from Storage, `adminGetCasinoYamls` structurally cannot return it and the seat vanishes from the download list — so `CasinoYamlDownload` renders `seatsAwaitingConfig(mission)` as its own roster above that list, derived from mission state, needing no fetch and surviving a deny that empties the list entirely. **Its severity is the host's, not the players'**: `outstandingConfigsBlockRoom` keeps the roster an amber *warning* while seats are still open (the room could not be generated today regardless, so a late config costs nothing) and turns it red only once the table is full — or is already live — and those configs are the last thing between the host and a room. The DENIED / NOT SUBMITTED wording distinguishes the rows in both states, so hue only ever carries urgency. **One card is exempt: `holdPinned`.** The board sorts on data the host is mid-way through changing, and pasting a room link is the worst case — it clears `generate` *and* zeroes the Elapsed clock, so the card being worked on drops the length of the column in one frame, with the tracker id, Cheese id and Sync still to do on it. `MissionsPage` therefore pins whichever card the host last touched (capture-phase `onPointerDownCapture`/`onFocusCapture` on the card root, so no per-action wiring can fall out of step) at the index they last **saw** it at — deliberately not a re-derived key, since the key that just moved is the thing being protected against. Everything else keeps sorting around it. **The pin marker must never affect layout** — it is set from a capture-phase pointerdown, so it re-renders mid-gesture, and a marker that reflows the card (it was a pill in the card's *wrapping* flex header, which shifted the Sync button and the room links sideways) moves the control out from under the pointer between pointerdown and pointerup; the browser then fires no `click` at all, so the host's first click silently does nothing and only the second lands. It is therefore an inset box-shadow on the card — painted, never laid out — and `handleInteract` returns early when the pin would be unchanged, so an ordinary click re-renders nothing. Touching another card moves the pin; the column header's **↕ re-sort** chip drops it; a card that leaves the list drops it (a pin holds a position, it never resurrects a row). The secondary sort key is `missionClockOrigin` — the same `linkedAt ?? deployedAt ?? firstJoinAt ?? createdAt` the card's **Elapsed** readout counts from — so the list descends in the order of the number printed on each card.

`claimableSlots` on missions mirrors the tile claimable slot mechanic — created when a participant is kicked. **`slotsLocked` freezes a mission's whole in-progress record, not just its slots**: the admin 🔒 LOCK on MissionsPage also disables the room link, release, collect and the hint value. Once the room is generated those four describe a room that already EXISTS, and editing them changes only our record of it — the AP room is untouched — so a stray keystroke silently desynchronises what the players see from what we tell them. It is a guard against accident, never a permission boundary (the host can always unlock), so the controls render inert-and-dimmed rather than forbidden, and **Copy Room Text stays live** — reading was never the risk. The flag on the wire is unchanged; `MissionsPage` just reads it under a second name (`settingsLocked`) for the room fields. **A locked slot list is a read-only view of what is still outstanding**, on missions and map tiles alike (`LockedSlotRow` / `DoneTally` in `admin/LockedSlotRow.tsx`): values render as text, **Done** slots only (`isSlotDone`) are hidden, since Goaled may still owe checks and 100% still owes its goal, so the host may need to chase either; Done ones are counted as "X/Y Done" in the player's header, and seat void/kick and the merc buttons are gone, including Kick on the Challenges cards. Unlock to act on a player. Rows are skipped inside the `.map`, never pre-filtered, because the index is the stored slot index. Anything derived stays live: the tracker and Cheese ids are written solely by `handleSync` from the room link (there are no fields for them), and **Sync itself is never gated by the lock** — it is how the host gets an early read on slot statuses, and it corrects the record from the AP room rather than risking it. Entries have **two shapes**: non-casino missions write a bare `AdvSlot[]` (one entry holding all the kicked player's slots, claiming costs a mission claim), while casino tables write a richer `ClaimableEntry` — see **Casino: void vs kick** below. Every reader goes through `normalizeClaimEntry` / `claimEntries` (`slotHelpers.ts`), so legacy bare arrays keep working.

`seedInitialMissions()` in `db.ts` bootstraps the first Basic Training and Patrol cohorts; it is a no-op if missions already exist. The admin Missions page allows state transitions, slot editing, kicking, force-deploy, and slot lock.

### Activity log

Real-time event feed stored in `game/activityLog` in Firebase, automatically pruned to 25 entries by the `pruneActivityLog` Cloud Function trigger. Events are written on tile completions, in-progress state changes, tile availability changes, orb collection, item purchases, orb purchases, mission deploys, and mission completions. Each `ActivityEntry` has `id`, `timestamp`, `type` (`ActivityType`), `message`, and `icon`. The collapsible `ActivityFeed` component renders this in the UI.

### Archipelago / Cheesetracker sync

Slot statuses (`SlotStatus`: `Unstarted | In-Progress | 100% | Goaled | Done`) are synced from the Cheesetracker API for both tile adventurer/public slots and mission participant slots. Two paths write the same data: the admin **Sync** button on ChallengesPage / MapPage / MissionsPage (via `fetchCheeseDetails`), and the scheduled `tickSlotStatuses` (every 15 min, across live + draft seasons). Both call **`deriveSlotStatus`** (`archipelagoApi.ts`, mirrored server-side in `functions/src/index.ts`) — the single source of truth for status derivation.

Two timestamps are stamped on **every** synced slot (ms epoch, or null): **`lastActivity`** and **`lastChecked`**. A third, **`lastReported`**, is written by the player rather than the sync. Their weights are the crux and easy to invert:

- **`lastActivity`** (Cheese `last_activity`) — **STRONG**: server-verified activity from the Archipelago server; the real "is actually playing / making progress" signal.
- **`lastChecked`** (Cheese `last_checked`) — **WEAK**: a manual self-report by the player (e.g. vouching they're stuck); may be inaccurate.
- **`lastReported`** (not from Cheese) — **WEAK**: stamped by `setSlotStatusNote` when the player saves a note on the slot. Weighted **identically to `lastChecked`** (see Slot status notes).

Both sync paths write **leaf fields** (`slots/{i}/status`, `/lastChecked`, `/lastActivity`, `/name`), so a slot's `note` and `lastReported` survive a status sync untouched. Two writers *do* replace the array wholesale and drop notes: `resubmitCasinoYaml`'s card re-pick (correct — the cards changed, so the notes no longer describe anything) and `adminSetParticipantSlots`.

**`{NUMBER}` slot names.** A player may end a slot name with `{NUMBER}` so the room still generates through a name collision — Archipelago expands the token to nothing for the first such slot and to a digit for each one after (`jam_minit`, then `jam_minit2`). The stored name keeps the token, so it matches nothing on the tracker. Every sync path resolves it through **`resolveNumberedSlotName`** (`archipelagoApi.ts`, mirrored server-side in `tickSlotStatuses`) and **adopts the generated name permanently** — the client paths write it via `adminUpdate{Adv,Public,Participant}SlotName`, the tick folds it into its `updates` batch. Resolution is deliberately **only for the unambiguous case**: exactly one room name matching the base (bare or AP-numbered). Two or more real candidates return null, keep the token, and surface in the admin mismatch list — with two genuine `jam_minit` slots nothing in the name says whose is whose, so that mapping stays a manual call.

A Cheese game row also carries `checks_done` / `checks_total` (summed per room for
**Room pace**, below), and several fields we deliberately do not read:
`progression_status` (see the BK note), `completion_status`,
`availability_status`, `notes`, `user_is_away`, `effective_discord_user_id`.

> **BK is handled by the TIMERS, not by a status field — do not start reading
> `progression_status`.** Setting BK / Soft BK on Cheesetracker, or pressing its
> **Still BK** button, refreshes `last_checked`; making real progress refreshes
> `last_activity`. So the two signals we already read draw exactly the line that
> matters, and the **player contract is a repeated act of attention**: a BK player
> is expected to look at their slot every 2–3 days, confirm it is still BK, and
> refresh the timer — either with Cheese's button (→ `last_checked`) or by updating
> their note here (→ `lastReported`, via `setSlotStatusNote`). That cadence is
> `PROBLEM_STALE_HOURS` (72h); the two are the same number by design.
>
> `progression_status` is a **label**, and the problem is that it is *enduring but
> not self-correcting*. A player can set it back to `unblocked` and some do — but
> clearing it is an unrewarded chore, so many simply don't, and even a diligent
> player may deliberately leave it set while they go make a concerted effort to BK
> the slot again. The decay is **one-directional**: BK gets set promptly because it
> is useful to the player, and cleared late or never. That is worse than a field
> that never changes, because a stale `bk` is indistinguishable from a current one —
> the label cannot tell us which it is, and neither can we.
>
> So honouring it would replace a recurring check-in with a declaration that lasts
> as long as the player leaves it sitting there, and would silently retire the
> `stalled` problem for anyone flagged BK — including everyone who has long since
> been unblocked. The label is not the proof of life; refreshing the timer is.
>
> The backstop for a room where everyone is diligently self-reporting BK and
> nothing is actually moving is **Room pace** (below), which reads neither timer.

**`deriveSlotStatus` gates `In-Progress` on `last_activity` being present — NOT on `checks_done`** (`collect` mechanics inflate a slot's check count without the player ever launching the game) and **not on `last_checked`** (the weak signal). Terminal states (Done/Goaled/100%) still win. **Any change to derivation or the strong/weak roles must be made in both `archipelagoApi.ts` and the server `deriveStatus`.** `parseCheeseTs` (`archipelagoApi.ts`) normalizes ISO → ms.

### Status reports

Admin **Report** tab (`StatusReportPage.tsx`) surfaces in-progress missions and challenges that need attention, with all logic in the pure/tested **`statusReport.ts`**. `computeStatusReport` classifies each owned slot into **Problem** (red) or **Warning** (yellow), buckets each world as **Active** / **Too Early** (<48h elapsed) / **Recently Reported** (`lastReportAt` <24h). Elapsed clock origin mirrors the mission card: `linkedAt ?? deployedAt ?? firstJoinAt ?? createdAt` (tiles: `linkedAt` only, stamped on first room-link set). Slot thresholds are exported constants (`PROBLEM_STALE_HOURS`, `WARN_NO_ACTIVITY_HOURS`, `WARN_ALL_STALE_HOURS`); a **missing timestamp is "unknown", never "stale"** (`stale()` returns false on null — this prevents false "no activity in never" flags).

> **`100%` is a THIRD state, not a synonym for done — the two last-player warnings put it on opposite sides.** A slot at `100%` has every check but no goal, so `statusReport.ts` keeps two predicates and neither may be collapsed into the other (or into `FREE_COMPLETED_STATUSES`, which counts `100%` as complete only because it releases the player's *claim*): **`seeking`** = `Unstarted | In-Progress` (still finding checks; a 100% player is **not** seeking) and **`ungoaled`** = those plus `100%` (world can't close; a 100% player **is** ungoaled). From them: **`lastPlayer`** — no other player ungoaled, i.e. everyone else goaled (fires on `In-Progress` *and* `100%`, so a lone 100% player no longer makes the whole world vanish from the report); **`lastChecker`** — no other player seeking but ≥1 ungoaled, i.e. the others sit at 100% and are most likely blocked on an item only this player can still send. The two are mutually exclusive by construction. `100%` deliberately trips **no** time-based flag (`stalled` / `noActivity144` / `allIdle60` stay `In-Progress`-only) — a player with every check has nothing to nag about.

> **A `100%` slot deliberately does NOT satisfy the ready-to-complete ✓** (`Done || Goaled` only — `ChallengesPage.tsx` / `MissionsPage.tsx`). This is intended, not an oversight: the point is to **poke the last player into goaling officially**, and admin retains the manual close for when they genuinely can't (a bugged game). It is also why `lastPlayer` / `lastChecker` matter — an open world that nobody is chasing withholds rewards from the players who already finished, so the report exists to keep it from being forgotten. Do **not** "fix" this by adding `100%` to the ✓ predicate.

Running an **official report** (`runOfficialStatusReport` in `db.ts`) does one atomic update: +1 `statusIncidents[playerId]` on each Problem world (per-report, per-world), resets `lastReportAt = report.ts` on Problem worlds, stores the snapshot to `seasons/{id}/statusReports/{key}`, and prunes to the newest 10. `buildOfficialReport` + `renderProblemsMarkdown` / `renderWarningsMarkdown` produce the two copy-paste blocks (player-facing Problems; admin-facing Warnings). Marking a Warning world **handled** (`markStatusWarningHandled`) resets its timer to the report's `ts` but **never moves a newer `lastReportAt` backward**. At world completion, players with ≥5 `statusIncidents` get an auto `PlayerWarning` (`incidentWarningUpdates`, called by `onTileComplete` / `onMissionComplete`). It walks the counts, not the seats, because a merc holds no seat; so **any no-fault removal must null the player's count itself**.

**A merced slot is reported against its merc** (`playedBy` in `statusReport.ts`): they get the ping and the `statusIncident`, and the last-player checks compare by them. The owner is never charged, and is pinged too only once *that slot* reaches the ⛔ escalation tier (`ESCALATE_PROBLEM_HOURS`), since it may need taking back or re-mercing. That is `mercFor[].escalated` on the stored row, judged per slot so a merc's own dead slot never pings someone else's owner. Excusing the merc drops the owner's line with theirs. **A merc's clock starts at hire** (`quietSince`): earlier silence is not theirs, and an Unstarted slot gets `TOO_EARLY_HOURS` from hire before it counts. The casino idle badge uses the same floor and addresses the merc.

Warning items carry **`slots`** — the names of the slots that actually tripped each code. Player-specific codes list that player's slots; the world-general `allIdle60` lists every idle slot across players. `warnItemText(it, wrap?)` takes a name decorator: identity for the on-screen list, `codeSpan` for the markdown block (so backticks aren't rendered literally in the UI).

> **`allIdle60` is a persisted wire value, not a threshold.** `WARN_ALL_STALE_HOURS` moved 60h → 72h (alongside `PROBLEM_STALE_HOURS`) but the code string stays `allIdle60`, because stored reports in `statusReports/` still carry it. The rendered text reads the constant, so the line says "72 hours" while the key says 60. Do not rename it.

**Excused problems.** Some players explain themselves in Discord — evidence the trackers structurally cannot see — so an admin can **excuse** a player's Problems on one world, which drops them from the player-facing ping and costs them no `statusIncident`. The unit is one player on one world (`excuseKey(kind, id, playerId)`), and it works from both sides of a run:

- **Before** — the live candidate card's `excuse` toggle builds an `ExcuseMap` (key → optional reason) passed as `buildOfficialReport`'s 4th arg. Excused players are still written into the snapshot (audit trail) carrying `excused` / `excusedReason` / `excusedAt` / `excusedBy`, but `runOfficialStatusReport` skips their increment. **Presence of the key IS the excuse** — an empty reason still counts, so test with `in`/`hasOwnProperty`, never truthiness.
- **After** — `excuseStatusProblem` on a stored report marks the snapshot row and **refunds** the incident. The refund is read-then-write, **not `increment(-1)`**: a player excused pre-run was never charged, and a blind decrement would go negative and mask a later real incident from the ≥5 auto-warning.

### Room pace (room health)

Every threshold in the status report above judges a **player**. This one judges the
**room**: ten players can each look clean on the slot checks while the world as a
whole crawls, and that is the case nothing else can see. It is scored from
`checks_done` / `checks_total` — two integers Cheesetracker has always returned in
the payload both sync paths already fetch, and which `deriveSlotStatus` used only
for its `100%` test and then discarded.

- **`tickSlotStatuses` is the ONLY writer.** It already holds the games for every
  in-progress room, so it sums them into `roomProgress/{msEpoch}: {done, total}` on
  the mission (or `roomProgress` / `roomProgress2` on a tile, mirroring
  `cheese`/`cheese2` — a bifurcated tile is two Archipelago rooms and therefore two
  readings). Spacing `ROOM_SAMPLE_MIN_HOURS` (6h), retention
  `ROOM_SAMPLE_RETENTION_HOURS` (14d); the constants live in `statusReport.ts` and
  are **mirrored in the tick** the way `deriveStatus` is. The admin **Sync** buttons
  deliberately do NOT sample — one writer on a fixed cadence is the point, and the
  tick covers live + draft seasons every 15 minutes regardless of who is looking.
- **Store the raw pair, never a percentage.** `checks_total` MOVES: a slot that has
  not connected reports 0 locations and adds its whole count on first connect, and a
  voided card sits in the denominator forever. A stored percentage cannot tell
  "nobody played" from "the room grew", which would have the report accuse a world
  that just gained a player. For the same reason `roomHealth` divides the delta by
  the **current** total, not the baseline's.
- **The verdict is a RATE, not a raw delta**, because official runs are ad hoc:
  `ratePct = deltaPct × (ROOM_WINDOW_HOURS / actual span)`. Caution under
  `ROOM_CAUTION_PCT` (3%) per window, danger under `ROOM_DANGER_PCT` (1.5%) — at
  which pace a mid-game room needs 2+ months. `ROOM_WINDOW_HOURS` **reuses
  `PROBLEM_STALE_HOURS`** rather than declaring its own 72, exactly as the idle
  badge does: that constant already is the check-in cadence and two copies would
  drift. Normalisation only ever scales a LONGER span down (a sampling gap); a span
  shorter than the window has no baseline and returns **null — unknown, never 0%**,
  per `stale()`'s rule. A room with every check found is never flagged.
- **A world with no player findings still gets a card** when its room is off the
  pace — `computeStatusReport`'s `if (playersList.length === 0) continue` now also
  tests the room tier, and dropping that is what would make the whole reading
  useless.
- **It never charges a `statusIncident` and never reaches the player-facing
  Problems block.** The room's pace is nobody's individual fault. It is a
  world-general **warning** item (`roomCaution` / `roomDanger`, carrying no
  `playerId` and no `slots`), sorted to the head of its world's item list. Like
  `allIdle60` these are **persisted wire values — never rename one**, and the
  rendered text reads the threshold constants so wording cannot drift from what
  fired. The item carries a pre-rendered **`detail`** because samples are pruned at
  14 days while reports are kept for 10 runs — recomputing it later is impossible.
- `detail` leads with the absolute counts on purpose. A room funnelled down to a
  few checks ping-ponging between two players flags forever and the flag is
  *correct*, but `+11 of 46 remaining` triages in one glance where a bare `0.9%`
  would send the host into the room to learn it was fine.
- `archivedMission` **strips `roomProgress`** — live telemetry, not part of the
  settled record.

### The room peek (admin Report / Missions / Challenges)

Clicking a world's name on a report card — or the **🔍** beside the room links on an
in-progress card on the admin **Missions** or **Challenges** tab — expands `RoomPeek`
([src/components/admin/statusReportPage/RoomPeek.tsx](src/components/admin/statusReportPage/RoomPeek.tsx)):
the room's pace chart plus one row per slot — handle, slot name, game, status,
progress, daily movement, all three timers, the player's note, every finding that
fired, and the world's open slots. It exists so judging a flagged world stops
requiring a round trip to Cheesetracker.

- **Per-slot history lives in top-level `roomTelemetry/`, NOT under `seasons/`.**
  `subscribeToGame` does `onValue` on the whole season node, so anything added
  there is streamed to **every player**. Room totals (~35 KB) stay inline because
  every card's badge needs them; per-slot detail is ~7× that to serve one admin
  page reading one world at a time, so it is fetched on demand by
  `fetchRoomTelemetry`. Shape:
  `roomTelemetry/{seasonId}/missions/{missionId}/{ts}/{apSlotKey}: {d, t}` and
  `…/tiles/{coord}/{roomNum}/{ts}/{apSlotKey}`. Rules: **admin read, nobody
  writes** (the tick is Admin SDK), pinned in `tests/rules/seasons.rules.test.ts`.
  > ⚠️ **The tick must never `.get()` the whole `roomTelemetry/{seasonId}` tree.**
  > It did, once per run, to learn the timestamp keys — and since only a LIVE room
  > is ever pruned, settled rooms piled up in it: 1.33 MB a tick, ~4 GB a month,
  > the largest download in the project and what pushed RTDB past the free tier.
  > `sampleSlotProgress` now reads one room by key query (`limitToLast(1)` for
  > spacing, `endAt(cutoff)` for pruning, only when it writes), and
  > `onMissionComplete` / `onTileComplete` delete a finished room's subtree.
- **Keys go through `apSlotKey`, never a bare `encodeURIComponent`** — the same
  dot trap that cost `profiles/` a season of writes, and slot names are as
  arbitrary as game names ("Dr. Mario"). It is **mirrored** in
  `src/lib/slotHelpers.ts` and `functions/src/profileKeys.ts`, and unlike
  `gameKey` it does **not** normalize whitespace: the client re-encodes the
  `slot.name` it holds to find the series, so the two must agree byte for byte.
  Encode-only — nothing ever decodes it. `tests/lib/profileKeys.test.ts` pins that
  the two copies are identical.
- **A day with no sample inside it is a GAP, not a zero.** `roomDailySeries` /
  `slotDailySeries` require a sample *within* the day as well as one before it;
  carrying the last known value forward would draw a stopped tick — or a room that
  went all-Done and is no longer polled — as a confident run of zeroes. Today is a
  gap until its first tick lands. Same instinct as `stale()`.
- **The peek shows every code that fired; the report still collapses to one.**
  `worldSlotReport` keeps the whole finding, where `classifySlot` lets a problem
  outrank a warning — so `lastChecker` ("the others are at 100% and may be waiting
  on this player") never reaches a ping even when it is the most useful line on
  the row. It also keeps **clean and public slots**, which `playersFrom` drops
  because nobody can be pinged about them.
- **One scope, not two.** `missionScope` / `tileScope` build the slot set that both
  `computeStatusReport` and `worldSlotReport` judge over. `allIdle60` and the two
  last-player warnings compare a slot against every *other* slot in that list, so a
  second construction that differed even slightly would silently change verdicts. A
  bifurcated tile is deliberately ONE scope spanning both rooms; `ScopedSlot.room`
  is display-only, for the peek's grouping.
- A slot whose `{NUMBER}` never resolved matches no series and renders **"no
  tracker match"** — its stored name is not the one the room generated, and showing
  someone else's numbers would be worse than showing none. That message is one of
  **four** (`TelemetryState`): an in-flight fetch, a rejected one, and a tree with
  no samples for this room each say so in their own words. Only the last of the
  four blames the slot, and saying it while the tree is merely empty sends the host
  hunting a bug that isn't there.
- **The toggle is a real `<button>` with `aria-expanded`** on all three surfaces,
  not a clickable span. On Missions it passes **`showOpenSlots={false}`**: that card
  already carries its own OPEN SLOTS panel with the ⊘ release control this
  read-only one lacks, and two headers on one card is noise. Challenges needs no
  such flag — the open-slots block is mission-only.
- **Every row renders all five grid cells, empty ones included.** `.sr-peek-row` is
  a CSS **grid** with fixed tracks: `flex-grow` distributes only the LEFTOVER
  space, so a row whose identity text was shorter put its timers somewhere else
  entirely, and a row that skipped the bars/delta cells knocked the rest out of
  line. **Never dim a whole row with `opacity`** either — finished slots were at
  `0.62`, which multiplies against tokens already near the 4.5:1 floor and made a
  settling table unreadable. De-emphasis is the rail and a muted handle; rank
  already sorts them last.

`renderProblemsMarkdown` filters excused players out and drops a world heading left with nobody to ping. A world where *everyone* was excused sent no ping at all, so `runOfficialStatusReport` also leaves its `lastReportAt` alone (`hasUnexcusedProblem`) — it stays visible in **Active** instead of hiding under **Recently Reported** for 24h. Warnings are never excusable; they count against nobody.

### Slot status notes + idle badges

Players can leave a note on **one slot** explaining where that game stands, and see on the casino landing when a slot of theirs has gone quiet. Casino landing only — the map shell keeps its per-adventurer `AdvNoteEditor`.

- **Two different notes exist.** `GMParticipant.statusNote` is **seat-wide** (`setMissionParticipantStatusNote`); `AdvSlot.note` is **per-slot** (`setSlotStatusNote`). A five-card seat could never say which game a seat-wide note meant, which is why the second exists. Both are kept.
- **Saving stamps `lastReported` in the SAME update** as the text. **Clearing the note deliberately leaves `lastReported` alone** — the player did report; deleting the words does not un-ring that bell.
- **Badges** (`slotIdleTier` in `statusReport.ts`, rendered by `IdleBadge`/`SlotNote` in `PhasePanel.tsx`): caution at `SLOT_CAUTION_HOURS` (48), alert at **`PROBLEM_STALE_HOURS`** — reused, *not* a second 72, so the red badge always means "you are on the host's next report" and the two can never drift.
- **Suppressed for `FREE_COMPLETED_STATUSES`** (100% / Goaled / Done). Note the **deliberate divergence**: `statusReport` keeps `100%` in scope on purpose (its header forbids unifying with that set), so a 100% slot can raise a `lastPlayer` warning while showing no badge. The badge nudges the player; it does not mirror the report.
- **Unstarted slots badge from the room link.** With no stamps at all the clock falls back to `mission.linkedAt` and `fromRoom` flips the copy to *"Not started — Nh since the room went up"* (saying "since last activity" about a slot that never had any is a lie). No link ⇒ no badge — there was nothing to start. This is the **one** departure from `stale()`'s unknown-is-never-stale rule; `stale()` itself is untouched.
- Badges render on **every** slot a board draws — your own, the rest of your table, and other tables opened through the `TableSlotsBoard` peek. A stalled table is the room's problem, so seeing whose slot holds it up is the point. The **copy is owner-aware**: the actionable half (*"Please play this slot or report on your status"*) is an instruction to the holder, so it appears only on your own; someone else's reads *"Tamsin — 78h since last activity."* Note *buttons* are likewise visible to everyone; your own note renders open, others' collapse behind the button.
- **`--caution` is the only new colour**, defined per theme in `casino/themes.css` (`--alert` is an alias of that theme's `--neg`, set in `.rl-root`). It is **orange, not amber, in every theme** — amber *is* gold here, so an amber badge reads as decoration. Dark themes follow one rule off `--neg`; the four light themes are hand-picked because that rule inverts. **Lapis is both light and CB-safe, so its caution sits *below* its alert** — see the themes.css header before "fixing" it.

### Player customization

- **Name color**: 12 color options (`NAME_COLORS` in `constants.ts`). Requires owning the "Coat of Many Colors" item. Stored as `player.nameColor`.
- **Adventurer renaming**: Players can rename adventurers (12-char limit per name part) via `ProfileLightbox`.
- **XP history**: `player.xpHistory` archives XP totals from prior campaigns.

### Environment

All Firebase config is in `.env` as `VITE_FIREBASE_*` variables. The app degrades gracefully if `.env` is missing (`firebaseReady` guard in `config.ts`).

### Casino subsystem

A separate mini-app (`casino/table.html`) where players select their Guildmaster Mission game slots by playing card games. It is a standalone Vite entry point that shares Firebase auth and the same RTDB mission state but has its own CSS theming (`themes.css`, `cards.css`, `play.css`).

> **The table link MUST carry `?seasonId=`.** The mini-app has no `SeasonProvider`, so the URL is the only way it learns its season; without the param it falls back to `config/activeSeasonId` and looks for the mission in the wrong season, reporting "Mission not found or unavailable." All three link builders pass it: `PhasePanel.tableHref`, `GuildmasterMissions.CasinoTableLink`, and the admin 🎰 link on `MissionsPage` (which is how the host opens a table to use the seat-card reveal below).

> **`lockCasinoResult` takes `keepUids` — the cards to COMMIT, not discards.** `selectCommitted` reads a missing/null `keepUids` as "commit the whole hand", so a wrong-shaped payload doesn't error, it silently overpays the seat.

> **`DeckCard.uid` is a per-deck INDEX, not a globally unique id** — `buildDeck` numbers it 0..N by position, fresh on every call. Hold 'Em is the only game whose pool spans **two** `buildDeck()` calls (the seat's hole deck + `drawCommunity`'s), so its halves would share a uid space. That is not cosmetic: uid is the selection protocol (`selectedUids` / `keepUids`) **and** the React key, so one uid meaning two cards makes `holdemPlayOn`'s `byUid` Map silently drop a card and makes one tap count as two commits (the commit button sticks at "Drop 1 to commit" with no way back to five). Community cards are therefore namespaced by **`COMMUNITY_UID_BASE`** at draw time. Tables dealt before that can still hold a collision, so **every** assembly of a Hold 'Em pool — the reveal, `holdemPlayOn`, `resubmitCasinoYaml` — goes through **`holdemPool(hole, community)`**, which de-duplicates on read (hole card keeps its uid; the community card moves). It is pure and deterministic so client and server resolve a tapped uid to the same card. Mirrored in `functions/src/casinoEngine.ts`.

> **The Hold 'Em play-on selection is RE-PICKABLE, and free.** The play-on buys the sitting, not one particular five, so a seat may swap which five of its seven it commits until it **locks in** — after which `resubmitCasinoYaml` owns card changes (forming self-tweak, or a host deny once live). `holdemPlayOn` charges and cuts the pot only on the **first** call (`rePick = seat.playedOn === true`); `mustCasinoSeat` already bounds it to a `forming` table and an unlocked seat. It re-reads the persisted **`hole`** rather than `seat.hand`, since a re-pick's `hand` has already been narrowed to the previous five. Client entry is "← Change my five" on the gambit step (`canRePick` / `startRePick`), and `rePicking` is what stops the derive effect pushing the seat forward while it sits on the reveal with `playedOn` already true.

> **Nothing that can throw may sit between a committed play-on and the phase advance.** `holdemPlayOn` debits and commits the moment it returns, so `doPlayOn` sets the phase immediately and leaves the gambit draw to the (idempotent) recovery effect. It used to `await dealGambit()` first: one failed draw left the seat on the reveal with its hand already narrowed to the five it just committed, every card captioned as a hole card, facing a play-on the server would now reject and a fold that would forfeit the ante — and `holdplay` being in `LOCAL_PHASES` meant the derive effect's early return never rescued it. That early return is now preceded by an un-stick branch for exactly this state.

**Phase flow** (backend-owned; `CasinoTable.tsx` mirrors mission state into it): `deckselect → ante → play | (holdwait → holdplay) → gambit → manifest → locked → deployed`, with `folded` off `play`/`holdplay`. The game is pinned per-table in `mission.casinoGame` (no in-table game choice). A `resubmitting` flag reuses the `manifest` phase for post-lock config edits (see below).

Two card games are offered:
- **Poker** — player commits cards; reward = sum of committed card values (no combo multiplier).
- **Blackjack** — player draws until 6 cards, must drop one to lock; reward = sum of remaining card values.

After locking a hand, the player is dealt **gambit cards** that shift shared `casinoStats` (release %, collect %, hint cost) for the entire mission cohort. Bonus gambits cost gold; penalty gambits add XP and pot to the mission.

> **A gambit leaves with its seat.** `casinoStats` is a running total, but the server treats it as derived: `liveCasinoStats` replays `casinoOpenStats` + the `casinoLog` gambit entries of seats **still seated, from their current sitting** (`ts >= joinedAt` — a re-sat player's old gambit doesn't count, and a skipped gambit logs nothing). Stand-down and forming void/kick apply `revertSeatGambitUpdates` (re-derived odds, pot minus that gambit's `potAdd`; the player's own gold is untouched, like the forfeited ante); `playCasinoGambit` builds on the re-derived odds; `deployMission` re-derives once more before rolling. Live tables are untouched — their odds are already rolled into the room.

Locked cards are converted to mission `AdvSlot`s via `cardsToSlots()` (`casinoSlots.ts`): each card becomes a slot with blank `name`/`game` and the card's genre + gold value stamped into `details` (format: `"Genre · Ng"`).

**Config (YAML) submission workflow** — the manifest phase is the submission, gated end-to-end:
- **Required to lock in.** The `manifest` phase collects a game per committed card AND an attached Archipelago `.yaml` (uploaded owner-scoped to Storage). `lockCasinoResult` independently verifies both server-side.
- **Player resubmit** (`resubmitCasinoYaml`): reopens the `manifest` view seeded from the seat's `lockedCards` + slots, so the player can reorder games (↑/↓) or attach a new file. Allowed while **forming** (self-tweak) or whenever **denied** (even in-progress). Re-stamps only game/name onto existing slots.
- **Card re-selection on resubmit** (`resubmitCasinoYaml` with `keepUids`): a locked player can also change *which* cards they commit (← Change cards → the `play` phase, no reroll/hit/fold) — while **forming** (self-tweak), or once **in progress** *only* on a host **deny**, since a denied player rebuilding their config may be unable to source a game for a card. The gambit is never re-openable. This is why `lockCasinoResult` **keeps the dealt hand** (clears only the draw deck) — the preserved hand is the re-selection pool. Hold 'Em's pool is a persisted `hole` secret (play-on overwrites `hand`) + the public `community`. The server recomputes `goldSwing`/`lockedCards`/`slots` from the new selection.
- **The re-selection pool outlives deploy.** `deployMission` clears only `deck` (no reroll/hit/redraw once live) and deliberately **keeps** `hand`/`hole` so the denied-in-progress path above has something to re-select from. The pool is purged at settlement by `onMissionComplete`, which drops `seasonSecrets/{seasonId}/missions/{missionId}` wholesale — client code *cannot* do this (every secret leaf is `.write: false`), so that purge is the only thing standing between a finished table and orphaned hands.
- **Host deny** (`adminDenyCasinoYaml`): ⛔ in the admin Casino tab. Deletes the stored file and sets `participant.yamlDenied` (+ optional reason). The landing surfaces a resubmit notice; a badge marks the seat in admin.
- **Leave invalidates**: `deleteSeatYaml` runs on stand-down / kick / deny; `clearSeatSecrets` nulls the seat's secret hand/deck/hole on those same paths (an orphaned secret would otherwise block re-sitting with *"Finish or fold your current hand first"*).
- **Admin download** (`adminGetCasinoYamls`, admin-only callable via Admin SDK): per-seat `.yaml` and a `.zip` of all seats (via `fflate`) — deliberately never a single combined file.
- **Config screening** (`src/lib/apYaml.ts`) runs in the player's browser at attach and again in the host's browser on download, from the file text alone — nothing is persisted, so a re-screen always reflects the file as it stands. Four checks, and the difference between them is the whole point:
  - **`checkProgressionBalancing`** can BLOCK. `reject` (>75 / `extreme`) clears `canSubmit`; `warn` (51–75) is a notice.
  - **`checkBlanketTargets`** BLOCKS unconditionally — it has no `warn` level and no exception path, because there is nothing in a loophole for a host to waive. AP ships two universal groups (the item group `Everything`, the location group `Everywhere`), so one entry naming one of them takes the whole world: `start_hints: [Everything]` hints *every* item, `priority_locations: [Everywhere]` prioritizes *every* location, and `start_inventory: {Everything: 1}` simply hands over the game. Each costs a single entry against the caps while reaching every member those caps exist to count — a loophole, not an overage. **All five capped settings are screened.** Two of them are counter-intuitive and both belong: `exclude_locations`' blanket form is self-inflicted (`TILE_TRAITS` hands out all-excluded as the `stunning` *penalty*, as it hands out all-prioritised as `taunt`) but "at most 2 excluded locations" is a NUMBER and naming the group walked around the number — a host's exception is granted against the count, never against the intent, so whether an entry helps or hurts its author does not enter into it; and `start_inventory` IS caught by `checkYamlLimits` (base cap 0, so any entry is over) yet only as *"asks for 1, allowed 0"* — an advisory overage of the kind hosts waive routinely, and a wild understatement of the ask, which is why the hard block has to be separate. Both group names are screened under every option (a misfiled group asks the same thing), case- and whitespace-insensitively — a group's membership is known only to the APworld, so the **name is all we can ever read** (the same reason `START_HINT_ITEM_CAP` stays unenforceable), and an item genuinely called "Everything" is exactly what this forbids naming. Findings are ordered, labelled and badged as `LIMIT_OPTIONS` are, so `⛔ Excluded Everywhere` and `⚠ Excluded 6/2` name one setting the same way; `yamlKeys` is likewise a **list** so `start_inventory` + `start_inventory_from_pool` stay one option (two entries would emit two identically-labelled findings), and each option carries the **`verb`** it performs on what it names, without which the exclusion, priority and inventory findings all read as hints. Like the PB block it is client-side screening in both browsers, with **no server mirror** — `lockCasinoResult` verifies that a config exists, never what is in it. Its one divergence from `checkYamlLimits`: option **sites are not alternatives** — a root default, a game section, and either spelling of the inventory key are each a blanket target the config asks for, and whichever survives the roll is one too many.
  - **`checkBannedGames`** BLOCKS unconditionally: `Keymaster's Keep` and any game starting `Manual_` (case-insensitive), including as one viable option of a weighted `game:`. No exception path — the host adds one to a room directly rather than through a player's submission. Badged `⛔ KMK` / `⛔ Manual` on the host's list.
  - **`checkYamlLimits`** screens the five capped settings (starting inventory items, priority locations, excluded locations, starting hints, starting hint locations) and **has no hard cap and no `reject` severity — do not add one.** The host grants exceptions per player routinely, so an over-cap config must stay submittable; the player is warned in the attach box and the seat is badged for the host on download (`summarizeLimitFindings` collapses it to one row per setting). Both sides are advisory and say so in their copy.
  - **Caps are per-player, passed in, never baked in.** `BASE_YAML_LIMITS` (`constants.ts`) is the base; `yamlLimitsForFeats` / `yamlLimitsForPlayer` (`gameLogic.ts`) add the feat bonuses — the one place `FeatDef.yamlEffect` becomes numbers. Screening a Picky player's six exclusions against the base 2 would cry wolf on a legal config, so the casino table subscribes to `players/{uid}/feats` (a casino table can run inside a **map** season) and the admin list reads `gameState.players[uid]`. **The same values render the rules text** in `help/SectionYaml.tsx` and `casino/YamlRulesLightbox.tsx`, so what a player is told and what they are warned about cannot drift.
  - `forEachWorld` / `optionSites` are shared by both checks: an option is read at the document root **and** in each nested game section, and the sites are alternatives, not additions — PB takes the worst severity, the caps take the highest single site (summing would double-count a weighted `game:`'s several sections).
- **`NEW` / `OLD` badges on the download list** (`gameNoveltyInYaml(text, sourcedGameLists(missions, thisMissionId))`, `missionLogic.ts`): flag the APworlds a seat's config still costs the host. **NEW** = never downloaded for any other room; **OLD** = downloaded, but under an earlier APworld list, so it may have been updated since; a game already fetched under the **current** list shows nothing. The corpus is missions that have actually been generated: `state: 'complete'` (so all of `missionsHistory`, which `archivedMission` stamps complete) plus `inprogress` **with a room link** (`hasSourcedGames` → `!awaitingRoom`) — a forming table's games are still hypothetical. The current table is excluded by id, so two seats on it asking for the same unfamiliar game are both flagged. Titles fold on case + whitespace only (`gameTitleKey`, the same fold StatsPage uses — `slot.game` is lifted verbatim from `game:` and AP demands an exact APworld match). A weighted `game:` contributes each viable candidate, suffixed `(?)`. **Scope is the active season**: `gameState` holds one season, so a game last downloaded in a prior season still reads as new.

> **Host view — seeing what a seat DIDN'T commit** (`adminGetCasinoHands`): committed cards are already public (`lockedCards`), but the rest of a seat's pool is not, and that half is what answers "if I deny this config, what else could they pick?". The pool lives in `seasonSecrets/`, which is **owner-read only with no admin exception** (a read grant there cascades to every seat's hand), so the admin reads it through this callable — assembling the pool exactly as the table does: Hold 'Em = persisted `hole` + public `community` through `holdemPool()`, every other game = the retained `hand`. It is surfaced in the **table mini-app**, not the admin tab: the 🎰 link opens the table, and a **Host** bar above the seat rail toggles each seat's cards inline (committed marked, the rest dimmed). A **claimed** card came off another player's deck — a different uid namespace — so it is identified by its index-aligned slot's `claimed` flag, **never by uid**, which can coincide across the two. Secrets are purged at settle, so a settled table reports committed cards only (`poolKnown: false`).

#### APworld lists (Drago's sheet)

The sheet naming the APworlds we run by default is republished periodically, each time marking some games new and others **updated** — so "we already have it" is not the same answer as "we have the build the current sheet wants". `src/lib/apLists.ts` models this as **eras**: `AP_LISTS` is an ordered registry of `{ id, label, from }` where `from` is the moment **we adopted** that sheet (not when it was published — rooms generated before the switch came off the old one). `sourcedGameLists` maps each downloaded game to the **newest** era it was fetched in, dating each mission by `sourcedAt` = `linkedAt ?? deployedAt ?? createdAt` (generating the room *is* the download; `firstJoinAt` is deliberately excluded — joining a forming table downloads nothing). One re-download under the current sheet clears a game for every later config.

> **Ratchet forward by APPENDING one entry** to `AP_LISTS` with the date we switched. Nothing else changes: every game whose newest download predates it flips from silent to `OLD` on its own. **Never edit or remove a past entry** — the eras are derived from timestamps, not stored on missions (which is what makes pre-registry missions classify as `pre` with no migration), so rewriting an entry rewrites the history the badges are read from. A missing/unknown mission date resolves to the earliest era, i.e. "assume old, re-check it" — never to the current one.

> **Never shorten a casino seat with `adminSetParticipantSlots`.** A casino seat is three fields that must agree: `slots`, the index-aligned `lockedCards` (the only surviving record of each card's gold value), and `goldSwing` (the stored number settlement pays — it is *not* re-derived from slots; `handStakeFromSlots` is a display fallback only). Dropping a slot through the generic row editor leaves the seat over-paying and mis-maps games to cards on the player's next resubmit. The admin Missions ⊘/✕ route casino seats through the callables below, which rewrite all three atomically, compact any pre-existing `null` hole, and refuse to empty a seat. Prefer letting the player re-pick via `resubmitCasinoYaml` whenever they can.

#### Casino: void vs kick, and the weighted pot

Removing a card or a seat comes in two flavours at two scopes (a **2×2**, all four confirmed in the admin UI), and the *only* difference is where the removed slot's share of the pot goes:

| Action | Callable | Claimable slot? | Pot weight | Warning |
|---|---|---|---|---|
| **Void card** ⊘ | `adminRemoveCasinoSlot` (`mode:'void'`, the default) | no | **released** to the table | no |
| **Void seat** ⊘⊘ | `adminVoidCasinoSeat` | no | all of it released | no |
| **Kick card** ✕ | `adminRemoveCasinoSlot` (`mode:'kick'`) | 1 entry | **reserved** on the entry | yes |
| **Kick seat** ✕✕ | `adminKickMissionParticipant` | **one per card** | reserved on each | yes |

All four are in-progress actions. A forming table offers only the void column — see the note below.

A **void** says the slot is dead — unplayable game, unfillable card — so nobody can take it over and its weight returns to the table. A **kick** says the Archipelago slot is fine but its player isn't, so it reopens for a replacement. Voids are no-fault and leave no mark; kicks write a `PlayerWarning`. `adminReleaseClaimableSlot` converts an unanswered kick into a void after the fact.

> **Void vs kick is an IN-PROGRESS-only distinction.** It only means anything once a room exists and a removed slot is something another player could actually pick up. On a **forming** casino table both collapse into a single no-fault removal: no claimable slot, no warning, no share bookkeeping — the forfeited ante is the entire penalty, and marking the player's record on top of it would punish them twice for a table that never ran. (Deny the YAML instead if the config is the problem.) This is enforced in three places that must agree: `adminRemoveCasinoSlot` refuses `mode:'kick'` unless the mission is `inprogress`; `adminKickMissionParticipant` skips the warning when `forming && type === 'casino'`; and `MissionsPage` shows one **⊘ Remove seat** button instead of the Void/Kick pair (`splitRemoval = isCasino && isLive`). Non-casino missions have no wager to forfeit, so they keep warning on any kick. Pre-deploy voids also skip the `casinoVoidedShare` increment — `casinoShareUnits` is banked *at deploy* from whoever is still seated, so a seat pulled beforehand was never in the denominator to be released from.

**The pot is measured in seat units.** `mission.casinoShareUnits` is banked at deploy (the number of seats that had `played`) because a removed seat is *deleted* from `participants` and cannot be counted later. `mission.casinoVoidedShare` accumulates every released fraction. Settlement then uses:

```
D = casinoShareUnits − casinoVoidedShare        (denominator)
U = pot / D                                      (one seat unit)
weight = ownRemainingCards / lockedCount  +  Σ claimed slots' claimedFraction
```

- **`lockedCount`** is stamped on the seat at lock and never moves, so repeated removals each carve a consistent `1/lockedCount` instead of a growing slice of a shrinking hand. `resubmitCasinoYaml`'s card re-pick restamps it.
- Unclaimed kick reserve is **never paid** — the pot deliberately underpays rather than rewarding the seats that happened to stay. Voids are the opposite: they raise every survivor's share.
- `casinoPotShares` / `casinoTableShares` / `seatPotWeight` / `casinoShareDenominator` live in `missionLogic.ts`. **Gold settlement is client-side only** (`completeMission` in `db.ts`; `onMissionComplete` merely snapshots profiles), so there is no server mirror of this math.

**Claimed slots.** A claim is only ever offered from an **in-progress** table, so the Archipelago room already exists and the claimant adopts a *live* slot — no ante, no deal, no config to submit, and `claimMissionSlot` charges nothing and does **not** consume a mission claim. Limits: one claimed slot per player per table (a player already seated there may take one extra). The claimed slot is appended to both `slots` and `lockedCards` so every existing consumer keeps working, and is marked on the slot itself with `claimed` / `claimedFraction` / `claimedFrom`. **The fraction lives on the slot, not on the participant** — it was carved off a *different* seat with a different `lockedCount`, so a seat-level total could not say which slot contributed what.

> **The Coat of Many Colors takes ANY 4 of 5 table types, not all four games.**
> `COAT_TABLE_TYPES` (`casinoData.ts`) is the rotation **plus** the finale and
> `COAT_TYPES_REQUIRED` is 4, so there are two routes: all four games, or three of
> them plus the finale. ⚠️ It is a **separate array from `CASINO_GAME_ORDER` and
> must stay one** — merging them puts the closer in the respawn rotation and zeroes
> `minCasinoAnte`; `tests/lib/finaleTable.test.ts` pins both halves. The change is
> strictly more generous, so no existing holder can lose the Coat (anyone with all
> four games still clears four of five) — which is what made it safe to ship
> mid-season. The grant stays gated on `participant.played`, or four claims would
> buy the Coat without playing a hand.
>
> **Only Coat surfaces read that array.** The Games modal and the help games list
> answer *what can I play tonight*, so they keep iterating the rotation — the
> finale renders there conditionally on the table existing, never permanently.
> `StatsPage` needs neither: `buildRows`' `extra` pass already grows a finale row
> once one exists, and now labels it through the caller's labeller rather than
> printing the raw key.

> **A claimed card pays FLAT — no deck boost.** `seatGoldSwing` boosts only the seat's own hand; the claimant never chose the deck. Anything that rebuilds `slots`/`lockedCards` must preserve claimed slots and re-derive `goldSwing` through it — `resubmitCasinoYaml` does both (its card re-pick re-appends them, and its config-only path skips them, since a claimed card came from another player's deck and is absent from this player's manifest). `completeMission` also gates the **Coat of Many Colors** credit on `played`, or four claims would buy the Coat without ever playing a hand.

The table is opened with URL params `?missionId=<id>&mission=<label>`. Each seat corresponds to one `GMParticipant` in the mission. A participant's deadline (`startBy`) triggers a 15-minute countdown warning in the UI.

**Entry costs are per-variant and live in `CASINO_GAMES` (`casinoData.ts`)**, not in `constants.ts` — each game carries its own `ante` / `rerollCost` / `playOn`, summed for a seat by `seatSpend(game, { rerolled, playedOn })`. `CASINO_START_STATS`, `CASINO_START_GOLD`, `CASINO_GOLD_FLOOR`, and `CASINO_OPEN_TABLES` are in `constants.ts`.

> **Enlist gold = the table's FULL finish cost, not a flat minimum.** Both the server (`enlistInMission`) and `computeMissionCard` gate on `seatSpend(game, { playedOn: true })` — Hold 'Em needs **200** (80 ante + 120 play-on), Blackjack 150, Five Card Draw 180, Seven Card Stud 210 — so a seat can never lock in and then be unable to finish (forced fold). There is no `CASINO_MIN_ENLIST_GOLD` constant; the old family-keyed `CASINO_ANTE` / `CASINO_REROLL_COST` and the static `MISSION_DEFS.casino.entryCosts` were removed — `CASINO_GAMES` is the sole cost source of truth.

> **Odds drift baselines against the table's OWN roll.** Each table rolls its own release/collect at creation (`rollTableSetup`), so `mission.casinoStats` is meaningless to diff against a fixed 60/30. `freshCasinoTable` / `gmFreshCasinoTable` bank a frozen `casinoOpenStats` copy of that roll; `ChallengePanel` diffs against it (via the `open` prop) and hides the XP/Reward row in a casino season (`showXp={shell !== 'casino'}`, since gambit XP is paid out as gold there). Both builders — client and functions — must set `casinoOpenStats`.

The economy is tuned as a whole — antes, card values, and the pot formula are balanced against each other so two average cards turn a modest profit. **Re-run `npm run econ` after touching any of them**; it models real tables from the live engine values.

> **`npm run econ` structurally cannot see the finale** — it iterates
> `CASINO_GAME_ORDER` (which must never contain the finale), and its model is
> ante-in / pot-out, while the finale antes nothing, has no pot and pays a closed
> form off stars. **`npm run econ:finale`** (`scripts/econFinale.ts`) is the other
> half: 40k sittings a cell off the live engine, reporting expected payout per seat
> by **cards kept** — because keeping a card *is* agreeing to play it, so the
> season's exposure is bounded by the floor's appetite for Archipelago rather than
> by anything in the code. Everything it pays is **money-in with nothing against
> it**; the rebuy is the only money-out and is deliberately unmodelled, a fold
> being a judgement call rather than a rate. Re-run it after touching the star
> tiers, `FINALE_BASE_GOLD` / `FINALE_GOLD_PER_STAR`, or the board shape.

> **`CasinoGame` includes `'finale'`, and `CASINO_GAME_ORDER` deliberately does NOT.**
> The finale is the season closer (a one-off Slots table; see
> [docs/casino-finale-slots-impl.md](docs/casino-finale-slots-impl.md)), so it is a
> member of the type but not of the **rotation** — that array drives
> `pickNextCasinoGame`, the per-game `casinoSeries` counters, `seedInitialMissions`
> and `minCasinoAnte`, and adding the finale to it would put the closer in the
> respawn rotation and **zero the minimum ante** (its ante is 0). So: anything
> keyed `Record<CasinoGame, …>` now needs a `finale` entry, while anything that
> means "the games we rotate through" must iterate `CASINO_GAME_ORDER`. Both halves
> are pinned in `tests/lib/finaleTable.test.ts`. The predicate for every fork is
> **`isFinale(m)`** (`casinoData.ts`, mirrored in `functions/src/casinoEngine.ts`) —
> never the label, never the presence of `finaleClosesAt`. A finale's
> `currentMaxSlots` is `Infinity` **while entry is open** (no cap, no decay) and the
> seated count once it closes — see the three-phase block below, which is the one
> thing to read before changing any of this — and its `baseMax` is
> **0 on purpose**: several seat-pip loops read `baseMax` directly as
> `for (i = 0; i < baseMax; i++)`, and zero makes each of them draw only the seats
> that exist instead of a wall of fake empty ones.

> **The finale has THREE phases, and the deadline does NOT deploy it.** This is the
> correction worth reading before touching any of it, because the obvious reading
> (deadline → deploy) strands players: `lockFinaleResult` requires a `forming`
> table, so deploying at the deadline tells everyone still mid-manifest *"the
> finale has closed"* and leaves the host voiding seats that had done everything
> but the last click.
>
> | Phase | State | Seat cap | What happens |
> |---|---|---|---|
> | **open** | `forming` | `Infinity` | Anyone may enter and spin. Nothing deploys. |
> | **closed** | `forming` | **seated count** | No new entries; the seats that spun finish their row and config. A straggler holds it here. |
> | **deployed** | `inprogress` | — | Every seat locked in, or the stragglers voided. Room generable. |
>
> **The entire middle phase is one line**: `currentMaxSlots` returns
> `finaleEntryClosed(m, now) ? filledCount(m) : Infinity`. Closing the cap makes the
> table read as FULL, and four existing mechanisms then behave correctly with **no
> finale branch of their own** — which is the reason to do it this way rather than
> forking each one:
>
> - **`enlistInMission`** refuses a late entrant on its own `filled >= max` gate, so
>   the entry deadline is enforced server-side with no second copy of it. Only the
>   error wording forks ("full" is a lie about a table with no cap). ⚠️ Do not add a
>   `finaleClosesAt` test there — that is the duplicate this design exists to avoid.
> - **`shouldDeploy` / `gmShouldDeploy`** need no finale arm: full **and**
>   `allSeatsPlayed` already *is* the finale's rule. Their old unconditional
>   `isFinale → false` is gone, and so is the tick's second deploy arm.
> - **`outstandingConfigsBlockRoom`** flips the host's config roster amber → red at
>   the close, exactly when chasing those players starts to matter.
> - **`missionPendingAction`** reaches its forming `configs` / `deploy` arms.
>
> **A straggler holds the table open indefinitely — that is the decision, not a
> gap.** Nobody loses a completed spin to a timer. It clears when the player locks
> in, when the host ⊘ voids the seat, or via `adminForceDeploy`. The host sees them
> on the card's existing config roster (`seatsAwaitingConfig`, one row per seat by
> Discord handle) — no finale-specific surface was needed.
>
> **`finaleEntryClosed` deliberately does not test `state`** (nor does
> `gmFinaleEntryClosed`): the closed phase *is* `forming`, so a state term would be
> invisible where it matters and would break the admin panel's wording once the
> table goes live. It was called `finaleDeadlinePassed` while it was a deploy
> trigger; the rename is the point.
>
> **`lockFinaleResult` re-reads the mission and calls `gmShouldDeploy`**, like
> `lockCasinoResult`. It matters more here — a closed finale is waiting on exactly
> these writes, so leaving it to the tick would sit the whole table on its last
> player for up to 15 minutes.
>
> **Folding during the closed phase is self-healing, which is why it has no guard.**
> `dealFinaleBoard` refuses a rebuy past the deadline, so the seat would otherwise
> sit boardless and `played`-less forever, holding the table. `foldFinaleBoard`
> re-arms `startBy`, handing it to the idle sweep — which runs *before* the deploy
> pass in the same tick and mutates its own copy of the roster, so one tick can both
> remove the seat and deploy the table. Folding after close forfeits the entry and
> cleans itself up inside the hour.
>
> The tick's internal order stays load-bearing for the same reason it always was:
> the `startBy` sweep runs and writes first, so a player who enlisted and never
> pulled the arm is gone inside the hour and never reaches the close. That is why
> the only seats that can hold a closed finale open are players who **actually
> spun** — and why the host's straggler list is short.
>
> `deployMission` still takes two finale guards. **No replacement cohort** — the
> season's closer must not spawn a fresh Five Card Draw table as it deploys, and it
> deploys on a timer, which is exactly when nobody is watching to delete one.
> (Flipping the season to `closing` beforehand is the operational belt;
> `gmSpawnAllowed` already refuses there. The guard is the braces.) And **no
> `rollCasinoOdds`** — the host hand-picked Release / Collect, so there is nothing
> to roll; the stats hold chances of 100/0 precisely so the roll would reproduce
> the pick if it ever ran, which makes the skip tidiness rather than the guarantee.
> `hint`, `xp` and `casinoShareUnits` are still written: the first two re-write the
> values creation already set, and the third is the banked denominator §0.4 of the
> impl doc depends on being present-but-inert.
>
> ⚠️ **`tickableSeasons` includes `closing`.** That is what makes the operational
> advice above safe — the tick keeps running in a closing season, so the finale
> still deploys on its deadline. An `active`-only list would have had the wind-down
> step silently disable the deadline it was meant to protect.

> **The finale is the first table that can reach `inprogress` with a seat that
> never locked in**, and that broke the admin board's advice. `gmShouldDeploy`
> demands `allSeatsPlayed`, so an ordinary cohort gets there only by force-deploy —
> which is why `missionPendingAction`'s `configs` arm lived only in the **forming**
> branch, behind `filled >= currentMaxSlots`. For a finale that is `>= Infinity`
> and never fires, so a straggler-bearing finale fell through to **`generate`**:
> the card told the host to build the room, the one thing they cannot do until that
> seat is chased or ⊘ voided. There is now an in-progress `configs` arm, sitting
> where `denied` sits and ranked the same way (a seat with no config cannot be in
> the room, so generating first is wasted work). **It is scoped to
> `m.type === 'casino'`, mirroring `denied`** — `seatOwesConfig` judges a
> non-casino seat on `yamlAt`, which participants predating that marker do not
> carry, so an unscoped arm would relabel every older in-progress Patrol and bury
> the `generate` those cards really need.
>
> `outstandingConfigsBlockRoom` needed no change and is worth reading once: a
> forming finale can never be "full", so the roster correctly stays an amber
> heads-up while entry is open and turns red the instant the deadline deploys it.

> **Entering the finale consumes NO mission claim, and that has one non-obvious
> consequence: `enlistInMission` must not write `players/{uid}/activeMissions/{id}`
> for it.** Skipping that write is what makes every *reader* of the node no-op for
> free — the two early-release syncs, `tickSlotStatuses`, and `completeMission`'s
> idempotent null — so writing one "harmlessly" would silently cost the player a
> claim they were promised they would keep. It also means a **`restricted` player
> can enter**: restriction is enforced purely through claim release, so a table
> that never borrows the claim never engages it. The claim-capacity gate is the
> only one skipped — the seat cap and the gold gate are already inert
> (`Infinity` and 0), and are deliberately left unguarded rather than given a
> redundant `!isFinale`. One play each is enforced by **`mission.finalePlays`**,
> which lives on the mission rather than the seat because stand-down, the `startBy`
> sweep and an admin removal all delete a finale seat — a `played` flag that left
> with the seat would buy a second free spin via fold → stand down → re-enlist.
>
> **Both directions matter, and the rule is `holdsMissionClaim(m)`** (`casinoData.ts`,
> mirrored in `functions/src/casinoEngine.ts`). The finale opens at the same moment
> new table creation stops, so ordinary tables are still gathering their last
> players: existing tables must not bar the finale *and* a finale seat must not bar
> those tables. Skipping the `activeMissions` write is what delivers the second
> half. ⚠️ **`weeklyGoldTopUp` therefore excludes the finale from its live-seat
> scan**: that scan reads a live seat as "not falling behind", which is true of a
> table you anted into and false of a free, universal one that runs to the end of
> the season — counting it would strike the `CASINO_GOLD_FLOOR` guarantee from
> everyone who entered.

> **The finale is a `casino` mission, so it INHERITS every path written for an
> ordinary table — and inheritance is silent.** This is the recurring trap, and it
> cost five separate walk-arounds found in one audit. The guard is
> **`mustCasinoSeat`, which now REFUSES the finale** (`allowFinale` opts one caller
> back in). Without it a finale seat satisfies every check the ten shared casino
> callables rely on, and each then does something the finale has no answer for:
> `dealCasinoHand` deals a **free fifteen-card hand** (its ante is 0),
> `casinoFold` folds without recording a fold against the rebuy, the gambit pair
> shifts odds the host HAND-PICKED and adds to a pot that must stay at zero (which
> switches the weighted split back on), and `lockCasinoResult` commits the best
> five of the fifteen **priced off card gold rather than stars**, never stamping
> `finalePlays.played`. Only `setCasinoDeckChoice` is genuinely shared — and it
> needs its own finale arm, because the finale holds no `hand` (its pool is the
> `board`), so the ordinary freeze sees an empty seat and would let a player spin
> a Safety board and lock it in as Purist. **When adding a casino callable, decide
> explicitly which side of this line it is on.**

> **The server refusing is only half of it — `CasinoTable` must not OFFER the
> button.** `mustCasinoSeat` turning the finale away is a backstop, not the
> experience: a finale seat routed to an ordinary phase gets a live control wired
> to a callable that can only error. The phase a seat opens on is therefore
> **`openingPhase(game)`** (`src/casino/CasinoTable.tsx`) — the finale ARMS, every
> other table ANTES — read by both the derive effect and `chooseDeck`. It is one
> function because it was briefly two: `chooseDeck` hardcoded `'ante'`, so picking
> a deck at the finale landed the player on the ordinary buy-in screen pressing
> *"Ante 0g · Deal me in"* at `dealCasinoHand`. Whether it self-corrected was a
> race with the mission subscription. The finale's reachable phases are
> `deckselect → armed → spinning → reroll → rowpick → keep → manifest → locked`;
> **anything that routes a seat out of that set is a bug**, and `play`, `ante`,
> `holdplay`, `folded` and `gambit` each carry a control the finale has no answer
> for. (`backToCards` reads `play` too, but renders only inside `gambit`, so the
> finale never reaches it.)

> **`enlistInMission` refuses a player who is ALREADY SEATED (`already-seated`).**
> It writes the participant record wholesale and runs `clearSeatSecrets`, so an
> enlist over a seat you hold is a silent reset. On the finale that is an unlimited
> free respin that undoes D5 outright — `finalePlays.folds` lives on the MISSION
> and only `foldFinaleBoard` increments it, so re-entering wipes the board without
> paying or counting a fold. On an ordinary table it destroys a LOCKED seat
> (`played`, `slots`, `lockedCards`, the `goldSwing` settlement pays) for an ante
> already spent. Leaving a table is `standDownFromMission`.
>
> ⚠️ **…which is why `standDownFromMission` counts a FOLD when a finale seat holds
> a board.** The `already-seated` guard above cannot see this one: stand-down
> deletes the seat and `clearSeatSecrets` wipes the board, so the player is *not*
> seated when they re-enlist, and `dealFinaleBoard` charges off
> `finalePlays.folds`, which never moved — pull the arm, dislike the board, stand
> down, re-enter, spin again free, forever. Leaving with a board in front of you is
> a fold, logged as one, and `finalePlays` living on the MISSION is what makes it
> outlive the seat. A player who **never spun** pays nothing (no board, no fold),
> which is also why the `startBy` idle sweep counts none — it only removes seats
> that never pulled the arm.

> **The finale's deadline closes ENTRY, not PLAY — so `dealFinaleBoard` bars the
> REBUY and never the first board.** The rule is **`finaleBoardRefusal`**
> (`src/lib/finaleStars.ts` ↔ `functions/src/casinoEngine.ts`), read by the callable
> AND by the arm screen's `armBlocked`, so the button and the server can never
> disagree about whether a fold is recoverable — the fold dialog's copy turns on
> exactly that. Enlisting is
> entry, and `enlistInMission` is already the gate for it through
> `gmCurrentMaxSlots`; by the time anyone reaches the deal they were let in. A flat
> deadline test there silently took the entry away from whoever enlisted in the
> last few minutes: a live *Pull the arm* the server rejected, until the idle sweep
> removed them having never spun. `lockFinaleResult` draws the same line by
> carrying **no** deadline check at all. Folding past the close stays self-healing
> — there is no way back, so `foldFinaleBoard` re-arms `startBy` for the sweep —
> and `FinaleBoard` takes **`entryClosed`** so the fold warning, its danger-button
> label and the arm screen all say what will actually happen. ⚠️ The fold dialog
> must never promise *"the last board you will pay for"*: folding is unlimited, at
> the rebuy each time.

> **`GMParticipant.removedCardUids` keeps a struck card out of the re-pick pool.**
> `adminRemoveCasinoSlot` rewrites `slots` / `lockedCards` / `goldSwing` but cannot
> touch the seat's dealt POOL (the secret hand, the hole+community, the finale
> row), which is what `resubmitCasinoYaml` re-selects from — so a denied player
> could re-pick the card the host had just taken off them. After a **kick** that
> card is live as someone else's claimable slot, so the room holds two slots for
> one card and the pot pays weight for both; after a **void** its weight is already
> released, so re-picking over-pays against a denominator that has shrunk. The
> filter is **`repickPool`** (`src/lib/casinoSlots.ts` ↔
> `functions/src/casinoEngine.ts`), applied on **both** sides — the callable and
> `CasinoTable`'s `resubmitPool` — or the client offers a card the server refuses.
> ⚠️ **Own cards only**: a claimed card's
> uid is a per-deck index from ANOTHER player's deck, so recording one could
> exclude an unrelated own card that shares the number. That same collision is why
> `startResubmit` pairs `lockedCards` against `slots` by index and seeds only the
> unclaimed — seeding across both uid spaces pre-selects the wrong card and stamps
> a claimed card's game onto an own one.

> **The struck card's SHARE has to be held out too, and that is the other half of
> the same bug.** `repickPool` keeps the card out of the pool; **`repickLockedCount`**
> (`src/lib/casinoSlots.ts` ↔ `functions/src/casinoEngine.ts`) keeps its pot weight
> out of the denominator. A re-pick restamps `lockedCount`, and restamping it to the
> new, smaller hand returns the seat to a **full unit** while the fraction a void
> released (`casinoVoidedShare`) or a kick reserved on the claim entry is still
> carved out elsewhere — so the table pays out more than its pot. That is the same
> over-pay arriving by the other door, and the pool filter cannot see it, because
> weight is computed from the new COUNT and not from which cards were picked. So on
> a **live** table the struck cards stay in the denominator: the seat sits at
> `committed/(committed + struck)`.
>
> ⚠️ **Only while live.** Pre-deploy there is nothing to conserve —
> `casinoShareUnits` is banked AT deploy and a forming void skips the
> `casinoVoidedShare` increment entirely — so a forming seat is one whole unit
> however often its hand is rebuilt, and carrying strikes there would underpay it
> for nothing. The one residual is a card struck while forming and re-picked after
> deploy, which counts without ever having released anything: an underpay of one
> card's share, which is the direction this pot errs in by design (an unclaimed kick
> reserve is never paid either).

> **`deckChoiceOf` prices off `finaleDeck` — the deck the board was actually DEALT
> from — not the player's standing `deckChoice`.** `setCasinoDeckChoice` refuses to
> move once a finale board exists (the board IS the hand there, and it has no
> `hand` for the ordinary guard to see), but that refusal reads the board and writes
> the choice in **two steps**: a client firing it and `dealFinaleBoard` together can
> land the change behind the deal and then lock the very same cards in at the other
> variant's boost — Safety deals the small deck at −10%, Purist pays +10%. So the
> deal **stamps** the variant it used and every pricing site reads the stamp. One
> accessor, both copies (`casinoData.ts` ↔ `casinoEngine.ts`), so all four
> `goldSwing` writers and the client's own quote move together; ordinary tables never
> write `finaleDeck`, so it is exactly `deckChoice` for them. **A fold nulls the
> stamp** — the board it described is gone and the picker is reachable again, so
> leaving it would price the next board off the last one's deck. `seatDeckChoice` in
> `CasinoTable` stays the raw PICK, since that is what the picker highlights.

> **`dealFinaleBoard` clears NOTHING, and a loser of its board race writes nothing
> at all.** The per-board flags are nulled by `foldFinaleBoard`, atomically with the
> board they belong to, and a fresh seat is written wholesale by `enlistInMission` —
> so they are already clean by the time anyone reaches the deal. It briefly
> pre-cleared them anyway, "harmlessly", ahead of the claim transaction: two tabs
> both pass the fast path, the winner's board lands, the player spends their reroll,
> and then the **loser's** pre-clear nulls `finaleRerolled` on its way to losing —
> handing back a second free reroll on a board that already had one. A write a loser
> must not make is a write that does not belong before the claim.

> **`gmMissionLabel` (server) mirrors `missionDisplayLabel` (client) — change
> both.** The finale runs once, so it has no cohort to number; *"The Finale ·
> Cohort I"* reads as a promise of a second one. The **server** copy is the one
> players see most: the deploy notification, the activity log, the slot-removal
> warning and the status-incident warning are all written there.

> **Voiding a locked finale seat ENDS that player's finale**, unlike every other
> void, which is no-fault and leaves no mark. `finalePlays.played` lives on the
> mission precisely so it outlives the seat, so there is no re-entry. The ⊘ confirm
> on `MissionsPage` therefore names which case the host is in — locked in (cannot
> re-enter) or never locked in (may re-enter; the fold count, and so the rebuy,
> carries over). The host's undo, if they want one, is nulling
> `finalePlays/{uid}` by hand.

> **A finale card must not borrow an ordinary table's instrument — three of them
> state something FALSE about it, not merely redundant.** The landing's
> `TableCard` / `SeatedView` therefore fork on `isFinale`, and these are the forks
> that are about correctness rather than wording:
>
> - **`OddsTrio` → `RollFlags`.** `freshFinaleTable` pins `casinoStats` to 100/0
>   so `rollCasinoOdds` would reproduce the host's pick if it ever ran — so the
>   drift display advertised a *100% chance* of something already decided. The
>   finale stores FINAL values (`release: 'on' | 'off'`), which is exactly what
>   `RollFlags` reads.
> - **`DeployBar` → `FinaleWait`, scoped to the OPEN phase.** The bar's
>   `filled >= max` is trivially true for a table whose cap *is* its fill count,
>   so it turned green and read **Ready to deploy** as soon as the seated players
>   had all played — while the table was waiting on a deadline days off and on
>   players who had not entered. Once entry closes the bar is truthful again and
>   takes back over, so the fork is on the phase, never on the finale.
> - **`TableCard.spent`.** `enlistInMission` refuses `finale-already-played`, and
>   nothing else on the card can tell: the seat is gone, the table is free and no
>   claim is held. Read off `mission.finalePlays`, it replaces a button that could
>   only fail with *"You've played the finale"*.
>
> The rest is wording that would mislead — `0g pot`, `Cohort I`, `Table full`,
> `Ante 0g`, *"the pot keeps it"* on the leave warning. **`full` itself needs no
> fork**: `currentMaxSlots` already makes it false while entry is open and true
> after, which is the whole point of closing the cap. And a good deal needed
> nothing at all — `seatTally`, `msToNextDecay`, `SeatPips` (off `baseMax: 0`) and
> `casinoEntryCosts` were already finale-aware, which is why the rebuy reaches the
> player before they ever open the table.
>
> ⚠️ **`ProgressCard` is the THIRD card and needs the same forks** — it is the
> read-only twin of `TableCard`, shown for a live table the viewer holds no seat
> at. It shipped without them and rendered `0g pot` and `Cohort I` on the season
> closer, the two things every other finale surface is careful never to say. A card
> that only appears once the table is running is easy to miss while building the
> one that is all about sitting down, so **when a finale fork goes into `TableCard`,
> check `ProgressCard` in the same pass.** Its awaiting-room line forks too: the
> finale closed its entry rather than filling up, so *"seats are locked in"*
> describes an event that never happened there.

> **The inverse star scale is said out loud on every surface that offers the
> table** (the card, the Games modal, the help section) — it is the one mechanic
> nobody guesses. All three read `FINALE_BASE_GOLD` / `FINALE_GOLD_PER_STAR` /
> `FINALE_MIN_GOLD` / `FINALE_MAX_GOLD` rather than printing 60–300, so what a
> player is promised and what `finaleOwnGold` pays cannot drift; the last two are
> **derived and display-only, and need no server mirror** despite living in
> `finaleStars.ts`. **Every one of those surfaces renders conditionally on
> `findFinale`** — the finale is a one-off, so advertising it permanently would
> advertise it in seasons where it does not exist. That is also why they take a
> flag instead of iterating a longer array: `CASINO_GAME_ORDER` must not gain the
> finale (see the Coat block).

> **`mission.finaleStars` is keyed by `cardKey`, NOT by card name.** A card name is
> not a legal RTDB key — twelve of the 36 carry a `/` (`Exploration / open world`,
> `NES / Famicom`, …) — so the raw snapshot failed the whole multi-path `update()`
> and the finale could not be created at all. `cardKey` / `cardNameFromKey` /
> `starsFor` / `finaleStarsToWire` live in `src/lib/finaleStars.ts`, mirrored in
> `functions/src/casinoEngine.ts` (minus the decoder, which only the admin panel
> needs). This is the `profiles/` dot-trap again, handled the same way: **one named
> encoder per key space, never a bare `encodeURIComponent`**, which escapes every
> illegal character except `.`.
>
> ⚠️ **Two maps, two keyings — do not mix them.** `finaleStarTiers` returns a
> RAW-NAME ranking (what `StatsPage`'s ★ column and `npm run econ:finale` index
> directly, correctly); `mission.finaleStars` is the stored, encoded snapshot.
> `finaleStarsToWire` is the one-way door, applied in `createFinaleTable` at the
> write. **Read the stored map only through `starsFor`** — `stars[card.name]`
> compiles, returns undefined for a third of the deck, and scores those cards 0,
> which is a silent underpayment rather than an error. That is also why the admin
> panel's drift check converts the live map through `finaleStarsToWire` before
> diffing, and decodes for display.

> **The admin's frozen star snapshot is the audit trail, and the Stats tab is
> NOT.** The Finale panel lists `mission.finaleStars` by tier and reports how many
> cards the live recompute has already drifted on, because `StatsPage`'s ★ column
> is recomputed from the CURRENT corpus and keeps moving as tables settle — a host
> answering *"why was Sonic worth five"* from that column will eventually answer
> it wrong. `cardStatsCorpus` being shared is what guarantees the host froze what
> they reviewed; this panel is what lets them read it back afterwards.

> **The finale lifts the `restricted` claim bar — in TWO files, and doing one is
> the bug.** A restricted player may claim an abandoned finale card: restriction
> exists to stop a player overextending, and the finale is free, consumes no claim
> and runs to the end of the season, so there is no extension to curb. The
> carve-out lives in **`claimRefusal`** (`src/lib/slotHelpers.ts`, via `isFinale` —
> never the label) **and** in the copy `claimMissionSlot` inlines, the way it
> inlines `deriveStatus`. Client only ⇒ a restricted player is offered a button the
> server refuses; server only ⇒ they are refused a claim the server would allow.
> Tiles are enforced by the database rules instead, but the finale is a mission, so
> rules never see it.
>
> ⚠️ **The carve-out sits BELOW the kicked check in both copies.** Whether you
> abandoned this very card is a different question from whether you are
> overextended — lifting both arms would let a player reclaim the card they walked
> away from. The one-per-player cap still applies to them like everyone else
> (`claimedWeight(seat) > 0`), and needed no change.

> **A finale slot cannot be merced** (`mercHireBlockers`' `finale` blocker, client
> `src/lib/mercLogic.ts` + the server mirror — change both). The reward is priced
> in the stars of the cards you personally spun for, so handing 60% of it to
> someone who never pulled the arm reads as selling your spin. It is a blocker
> rather than an absolute bar, so it inherits the house behaviour: **hard for
> players, soft for the admin** (`details.mercWarnings` + *Hire anyway*). The
> parameter is **optional and defaults to false**, so no existing caller changed;
> `MercControl` derives it from `gameState` rather than taking a prop, and treats
> it like `claimed` — a permanent blocker, so the owner sees no button instead of
> one that can only fail.

> **Every writer of a finale seat's `goldSwing` goes through `seatGoldSwingFor`**
> (`functions/src/index.ts`), which delegates to the mirrored pure `finaleSeatGold`
> (`src/lib/finaleStars.ts` ↔ `functions/src/casinoEngine.ts`). There are **four**
> writers — `lockFinaleResult`, `claimMissionSlot`, `resubmitCasinoYaml`,
> `adminRemoveCasinoSlot` — and `goldSwing` is a **stored** number that settlement
> pays verbatim, never re-derived from the slots. So a site that computes it the
> ordinary way for a finale seat does not display something wrong, it *pays*
> something wrong. The finale prices stars: own cards `(50 + 10 × Σ stars) × deck
> boost`, a claimed card `10 × stars` flat. ⚠️ The `own.length > 0` guard inside is
> load-bearing — the +50 is the fee for sitting down and spinning, so it survives
> while the seat holds one own card and is **absent for a pure claimant**; drop it
> and a claimant collects 50g for a table they never played.
>
> **Settlement needs no finale branch**, and the reason is worth keeping: a finale's
> `pot` is 0, and `casinoPotShares` short-circuits on `pot <= 0`, so the entire
> weighted-split pipeline runs and pays nothing even though `casinoShareUnits` *is*
> banked at deploy. That makes `pot: 0` load-bearing rather than cosmetic — routing
> the 50g rebuy through `potContribution` would switch the split back on for real.
> Pinned both ways in `tests/lib/finaleTable.test.ts`.
>
> **A finale slot's `details` reads `"Sonic · 5★"`, not a gold figure** (its worth
> is stars), via `cardsToSlots`' optional formatter. That does **not** match
> `handStakeFromSlots`' `· Ng` regex — safe only because that function is always a
> fallback behind `p.goldSwing ?? …`.
>
> ⚠️ **The CARD FACE has the same rule, and it is easier to miss.** `CardFace`
> prints `card.value` — the gold that card is worth at an ordinary table — and the
> finale prices the same deck by inverse popularity instead, so a gold figure there
> is not a stale label but a **different number for the same card**. It takes an
> optional **`stars`**, which replaces the value AND drops the coin glyph with it.
> Four render sites are finale-reachable and all four pass it: `FinaleBoard` (the
> board), `PhasePanel`'s `LockedHand` (the landing's committed hand), and
> `DeckPreview` twice (the deck picker, where comparing which genres the season
> overlooked is the whole reason to open it). `CasinoTable`'s three are in `play` /
> `holdwait` / `holdplay`, which no finale seat reaches — see `openingPhase`. Only
> the `plate` look reads `stars`; it is the only look anything renders.

> **The finale board SCROLLS on a phone, and it is one grid rather than three
> rows for a reason.** `.fin-machine` holds all fifteen cells in a single
> `display: grid`, so scrolling the container moves all three rows together and a
> **reel stays readable as a column** — which is the unit the reroll operates on.
> Three per-row scrollers would let the rows drift out of step and leave a player
> picking a reel they cannot see. The cards cannot simply shrink to fit: `CardFace`
> sets `--cw` INLINE, so no stylesheet can override it, and 79 of the card's
> internal sizes derive from it — left as `1fr` tracks the columns crushed to
> ~65px while the cards stayed 104px, so each was painted over by the next and
> only the last of each row was legible. The narrow-screen rule uses `max-content`
> tracks plus `overflow-x: auto`, which is inert on any screen wide enough to fit
> the board.

> **`cardStatsCorpus` (`missionLogic.ts`) is shared by the admin Stats tab and the
> Finale panel**, and that sharing is the point: the host reviews the card-popularity
> table (with its Finale ★ column) and then opens the finale, which **freezes** those
> star values onto the mission forever. Two separate derivations of "which missions
> count" would let them review one table and freeze another. It excludes `forming`
> tables — a table that has not run is still hypothetical, and its cards may yet be
> re-picked via `resubmitCasinoYaml`.

> **Casino engine duplication**: `functions/src/casinoEngine.ts` is a single-file server-side consolidation of the four client casino modules (`casinoData.ts`, `casinoEngine.ts`, `casinoGambits.ts`, `casinoSlots.ts`), plus the server-only `CASINO_POT_CUT_PCT` constant. **Any change to casino card/gambit/slot logic or constants must be reflected in both the client files and `functions/src/casinoEngine.ts`.**

> **Pot is variable, banked at creation.** Casino tables roll their opening pot in `rollTableSetup` (`4×seats² + randInt(0,150−R−C) + 2×(120−R−C)`) — there is no flat pot seed. Both table builders (`freshCasinoTable` client / `gmFreshCasinoTable` server) bank it as `casinoOpenPot` alongside `casinoOpenStats`, because the pot then grows via ante cuts and the opening amount is never logged. The admin pot-check and the season money-in audit diff against `casinoOpenPot`. Non-casino missions still route through `freshMission`/`gmFreshMission` (which honour an optional flat `def.potSeed`); casino never does.

### Keymaster's Keep

A co-op task-list system stored at the **top-level `kmkEvents/`** node in Firebase, separate from the tile map and missions. **KMK is global — not season-scoped** (it survives the eventual `game/` deletion and renders under any season shell via a `#keep/{listId}` route hoisted above the Season/GameState providers in `App()`). Admin writes key off the global `config/adminId`, KMK's only tie into the rest of the system.

**Data shape**: `KmkList` → `areas: Record<string, KmkArea>` → `tasks: Record<string, KmkTask>`. Tasks have a `status` (`KmkStatus`: `'Incomplete' | 'Pending' | 'Verifying' | 'Complete'`) and an optional claimed player.

**Active lists**: there is **no single active-list pointer** — the old `gameState.meta.kmkActiveListId` was removed. Each `KmkList` carries its own **`active: boolean`** flag, so **multiple lists may be active at once**. `KmkProvider` derives `activeListIds` from the flags; the UI handles several simultaneously-active lists.

**Player flow**: claim a trial (`Incomplete → Pending`), mark it done (`Pending → Verifying`), abandon (`Pending → Incomplete`), or resume (`Verifying → Pending`). Areas can be locked by admin to prevent claiming.

**Admin flow**: import a list from CSV rows (`{ area, trial, desc }`), toggle a list active/inactive (`kmkSetListActive`), lock/unlock areas, override task status, override the assigned player, or delete a list.

State and callbacks live in `KmkProvider` / `KmkContext` (subscribed to `kmkEvents/`, exposing `activeListIds`). All writes go through `db.ts` `kmk*` functions. The admin tab renders in `src/components/admin/kmk/KmkPage.tsx`.

### File map

| Path | Role |
|------|------|
| `src/types/index.ts` | All TypeScript types for game entities |
| `src/lib/constants.ts` | Tile types, orbs, traits, items, feats, level thresholds, `BASE_YAML_LIMITS`, `DEFAULT_S2_SHOP_ITEM_IDS`, `TOWER_FLOOR_ORBS`. **Grid dims moved to `board.ts`** |
| `src/lib/board.ts` | **Per-season geometry** — `BoardSpec`, `BOARD_SPECS` (s1 5×7 / s2 6×7), `setActiveBoard`/`activeBoard`, and every coord helper |
| `src/lib/tileGenS2.ts` | The S2 generator — castle/dungeon/tower placement with backtracking, `planS2Board`, `buildTypeGridS2` |
| `src/lib/seededRng.ts` | `seededShuffle`, extracted to break the `tileGen ↔ tileGenS2` import cycle |
| `src/lib/traits.ts` | The S2 leveled-trait model — `S2_TRAITS`, `resolveTrait`, `hordeFloor`, `rollTraitTargets` |
| `src/components/districts/` | The Capital Ward — `DistrictWard`, `DistrictCard`, `DistrictModal`, `TownHallPanel`, `ShopPanel`, `BarnPanel`, `districtData` |
| `src/components/shop/ShopItemList.tsx` | The buyable item rows, shared by S1's `TownLightbox` and S2's `ShopPanel` |
| `src/components/lightbox/JoinChallengeForm.tsx` | The S2 three-step join: adventurer → declare 1–5 slots → attach + screen a config |
| `src/firebase/yamlPaths.ts` / `yamlUpload.ts` | The `yaml/**` Storage tree (dependency-free so functions can mirror it) and its upload/delete |
| `functions/src/challengeJoin.ts` | `joinChallenge` / `claimChallengeSlot` — the server-only tile join and claim |
| `functions/src/challengeYaml.ts` | The challenge config review callables — get / deny / resubmit |
| `functions/src/yamlStore.ts` | Config storage shared by the casino and challenge callables: `yamlBucket`, `readYamlFiles`, `deleteYamlObject`, `yamlDenyUpdates` / `yamlDenyClears` |
| `functions/src/resubmitSlots.ts` | `mergeResubmittedSlots` — pure, so `tests/lib/resubmitSlots.test.ts` pins it |
| `src/components/admin/YamlReview.tsx` | `YamlReviewPanel` — the host's config review (screen, NEW/OLD, download, ⛔ deny), shared by mission and challenge cards |
| `src/components/lightbox/ConfigResubmit.tsx` | The player's deny notice + resubmit / self-tweak, under their own adventurer |
| `functions/src/yamlPaths.ts` / `traits.ts` | Server mirrors of the Storage path and the Horde floor. **Change with their client copies** |
| `src/lib/tileGen.ts` | Seeded RNG, grid layout, `generateTileStats`, `buildDefaultTileData`, `getBossLiveStats` |
| `src/lib/gameLogic.ts` | XP/level math, feat bonuses, adventurer reward calculation, `computeRecalcUpdates`, `awardTileRewards`, `adventurerCountForLevel`, `missionClaimCapacity`, `playerStatus`/`releasesClaimsEarly` (the active/restricted/disabled tri-state and the early-claim-release gate), `yamlLimitsForFeats`/`yamlLimitsForPlayer` |
| `src/lib/missionLogic.ts` | Mission card computation, decay/deploy logic, `currentMaxSlots`, `seatTally` (display seat count), `fmtDur` (forward countdowns — shared by the landing and its phase panel, which the landing imports), `computeMissionCard`, `freshMission`, the sourced-game helpers (`sourcedGameLists`, `gameNoveltyInYaml`, `sourcedAt`, `gameTitleKey`), `roomGoalProgress` (the casino landing's "X / Y goaled" meter — seats **plus open claimable slots**, on the same `goaled` predicate as the ready-to-settle ✓), the admin triage helpers (`missionPendingAction`, `missionReadyToComplete`, `tileReadyToComplete`, `missionSettleBlockers`, `seatOwesConfig`, `seatsAwaitingConfig`, `seatsMissingConfig`, `outstandingConfigsBlockRoom`, `missionClockOrigin`, `compareMissionsForAdmin`, `holdPinned`), and the weighted casino pot split (`casinoPotShares`, `casinoTableShares`, `seatPotWeight`, `casinoShareDenominator`) |
| `src/lib/mercLogic.ts` | Mercenary split math (`flatMercCuts`, `casinoMercCuts`, `mercTotals`) + handle matching (`normalizeHandle`, `playersByHandle`) |
| `src/components/MercControl.tsx` | The `⚔` merc tag + hire/change/remove control, shared by every slot surface |
| `src/lib/slotHelpers.ts` | Slot normalization (`normalizeSlots`, `slotsFromEntry`, `normalizeClaimEntry`, `claimEntries`, `claimableCount`) + shared slot-completion core (`slotsAllFree`, `countUnfinishedSets`) used by both Challenge adventurer-release and Mission claim-reclaim |
| `src/lib/archipelagoApi.ts` | Cheesetracker/AP helpers: `deriveSlotStatus`, `parseCheeseTs`, `extractApSlotName`, `resolveNumberedSlotName`, `fetchRoomStatus` |
| `src/lib/apLists.ts` | The APworld-list (Drago's sheet) era registry — `AP_LISTS`, `currentApList`, `apListAt`. **Append one entry to ratchet to a new sheet** |
| `src/lib/statusReport.ts` | Status-report classification + official-report builder/markdown (`computeStatusReport`, `buildOfficialReport`), room-pace scoring (`roomHealth`, `worstRoomTier`, `roomHealthText`, `ROOM_*`), and the peek's data (`missionScope`/`tileScope`, `worldSlotReport`, `roomDailySeries`, `slotDailySeries`) |
| `src/components/admin/statusReportPage/` | RoomPeek — the expandable room detail panel on a report card |
| `src/firebase/config.ts` | Firebase init, exports `db`, `auth`, `functions`, `storage` |
| `src/firebase/season.ts` | Season path helpers (`sPath`/`sRef`/`secretPath`), `setCurrentSeason`, season resolution |
| `src/firebase/casinoYaml.ts` | `uploadCasinoYaml` → owner-scoped Storage |
| `src/firebase/db.ts` | All RTDB read/write functions (season-scoped via `season.ts`) |
| `src/contexts/AuthContext.tsx` | Discord OAuth, player upsert |
| `src/contexts/SeasonContext.tsx` / `SeasonProvider.tsx` | Season resolution, `useSeason`/`useIsAdmin`, draft preview |
| `src/contexts/GameStateContext.tsx` | Active-season subscription, all action callbacks |
| `src/contexts/KmkContext.tsx` / `KmkProvider.tsx` | Keymaster's Keep context + `kmkEvents/` subscription (derives `activeListIds`) and action callbacks |
| `src/contexts/ToastContext.tsx` | Toast notification context |
| `src/components/Header.tsx` | Site header with nav/branding |
| `src/components/PlayerHUD.tsx` | Player XP/gold/level status bar |
| `src/components/LoginModal.tsx` | Discord login prompt |
| `src/components/PrivacyModal.tsx` | Privacy policy / terms modal |
| `src/components/MapGrid.tsx` | Renders the 5×7 tile grid |
| `src/components/Tile.tsx` | Individual tile cell |
| `src/components/TileLightbox.tsx` | Lightbox for non-town tiles |
| `src/components/ProfileLightbox.tsx` | Player profile, adventurers, feat selection, name color |
| `src/components/ActivityFeed.tsx` | Collapsible real-time event feed |
| `src/components/stats/` | The Top Games list — `TopGames` (search, paging, Everyone/My games) + `StatTable`, shared by the admin Stats tab and the player page `PlayerStatsPage`, which `App` renders at `#stats` above both shells |
| `src/lib/gameStats.ts` | Pure helpers for it: `tallyGames` over `missionSeats` + `challengeSeats` (a **claimed** slot never counts as the claimant's own pick; host-set `publicSlots` are not counted), `tiedRanks`, `matchesGameSearch`, `pageWindow` |
| `src/components/OrbBar.tsx` | Orb collection display |
| `src/components/HelpModal.tsx` | Help modal shell |
| `src/components/help/` | Help section components (11 sections: Overview, Map, Adventurers, Feats, Traits, Boss, Challenges, Shop, Orbs, Yaml, Missions) |
| `src/components/lightbox/` | Lightbox sub-components (AvailableState, InProgressState, CompleteState, TownLightbox, BossSection, AdvRow, PublicSlotsList, ClaimableSlots, TileDetails, lbHelpers, GuildmasterMissions) |
| `src/components/AdminDashboard.tsx` | Admin dashboard shell (tabs: challenges, missions, casino, report, stats, kmk, map, players, shops, orbs) |
| `src/components/admin/` | Admin dashboard tabs: ChallengesPage, PlayersPage, ShopsPage, OrbsPage, MapPage, MissionsPage, StatusReportPage, StatsPage |
| `src/components/admin/kmk/` | KmkPage (tab shell), KmkImport (CSV import form), KmkLedger (task list UI) |
| `src/components/admin/mapPage/` | Map page sub-editors: MapGridPanel, AdvSlotEditor, PublicSlotEditor, ClaimableBonusEditor, TraitEditor |
| `src/components/admin/playersPage/` | PlayerCard sub-component |
| `functions/src/index.ts` | Cloud Functions — contains `ITEM_COSTS` table that must mirror `SHOP_ITEMS` in `constants.ts` |
| `functions/src/casinoEngine.ts` | Server-side casino engine — consolidates all four `src/lib/casino*.ts` files; must stay in sync with them |
| `functions/src/profileKeys.ts` | RTDB-safe key encoding for the `profiles/` tree — `gameKey`, `handleKey`, `normalizeGameName`. Pure, so `tests/lib/profileKeys.test.ts` can pin it |
| `database.rules.json` | Firebase security rules |
| `src/lib/casinoData.ts` | Deck definition, card types, `buildDeck`, `shuffle` |
| `src/lib/casinoEngine.ts` | Pure hand evaluation: `evaluatePoker`, `evaluateBlackjack`, `DrawableDeck` |
| `src/lib/casinoGambits.ts` | Gambit deck definitions, `makeGambitDeck`, `applyGambit` |
| `src/lib/casinoSlots.ts` | `cardsToSlots`, `handStake`, `handStakeFromSlots` — card→AdvSlot bridge |
| `src/lib/finaleStars.ts` | The casino finale's star tiers — `finaleStarTiers` (the snapshot frozen onto the mission), `finaleStarRanking`, `starTierSizes`, `compareForStars`, and the star→gold formula (`finaleOwnGold` / `finaleClaimedGold`). **Not yet mirrored server-side** — see the ⚠️ in the file and [docs/casino-finale-slots-impl.md](docs/casino-finale-slots-impl.md) |
| `src/lib/apYaml.ts` | Player-config parsing + screening: `parseApYaml`, `checkWorldCount`, `checkProgressionBalancing` (can block), `checkBlanketTargets` (always blocks — `Everything` / `Everywhere` under any capped setting), `checkBannedGames` (always blocks — Keymaster's Keep / `Manual_*`), `checkYamlLimits` / `summarizeLimitFindings` (advisory settings caps) |
| `src/components/casino/CasinoShell.tsx` | Casino-season landing shell (rendered when the season's shell is `casino`). Renders **one `PhasePanel` per table the player is seated at** (`myTables`) — pooled claims let a player hold several at once; **held (active) claims sort above freed (settling) ones**, and every table shows until it completes. Falls back to a single Ledger/empty panel when they hold none. |
| `src/components/casino/PhasePanel.tsx` | Per-table panel; phase is backend-owned (forming→Seated, inprogress→Board, complete→Ledger). One instance per seat; `mission=null` renders the Ledger (last settled) or empty prompt. |
| `src/components/casino/OddsTrio.tsx` | Rolled Release/Collect/Hint display, shared by table cards and the phase panel |
| `src/components/casino/useLastSettled.ts` | Finds the player's most recent settled table in `missionsHistory` (the Ledger's subject) |
| `src/casino/CasinoTable.tsx` | Casino table root component; owns the phase state machine (`deckselect → ante → play\|(holdwait→holdplay) → gambit → locked → deployed`) and Firebase subscription. Game is read from `mission.casinoGame`; costs from `CASINO_GAMES`/`seatSpend`. |
| `src/casino/CardFace.tsx` | Single playing card render |
| `src/casino/GambitCardFace.tsx` | Gambit card render |
| `src/casino/TableComponents.tsx` | PotDisplay, Seat, ChallengePanel, PokerReadout, BlackjackGauge, ResultRow |
| `src/casino/MissionBar.tsx` | Mission slot display strip shown below the table |
| `casino/table.html` | Casino table HTML entry point |
