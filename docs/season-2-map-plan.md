# RPelago Season 2 — Map, Districts, Companions & Dungeons

Implementation plan for the S2 map season ("Capital Ward"). Sources: the hi-fi
map bundle (`README.md`, `COMPANIONS.md`, `RPelago Season 2 Map.dc.html`,
`Companion Roster.dc.html`), the dungeon bundle (`Season 2 Handoff.md`,
`maze.jsx`, `app.jsx`, `dungeon-view.jsx`, `tile-lightbox.jsx`), plus the
decisions recorded below.

> **The map design wins over the dungeon design wherever they conflict.** The
> dungeon bundle is older and disagrees on board size, start tile, towns, elite
> placement, orb counts and win conditions. Every deviation is catalogued in
> §3.0 with its resolution — read that before touching `maze.jsx`-derived logic.

S2 is authored as a **draft season** (`rpelago_s2`) per
[season-architecture-plan.md](season-architecture-plan.md) — nothing here is
visible to players until the season is launched, so all of it can land
incrementally on `main` behind the draft flag.

---

## 0. Decisions locked

These came out of the design review and supersede anything in the handoff docs
that contradicts them.

| # | Decision |
|---|----------|
| 1 | **Board geometry is per-season.** Archived S1 must keep rendering as a 5×7 board with its boss/towns. S2's surface is **6 rows × 7 cols**. |
| 2 | **No `town` tiles in S2.** Castle (**D6**, bottom-middle) is the only auto-revealed start tile. |
| 3 | **Placement is seeded**, honouring the distance bands. Elites: Manhattan ≥3 from the Castle, **not on an edge**, not adjacent to each other. |
| 4 | XP curve / level thresholds / adventurer grants are **not retuned here** — S2 gets a much higher max level and a new feat set in a later design pass. |
| 5 | Dungeons and the Tower are **real sub-maps** built in Phase 3 — enterable mazes of Archipelago challenges, not placeholders. |
| 6 | **Dungeons and the Tower cascade like S1 towns** on the surface: revealing one immediately reveals its neighbours. They are never auto-completed. |
| 7 | **9 orbs, one per elite** — **3 surface elites + 2 per dungeon**. No shop orbs, no edge-tile orbs, no orb purchasing. |
| 8 | Orb→boss-trait machinery is **kept and re-pointed at the Floor 3 Sorcerer**. |
| 9 | Tower gating: **3 orbs → Floor 1, 5 → Floor 2, 7 → Floor 3.** |
| 10 | **All current feats retire.** The four YAML feats are replaced by companions; Mentor / Treasurer / Seeker are retired pending rework. **Advisor** (mission claim capacity 2) becomes an S2 level-up reward, mirroring S1's adventurer grants. "+1 companion party slot" becomes a future feat. |
| 11 | Companion party is a **per-mission snapshot**, locked when the tile/mission goes `inprogress`. |
| 12 | Battle/Puzzle typing for companion effects: **elite counts as Battle**; missions are untyped; dungeon/tower interiors carry their own battle/puzzle/elite tiles and type normally when they ship. |
| 13 | **Into the Wilds is a real Guildmaster Mission** (an actual Archipelago), rethemed as *venturing into the wilds* for companions. The two-creature choice is the completion reward. |
| 14 | Companions earn XP from **both** tile Challenges and Guildmaster Missions. |
| 15 | `Math.round`; companion percentages stack **additively** with every other bonus. |
| 16 | **Check Count** raises **both** the global 2,000-check YAML ceiling **and** the `agile` trait cap. It does **not** affect `sturdy`. |
| 17 | Shops collapse to **one global shop**; the expanded equipment/consumable system is a future design. |
| 18 | The **Casino district swaps the landing view** to a casino landing (like the S1.5 landing) where players pick a table — it is not a modal. |
| 19 | Town Hall holds the normal missions; **Casino and Into the Wilds missions live in their own districts**. Districts are **visible but not clickable** when logged out. |
| 20 | Companion sprites keep their **numeric ids** as the stable DB key; files may be renamed to slugs on disk. |
| 21 | **Three phases**: Phase 1 = board + districts; Phase 2 = companions + Into the Wilds; Phase 3 = dungeons + Tower. All inside the same draft season. |
| 22 | The S2 gold-seed migration is **deferred** — it lands with the rest of the S2 launch checklist, not here. |
| 23 | **Tower reuses the S1 boss color** (it holds the season's goal tile). **Castle inherits the vacated town rung.** **Dungeon is the only new color token** — Arcane Violet, tuned per theme (§1.2a). |
| 24 | **Tower distance band is 8, not 9.** On a 6×7 board the maximum Manhattan distance from D6 is 8 — solving `\|r−5\|+\|c−3\| = 8` yields exactly **A1 and G1**, preserving the "seeded pick of two top corners" structure. |
| 25 | **Puzzles are fixed counts, not a ratio** — battles are the remainder. Surface: **12 puzzles / 22 battles** of 34 fillers. Dungeon: **5 puzzles each**. Tower: **4 puzzles per floor**. Plus the 2 Mimics (which convert to Puzzles) = **41 puzzles season-wide**. |
| 26 | Dungeons are **5×7 perfect mazes** with **two** true paths (one Elite each, ≥8 moves, shared prefix ≤3 cells). Tower floors are **5×5** with **one** true path (min 8). |
| 27 | **Only cells on a designated path are challenges**; everything else is impassable rock. Plus **decoy stubs** (1–2 cells, terminating in nothing): 2 per dungeon, 1 per Tower floor. |
| 28 | Every dungeon and every Tower floor has **two treasure dead-ends** ending in a **Chest** (≥6 moves, pairwise overlap ≤2 cells, ≤3 against either true path). |
| 29 | **Two Mimics**: one among the 6 dungeon chests, one among the 4 chests on Tower Floors 1–2. Disguised as ordinary Chests until their timer fires, then revealed as a **Puzzle challenge authored in advance**. |
| 30 | Tower portals: **Floor 1 = bottom-middle**; Floors 2 and 3 open at the **same cell as the stairs from the floor below**, so floors must generate **sequentially**. Players may freely **ascend and descend**. |
| 31 | **Win condition**: the Sorcerer falls on Floor 3 → the surface Tower tile flips to *Conquered*. **No automatic season state change** — the admin winds down manually so in-flight challenges can finish. |
| 32 | **Every challenge and mission collects a YAML at join** (§0.5). Joining becomes one step — *declare slots, attach config* — enforced server-side. Tile joins move from client RTDB writes to **callables**. |
| 33 | **Traits become leveled** (§0.6, full spec in [season-2-traits-plan.md](season-2-traits-plan.md)). The data model lands with §0.5; generation and UI are later passes, two of them blocked on open design questions. |
| 34 | **Interior challenges are full citizens**: Cheesetracker sync, room telemetry, room health, status reports — all of it. This is what forced §3.3's reversal onto the main `tiles` map. |
| 35 | **Interior completions write to `profiles/`** like any other challenge. The external profile site's tile counts will include them. |
| 36 | **A dungeon is a CONTAINER, not a world.** Each interior challenge settles on its own — *every slot Goaled/Done*, the same rule as a mission. The dungeon groups them for progress display only. |
| 37 | **`goldTopUpLog` does not carry into S2.** Gold top-ups are a casino invention: S2 challenges and several missions cost nothing to join, so there is no artificial inflation to correct. Chest payouts therefore need no money-in audit entry. |

### Decisions made while planning — CONFIRMED (2026-12-20)

All four were confirmed in review; the Into the Wilds fee was **changed** from the
original proposal (refund → no refund).

- **`players/{uid}/party` survives as a *default* party** that pre-fills each new
  join; the authoritative per-challenge value is the snapshot on the
  `TileAdventurer` / `GMParticipant`. This reconciles the two conflicting
  statements in `COMPANIONS.md` (per-mission parties vs. a single stored party)
  without forcing the player to re-pick from scratch every time.
- **Companion XP grants normalize to the floor first**, then add:
  `newXp = max(stored, floor(playerXP / 6)) + gain`. Without this, a duplicate
  catch or a mission win on a pet sitting at the floor would award XP that
  vanishes into `max()`.
- **`typeKey` is persisted onto each tile record** in S2. Today the type is
  derived from the seed at runtime, which means the DB rules can't see it —
  and the "no joining a dungeon" restriction needs server-side enforcement.
- **Into the Wilds' 500 GP is charged at enlist and is NOT refunded** — not on
  stand-down, not on any removal. It is the price of running the challenge and
  earning its reward (a new companion and the permanent bonus it brings), not a
  deposit. This is what casino ante semantics actually are: the ante is forfeited
  on stand-down and fold, never returned. (The original proposal here said
  "refunded on stand-down, matching casino ante semantics", which contradicted
  itself.) An individual case that warrants it is comped by hand via
  🪙 Adjust Gold.
- **Renamed: "Field Work" → "Into the Wilds"** (icon 🌿, type key `'wilds'`).
  The activity is searching the brush for creatures, not farming, and the old
  name and its 🌾 both read as agriculture. The Barn **district** keeps its
  existing `fields` key — that is a separate, already-shipped identifier (the
  `districtView` value), not the mission type.

---

## Implementation status

Updated 2026-10-05. Branch `s2/board-foundation`. Everything below is behind the
`rpelago_s2` **draft** season — invisible to players, and inert for the live
casino season, which renders no map.

### Done — Phase 1 foundation

| § | Scope | Notes |
|---|-------|-------|
| 1.1 | Per-season board geometry + season wiring | `src/lib/board.ts`; `SeasonProvider` publishes the board during render |
| 1.2 / 1.2a | `TILE_TYPES` entries + theme tokens | Dungeon tuned in all 10 themes; Tower/Castle aliased once |
| 1.3 | S2 generator wired in | `src/lib/tileGenS2.ts`; `initializeGrid` / `buildDefaultTileData` dispatch on the board |
| 1.4 | Pass-through cascade | Fixpoint in both `computeRecalcUpdates` and generation |
| 1.5 | Castle / Dungeon / Tower panels | `CastlePanel`, `DungeonSection`, `TowerSection` (replaces `BossSection` on S2) |
| 1.6 | Orb sourcing | 9 elite drops; board-aware `defaultOrbConfig` and admin Orbs page |
| 0.5 | Universal YAML-at-join | `joinChallenge` / `claimChallengeSlot` callables, `yaml/**` Storage tree, `yamlAt` marker, full config screening |
| 1.7 | Districts — the Capital Ward | `src/components/districts/`; `districtView` in `App.tsx`; HUD mission chips re-pointed. **S2 is now playable end to end.** |
| 1.8 | Shop collapse | One `seasons/{id}/shop`; `purchaseShopOrb` REMOVED; `purchaseShopItem` coord optional; board-aware admin tab. **Needs a functions deploy.** |
| 1.9 | Casino district | `CasinoShell` takes an optional `onBack`; `App` returns it EARLY. No `CasinoLanding` extraction — see below. Frontend only. |
| 1.10 | Feat retirement + Advisor | Picker, HUD badge, help section, `feats/$slot` rule and `selectFeat` all gone; `ADVISOR_LEVELS` + `advisorCountForLevel` landed empty. Display paths kept. |
| 1.11 | Admin + help | Help sections made BOARD-AWARE (+ `SectionTower`, `SectionDistricts`); `seedInitialMissions` seeds S2's casino tables; MapPage needed nothing. **CLAUDE.md brought current.** |

**To see it**: set `board: "s2"` on the `rpelago_s2` entry in `config/draftSeasons`,
then preview that season.


### Done — §0.6 / traits Phase A model

| Scope | Notes |
|-------|-------|
| Leveled trait model | `src/lib/traits.ts` — 16 defs, `resolveTrait` with the ignored `_player` equipment seam, legacy `{value}` reader |
| Reader migration | `TileDetails`, `lbHelpers`, `SectionTraits`, `MapGridPanel`, `agendaHelpers` all resolve through the model |
| Multi-target rolls | `stunnedAdvIds` / `tauntedAdvIds` / `thiefAdvIds`; thief is system-rolled; clearing invariant single-sourced as `TILE_ROLL_FIELDS` |

**Not yet authorable.** `TraitEditor` still writes `{ value }` (Phase C), which
`traitLevel` tolerates as level 1 — the read path is ready, the write path is not.

**S2 is playable end to end** as of §1.7. The Capital Ward below the map is the
route to Guildmaster Missions on a board with no town tiles, so a draft-season
player can now level, enlist, join a challenge with a config, and settle.

Two doors in the ward are deliberately interim: the **Shop** waits on §1.8 (its
data model is still keyed by town tile, and S2 has none), and the **Casino**
waits on §1.9 (`CasinoLanding` extraction). Both are wired and routed — §1.8 and
§1.9 each fill a body rather than build a door.

### Revised after the casino-season audit (2026-09-29)

**§3.3 was reversed** — interiors now live in the main `tiles` map, not a
separate tree. The original rationale ("existing loops would see 108 extra
tiles") turned out to be wrong on audit: nine of ten loops *want* them, `MapGrid`
never iterates the map at all, and keeping them separate would have meant a third
branch in five server systems — two of which (slot sync, adventurer-free) are
load-bearing enough that interiors could never resolve without them. See §3.3 and
decisions 34–37.
### Folded in from the casino season (2026-10-17) — kicked / restricted claims

Main added **`kickedPlayers`** and the claim-refusal policy: a player kicked off a
world while it was in progress may not claim its open slots, and a **restricted**
player may not claim anywhere (a claim is extra capacity, which restriction exists
to curb). It enforces this on missions in `claimMissionSlot`, and on tiles in
`database.rules.json` — because on main a tile claim is a CLIENT write.

> **On S2 it is not.** §0.5.2 routed every tile claim through
> `claimChallengeSlot`, and the Admin SDK bypasses every rule in that file — so the
> guard main added would simply never have run. A kicked player could have reclaimed
> the slot they abandoned, and a restricted player could have claimed freely.
> **`claimChallengeSlot` now carries the check itself**, mirroring
> `claimMissionSlot` down to the wording.

The rules conflict resolved as S2's `.write` (no client CREATE) plus **main's full
`.validate`**, which is a strict superset of S2's — it adds owner, advId,
adventurer-exists and the claim guard, and every one of those short-circuits on an
update or a delete, so nothing S2 does client-side is affected. Main's create
branch is unreachable under that `.write` and is kept deliberately: it is the belt
to the callable's braces if the `.write` is ever relaxed, and the rule is where the
policy stays legible.

**The test block says so out loud.** With client creation refused for everyone, the
rule no longer tells a kicked claimant from an ordinary one — main's three refusal
tests would still pass with the kicked/restricted terms deleted. The reframed block
in `tests/rules/seasons.rules.test.ts` warns against reading it as proof the policy
works, and points at the callable.

Also in this merge, needing no S2 work: `roomGoalProgress` (counts open claimable
slots as ungoaled, matching the ready-to-settle ✓), `liveCasinoStats` /
`revertSeatGambitUpdates` (a gambit leaves with its seat), `mercCandidateBlockers`
(client + server mirror both present), and a clean **append** to `AP_LISTS`
(`mid-oct`) — no past era edited, as that registry requires.

### Folded in from the casino season (2026-10-05)

The `main` merge brought **mercenaries** and the **blanket-target config screen**.
Neither needed an S2 design change, but two things had to be reconciled:

- **`claimChallengeSlot` stamps `claimed: true`** on the slots it hands over. The
  flag is what stops a claimant passing a live slot straight to a merc
  (`mercHireBlockers`), and it arrived on the client claim path that §0.5.2
  replaced with a callable — so the intent had to move server-side or be lost.
- **The join form screens what the casino screens.** `checkBlanketTargets` (hard
  block, no exception path) and `checkWorldCount` were missing from
  `JoinChallengeForm`, which predates them. Since §0.5 makes that form the config
  intake for *every* S2 challenge, it was the weakest point in the chain, and the
  server cannot cover it — it verifies the object exists, never its contents.
  The form also now fills the declared slots from the attached config.

`mercLogic` is otherwise decoupled from S2's open questions: it takes `baseXp` /
`baseGold` already feat-multiplied, so retiring feats (§1.10) touches its callers
and not the split math. `resolveMercTarget` reads `tiles/{coord}` with no shape
assumption, so interior compound coords (§3.3) work with no special case.

### §1.11 — board-aware help, not an S2 rewrite

The plan said to rewrite `SectionMap`, replace `SectionBoss` with `SectionTower`
and update `SectionShop`. Rewriting would have made **S1's own documentation
wrong** — the help modal is season-agnostic and an archived season is still fully
readable — so the board-dependent facts read from the `BoardSpec` instead:

- **`SectionMap`** takes its dimensions from `board.cols × board.rows`, and swaps
  the Town row for Castle and the Boss row for Dungeon + Tower on `hasTowns` /
  `hasBoss`. Tile icons are read from `TILE_TYPES` rather than retyped — the first
  pass put the Castle's glyph on the Tower, and help that disagrees with the board
  about what a tile looks like is worse than no entry.
- **`SectionBoss` is KEPT and `SectionTower` added**; `HelpModal` offers one or the
  other on `hasBoss`, and `SectionDistricts` only when `!hasTowns`. They are a pair,
  never an addition. `SectionTower` reads its gates from `TOWER_FLOOR_ORBS` and
  `SectionDistricts` its list from `DISTRICTS`, so neither can drift.
- **`SectionShop`** branches on `hasShopTiles`, and on S2 lists only
  `DEFAULT_S2_SHOP_ITEM_IDS` — showing the whole catalogue would advertise the four
  retired passives as purchasable.
- **`SectionYaml`'s "or a feat" clause** (deferred from §1.10) now follows the
  PLAYER, not the season: naming feats to someone who has none describes a route
  they cannot take, while dropping the word for someone who does would contradict
  the highlighted numbers below it.

**`seedInitialMissions` gained S2's casino tables.** Table seeding was
casino-shell-only; S2 is a MAP season that runs tables in its Casino district, so
the casino block no longer returns early and a map season falls through into the
basic/patrol bootstrap as well. Keyed on `!activeBoard().hasTowns`, the same
districts predicate `App` and `ShopsPage` use. The casino-shell path is behaviourally
unchanged. (Into the Wilds joins in Phase 2.)

**MapPage needed nothing.** The plan listed board-driven dimensions, a tile-type
editor gaining the new types, and an S1-only boss-trait editor. On inspection
`MapGridPanel` already reads `activeBoard()` (§1.1), `typeKeyForCoord` is already
board-aware (§1.3) and `TILE_TYPES` already carries the three new entries (§1.2) —
and **neither a tile-type dropdown nor a boss-trait editor exists**: types are
seed-derived, so there was never anything to extend or gate.

**CLAUDE.md was brought current** in the same pass (it had drifted on three
sections and omitted every S2 module): per-board geometry, per-board orb sourcing,
the two shop models, feats-as-display-only plus the Advisor tripwire, the removed
`purchaseShopOrb`, the new join callables, a Season 2 section covering the board /
districts / universal config intake, and eleven missing file-map rows.

### §1.10 — what retired, what stayed, and the Advisor tripwire

**Retired** (nothing can select a feat again, in any season — S1 is archived and
therefore read-only, and S2 replaces the mechanic with companions):
the picker in `ProfileLightbox`, the `!` badge in `PlayerHUD`, `SectionFeats` and
its help tab, `getAvailableFeatsForSlot`, `pendingFeatSlot`, the `feats/$slot`
player `.write`, and `selectFeat` end to end (db → provider → context).

**Kept, and the plan's `legacyFeats.ts` move DROPPED.** The surviving helpers —
`calcFeatBonuses`, the two tooltip builders, `calcSeekerHintReduction`,
`getPlayerFeatIds`, `getFeatWarnings`, `yamlLimitsForFeats` — are each keyed off the
player record, so they no-op for an S2 player while an archived S1 panel still
renders its historical multipliers. Decisively, **`yamlLimitsForFeats` is live in
the casino table today**: a file called `legacyFeats.ts` holding it would be
mislabelled. `ProfileLightbox` keeps the earned-feats DISPLAY for the same reason —
retiring a mechanic should not erase the record of it.

`SectionYaml` also kept its feat-driven values: it already reads the player's own
feats, so it shows base caps and no bonus banner for anyone who has none. Its prose
still says "or a feat", which is wrong for an S2 player — that is a **help-text fix
for §1.11**, with the rest of the rewrite.

> **The Advisor shipped as a shape, not a curve.** `ADVISOR_LEVELS` is `[]`, so
> `advisorCountForLevel` returns 0 and `missionClaimCapacity` is provably still 1 —
> but it now takes and uses the player record, which is the point: no call site
> changes when the curve lands.
>
> **It was NOT mirrored server-side, deliberately.** `functions/src/index.ts` has no
> level math at all — no `LEVEL_THRESHOLDS`, no `calcLevel` — so a true mirror meant
> a third copy of the level curve for thresholds that are still TBD. Instead
> `MISSION_CLAIM_CAPACITY` stays a flat 1 with a comment naming the hazard, and
> **`tests/lib/advisor.test.ts` fails the moment `ADVISOR_LEVELS` gains an entry** —
> because at that instant the UI would offer a second table that `enlistInMission`
> and `claimMissionSlot` still refuse with `no-claims-free`. Fill the array only
> together with the server.
>
> The same signal is also meant to grant a second adventurer;
> `adventurerCountForLevel` carries a note so the two cannot drift.

**One untested path surfaced:** nothing covered the old `feats/$slot` player write,
so removing it broke no test. `feats` is now admin-only by inheritance and pinned,
since live code still reads the field — a player who could write it could raise
their own YAML caps.

### §1.9 deviation — no `CasinoLanding` extraction

The plan called for extracting `CasinoShell`'s body into a `CasinoLanding` with an
optional `onBack`, rendered inside the map page in place of `MapGrid`. Two findings
killed that shape, and decision 18's own wording ("**swaps the landing view** …
like the S1.5 landing") endorses the simpler one:

1. **`CasinoShell` is a full-page shell, not a panel.** It owns a brand bar, a gold
   readout, the Lounge/Floor toggle, `SettingsPanel`, the ⚙ ADMIN link and the
   Help / Login / Privacy modals. The map page renders every one of those, so
   nesting it would double all six.
2. **The casino palette is coupled to `body`.** All 19 theme blocks in
   `casino/themes.css` are `body.casino-scope.theme-*`, and `SettingsPanel` puts
   `theme-*` on `body` too — both classes must sit on the SAME element. Scoping the
   tokens to a wrapper div means rewriting the live casino's entire palette; the
   alternative, setting `body.casino-scope` beneath the map's header, repaints that
   header in felt tones.

So the district **returns early from `App`**, above its own chrome, and
`CasinoShell` gained one prop. `onBack` is the district tell; the only things that
vary with it are the back control, the brand kick ("Midseason" is untrue in a map
season, so the district names its own via `season.label`), and the help filter (a
casino season has only casino sections; the district sits in a map season, where all
of them still apply). The casino season's own path is unchanged — no `onBack`, same
copy, same `variant="casino"`.

`showXp` needed no work: `CasinoTable` already derives it from the shell, so a map
season shows the XP row on its own. The §1.7 `CasinoDistrict.tsx` placeholder and
its CSS are deleted; the routing it held open is unchanged.

**The cost, recorded deliberately:** in the casino district the player gets the
casino's chrome rather than the map's `Header` / `PlayerHUD`. Accepted — it is the
better-suited chrome, it is what S1.5 players already know, and the back control
covers navigation. Keeping the map header instead means the selector rewrite in (2),
which should wait until the casino season winds down.

### §1.8 deviations — three places the plan said DELETE and the code says KEEP

Each one would have been a silent regression for the ARCHIVED S1 season, which is
read-only but still fully rendered.

1. **`SHOP_ITEMS` keeps all eight entries.** The four passive items are no longer
   STOCKED (that is what `DEFAULT_S2_SHOP_ITEM_IDS` controls), but the array is a
   catalogue, not a stock list — `ProfileLightbox` and the admin `PlayerCard` look
   an owned item up in it by id, so removing the entries would blank the inventory
   of every S1 player who bought one. Deprecated means "not sold".
2. **`traitEffect()` and `ITEM_TRAIT_REFS` stay where they are.** Both are keyed by
   item, so they are already inert for an S2 player who owns none — exactly the
   argument §1.10 makes for `calcFeatBonuses`. No `legacyItems.ts` was needed.
3. **`TownLightbox.tsx` is NOT deleted.** It is the only renderer for town tiles
   (`TileLightbox` dispatches to it on `town` / `town_center`), and S1 is archived
   rather than deleted. Instead the buyable rows were extracted to
   `components/shop/ShopItemList.tsx` and are now shared by it and `ShopPanel`, so
   there is one implementation rather than two. Its orb slot became a **record**
   (`CLAIMED` / `UNCLAIMED · price`) with no control, since the callable behind it
   is gone and an archived season is read-only anyway.

Also: the client `ORB_SHOP_COST` survives (the help text and that archived orb row
quote it); only the server copy went, with `purchaseShopOrb`. The **help sections**
still describe S1's four town shops and buying orbs — that rewrite is §1.11.

The global shop node needs no rule of its own: `seasons/$seasonId` grants `.write`
to the admin alone and every player write is a child carve-out, so `shop` is
admin-only by inheritance. Pinned in `tests/rules/seasons.rules.test.ts` precisely
because no rule names it.

### Deviations from this plan, and why

Recorded because each one is load-bearing and none is obvious from the code alone.

1. **`activeBoard()` defaults to S1 rather than throwing** (§1.1). `tileGen` builds
   its type grid at **module scope** in the main bundle, so a throwing accessor
   broke app load for everyone — casino players included — before any season
   resolved.
2. **`BoardId` is declared in `types/index.ts`**, re-exported from `board.ts`.
   The season types need to name it; declaring it in `board.ts` would have
   pointed the dependency backwards.
3. **Geometry helpers take an optional explicit `spec`.** `tileGen` pins itself to
   `BOARD_SPECS.s1` through it, because the S1 generator must still emit a 5×7
   grid while an S2 season is active (admin previewing the draft) — otherwise
   `getAdjRC` returns row 5 and indexes off a 5-row array.
4. **The S2 generator lives in its own module.** `tileGen` has S1-pinned
   `ROWS`/`COLS` at module scope; putting S2 logic beside them would reintroduce
   exactly the shadowing bug (3) removes.
5. **`seededShuffle` extracted to `src/lib/seededRng.ts`.** `tileGen` imports
   `tileGenS2` to dispatch, so a shared helper living in `tileGen` made the two
   circular — across a module that does real work at import.
6. **Tower and Castle CSS are aliases declared once** (§1.2a), not per-theme
   copies. Custom properties resolve at *use* time, so they follow whatever the
   active theme sets for boss/town and cannot drift.
7. **Sealed-panel backgrounds use `color-mix`, not a fixed lightness.** A
   hardcoded dark `L` renders as a near-black slab in the four light themes.
8. **The Tower tile face shows a live orb countdown** ("2 orbs" / "Open") rather
   than a static "Sealed" — its gate is real data today. The Dungeon stays
   "Locked": its gate is its interior, which is Phase 3.
9. **§1.6 was scoped to the data model + admin UI.** Retiring the
   `purchaseShopOrb` callable moved to §1.8, where the shop actually collapses —
   deleting a deployed function wants its own deploy, not a ride-along.

> ⚠️ **`npx tsc --noEmit` type-checks NOTHING in this repo.** The root
> `tsconfig.json` is `{"files": [], "references": [...]}`, so it exits 0
> unconditionally. This was caught only when `npm run build` failed on a change
> that `--noEmit` had passed. **The only real gate is `npm run build`** (`tsc -b`)
> plus `npm run test:unit` and `npm run lint`. `CLAUDE.md` still lists
> `npx tsc --noEmit` as the type-check command and is misleading on this point.

### Remaining

**Next up — §0.5 + §0.6 together.** They are mutually dependent (the join
callable validates a Horde floor, which needs the trait resolver) and they gate
the rest: §0.5 rewrites the join flow the challenge panels render, so building
those first would be wasted work. This is also the first slice needing a
**functions deploy**, which wants scheduling against the live casino season.

| Scope | Status |
|-------|--------|
| §0.5 Universal YAML-at-join | ✅ **done** — §0.5.7 withdrawn; §0.5.9 marker shipped as `yamlAt`. One piece held: the YAML check on `enlistInMission` |
| §0.6 / traits Phase A — data model + `resolveTrait` | ✅ **done** (model + readers + rolls; admin editor is Phase C) |
| §1.7 Districts (ward + Town Hall / Shop / Barn panels) | ✅ **done** — Shop body deferred to §1.8, casino view to §1.9, sprites pending art |
| §1.8 Shop collapse (+ retire `purchaseShopOrb`, `ORB_SHOP_COST`) | ✅ **done** — see the three deviations below; help text deferred to §1.11 |
| §1.9 Casino district | ✅ **done** — as a landing SWAP, not an extraction (deviation below) |
| §1.10 Feat retirement + Advisor | ✅ **done** — Advisor curve is an empty placeholder with a tripwire test; see below |
| §1.11 Admin + help | ✅ **done** — board-aware rather than rewritten; see below |
| Phase 2 — Companions | not started |
| Phase 3 — Dungeons & Tower | not started |
| Traits Phase B (generation) / C (UI) | blocked on open questions 1 and 2 |
| §0.5.10 Non-casino mission configs (Basic / Patrol / Into the Wilds) | **held** with the `enlistInMission` change; still collected by Discord today |
| Outskirts missions (City / Kingdom / Island; retires Patrol) | **rules decided**, reward weights open; not built — see [Outskirts missions](#outskirts-missions--design-pending) |

**PHASE 1 IS COMPLETE.** The remaining work is Phase 2 (Companions), Phase 3
(Dungeons & the Tower) and traits Phase B/C.

> **DECIDED (2026-10-25) — S2 starts a player at 500 gold.** `createSeasonPlayer`
> created map-shell players at `gold: 0` (S1, where gold was purely earned); S2
> charges for its companion-capture missions, so a new player now starts able to run
> one immediately rather than having to play something else first.
> **`MAP_START_GOLD`** is its own constant beside `CASINO_START_GOLD` — both 500
> today, but a casino bankroll and a companion-mission seed are different questions
> and will drift. Dual-copied into `functions/src/index.ts` like the other two.
>
> **Not a migration.** Existing `rpelago_s2` draft players stay at whatever they
> were created with; 🪙 Adjust Gold fixes one by hand.
>
> **DECIDED — a returning casino player seeding BELOW 500 is intended, not a gap.**
> `constants.ts` carries `S2 seed = max(final S1.5 balance, CASINO_GOLD_FLOOR)`
> (still unimplemented; migration was deferred). So a player who finishes S1.5 at
> the 250 floor starts S2 under a newcomer's 500 — and that is the point:
> **it is the only way a player can actually LOSE at the casino.** The wager has to
> carry a real downside or the table is free money, and the weekly floor is the
> guarantee that the downside stops at 250 rather than 0.
>
> Two things keep it from being punishing: a player can still have earned their
> **Coat of Many Colors** on the way down, and in practice it lands on people who
> dabbled a few hands rather than on anyone who played the season out.
>
> So do **not** 'fix' this by seeding returning players at `max(balance, 500)`.
> Gold is hand-adjustable (🪙 Adjust Gold) if an individual case ever warrants it.

**Still blocked on design decisions** (traits plan §10): trait difficulty
modifiers, the Sorcerer's loadout + orb interaction, and equipment↔traits. Traits
B/C wait on the first two; nothing else does.

**Design work to be done** — the open design items across the season, in one
place:

- **Traits** — the three open questions above (traits plan §10).
- **Level curve and the Advisor** — aims decided and a curve drafted (see
  [S2 level curve](#s2-level-curve--draft)); the level-up rewards are open. `ADVISOR_LEVELS` is an empty placeholder
  (§1.10), and the S2 feat curve is under [Deferred](#deferred-future-designs).
- **Economy retune** — XP/GP for a ~145-challenge season (see
  [Economy notes](#economy-notes-inputs-to-the-deferred-balance-pass)).
- **Content authoring** — companion roster, dungeon interiors (§3.2).
- **Outskirts missions** — the rules are decided; the reward weights are not. See
  [Outskirts missions](#outskirts-missions--design-pending).
- **Earning the Coat of Many Colors** — S2 needs its own way to earn it; the
  Casino's (completing 4 of 5 table types) does not make sense here. Two routes
  exist in the code today and need a decision: `completeMission` still grants it
  for casino tables in any season, and `DEFAULT_S2_SHOP_ITEM_IDS` sells it.

**Hold until the casino season winds down**: the `decayHours` plumbing (§2.6),
the YAML check on `enlistInMission` (§0.5.10 — config-at-enlist for every
non-casino mission), and the G2 reclaim fix (§2.7a).

---

## 0.5 Universal YAML-at-join (cross-cutting)

**Every** S2 challenge and mission collects an Archipelago config at join. This
is the biggest process win from S1.5 and it generalises to the whole season.
Specced once here because all three phases depend on it: Phase 1 (surface tile
joins), Phase 2 (Into the Wilds enlist), Phase 3 (dungeon/Tower interior joins).

**Casino timing is unchanged.** Casino collects at the `manifest` phase, not at
enlist, because the games depend on which cards were committed. Nothing in this
section alters that flow — it generalises the *pattern* to everything else.

### 0.5.1 The join step

Joining becomes one action: **declare your slots, attach your config.**

- The player declares **1–5 slots**, each with a `name` and `game`, populating
  `AdvSlot.name` / `AdvSlot.game` immediately rather than being filled in later.
- Slot count is the player's free choice in that range. **Traits can raise the
  floor but not the ceiling** — Horde requires at least `values[level − 1]`
  games (∈ {2, 3, 4}, resolved via `resolveTrait` — see §0.6). Constraints that
  bound *checks* rather than slot count (Agile, Sturdy) and companion
  `checkCount` are shown at join as guidance, not enforced by the form.
- One YAML per **(player, container)**. A bifurcated tile still takes one config
  per player, not one per room — room assignment happens at deploy.
- **Public slots are exempt** — they have no player owner; the admin supplies
  those configs.

### 0.5.2 Tile joins become callables

This is the structural change. `assignAdventurer` and `claimClaimableSlot` are
direct client RTDB writes today, and **a database rule cannot see a Storage
object**, so the requirement is unenforceable on that path. Both move to Cloud
Functions:

| Callable | Replaces | Verifies |
|----------|----------|----------|
| `joinChallenge` | `assignAdventurer` (client write) | YAML object exists at the container path; tile is `available`; adventurer is free and owned by caller; player not already on the tile; `filled < required`; slot count within 1–5 and any `horde` floor |
| `claimChallengeSlot` | `claimClaimableSlot` (client write) | tile is `inprogress`; adventurer free and owned by caller; player not already on the tile; the claimable slot still exists — atomically consuming it. **No YAML check** — see §0.5.8 |

Consequences:

- The `adventurers/$advId` write rule tightens to **admin/server only**. Player
  joins no longer touch RTDB directly.
- **The Firebase pre-write trick disappears.** The current claimable-slot rule
  relies on `claimableSlots.exists()` evaluating against pre-write state during
  the atomic `update()` — one of the subtlest things in `database.rules.json`.
  A callable consuming the slot under the Admin SDK removes the need for it
  entirely. Net simplification of the rules file.
- Mission joins need far less: `enlistInMission` and `claimMissionSlot` are
  already callables, so each gains a YAML-existence check and slot validation.

### 0.5.3 Storage

```
yaml/{seasonId}/{kind}/{containerId}/{uid}.yaml     // kind: challenge | mission
```

| Container | `containerId` |
|-----------|---------------|
| Surface tile | tile coord — `D4` |
| Dungeon / Tower interior tile | `{surfaceCoord}__{r}_{c}` — `G1__2_3`, `tower1__0_2` |
| Mission (any type) | `missionId` |

- `storage.rules` gains a `yaml/{seasonId}/{kind}/{containerId}/{fileName}` block
  mirroring the casino one exactly: owner-scoped read/write/delete
  (`fileName == request.auth.uid + '.yaml'`), 1 MB cap, same contentType match.
- **The existing `casino/**` block stays** as the S1.5 archive — no migration.
- `src/firebase/casinoYaml.ts` generalises to `src/firebase/yamlUpload.ts`
  (`uploadYaml(seasonId, kind, containerId, uid, text)`), with `uploadCasinoYaml`
  kept as a thin wrapper over the legacy path. `MAX_YAML_BYTES` must still mirror
  the rule's cap.

> **The upload gate remains Auth-only.** Storage rules cannot read RTDB, so the
> per-season `players/{uid}/disabled` flag can't stop a direct client→Storage
> upload — only disabling the Firebase Auth account can (see `CLAUDE.md` on
> `adminSetPlayerDisabled`). Widening from one `casino/**` path to a general
> `yaml/**` tree doesn't change that mechanism, but it does widen what it
> covers, making `adminSetPlayerDisabled` more load-bearing than it was.

### 0.5.4 Deny / resubmit / cleanup

Generalised from the casino equivalents, which keep working unchanged:

| Function | Generalises | Notes |
|----------|-------------|-------|
| `adminDenyYaml({ kind, containerId, uid, reason? })` | `adminDenyCasinoYaml` | Deletes the stored file, sets the denied flags |
| `resubmitYaml({ kind, containerId, slots?, ... })` | `resubmitCasinoYaml` | **Without** the card re-selection branch — that is casino-only |
| `deleteYaml(...)` | `deleteSeatYaml` | Runs on self-recall / stand-down / deny. **Not** on kick — see §0.5.7 |
| `adminGetYamls({ kind, containerId })` | `adminGetCasinoYamls` | Per-file `.yaml` + a `.zip` of **every historical participant** (§0.5.8) via `fflate` — deliberately **never** a single combined file |

`TileAdventurer` gains `yamlDenied` / `yamlDeniedReason` / `yamlDeniedAt`, which
`GMParticipant` already carries. The admin ⛔ becomes available on any challenge
or mission, not just casino seats.

> **SHIPPED (2026-12-20) for challenges — as three challenge callables, not one
> generalised set.** `adminGetChallengeYamls` / `adminDenyChallengeYaml` /
> `resubmitChallengeYaml` (`functions/src/challengeYaml.ts`) sit beside the
> casino's three rather than replacing them. The casino's are not
> kind-parameterised: they read the legacy `casino/**` path and carry the card
> re-pick, the finale, `goldSwing` and pot weight. Folding both into one
> `{ kind, containerId }` signature would have put a casino branch in every
> line. What IS shared is the substance, so the two cannot drift:
>
> - **Server** — `functions/src/yamlStore.ts` holds the bucket, the
>   list-and-read (`readYamlFiles`), the delete (`deleteYamlObject`) and the
>   deny flag writes (`yamlDenyUpdates` / `yamlDenyClears`). All six callables
>   use it. `requireAdmin` moved to `seasonPaths.ts` so the new module could
>   import it.
> - **Host UI** — the casino's `CasinoYamlDownload` became
>   `admin/YamlReview.tsx`'s `YamlReviewPanel`, rendered by both the mission card
>   and the challenge card. The screening (PB / blanket / caps), the NEW/OLD
>   badges, the per-file and `.zip` downloads and the ⛔ deny are one
>   implementation. Each card passes in only its loader, its deny, its roster and
>   the roster's wording.
> - **Predicates** — `seatOwesConfig` takes a `ConfigSeat` (a structural pick),
>   so a `TileAdventurer` goes through the casino's own rule.
>   `tileSeatsAwaitingConfig` / `tileConfigsBlockRoom` mirror
>   `seatsAwaitingConfig` / `outstandingConfigsBlockRoom`. A challenge FILLS
>   rather than decaying, so "full" is `required`.
> - **NEW/OLD corpus** — `sourcedGameLists` now also counts challenge rooms (a
>   linked live room or a completed one: adventurer, public and claimable slots,
>   dated by `linkedAt`). A game fetched for a table no longer reads NEW on a
>   challenge, and the reverse.
>
> Behaviour worth knowing:
>
> - **Historical files show, but are not deniable.** Per §0.5.8, a kick keeps
>   the file, so the list can hold a config whose owner is no longer on the
>   tile. Those rows are tagged **LEFT**: denying one would prompt nobody.
> - **Resubmit redeclares the slots.** A deny often means "that game can't be in
>   this room", so the player resubmits through the join form in resubmit mode
>   (`ConfigResubmit` under their own adventurer, in both the available and
>   in-progress lightboxes). The rules match the casino's: free while the
>   challenge is `available` (self-tweak), and only while a config is owed once
>   it is `inprogress`. Old and new slots pair by position
>   (`resubmitSlots.ts`):
>   - an unchanged slot keeps its status, timers, notes and host-typed details;
>   - every slot is stamped with the adventurer's `room` on a bifurcated tile;
>   - a changed one keeps only what belongs to the position (merc, admin
>     bonuses);
>   - shedding a merc, or mercing out every slot, is refused rather than done
>     silently;
>   - a claimant has nothing to resubmit.
> - **The rules pin the markers.** The owner can write the adventurer entry, so
>   `yamlAt` and the three deny fields are pinned in the `$advId` `.validate`.
>   Without that, a player could clear their own deny, or fake a submit, with
>   one client write.
> - **Self-recall deletes the file** (`recallAdventurer`, best-effort, after the
>   RTDB write). A kick still does not.
>
> **Still open:** non-casino missions (§0.5.10), which wait on the held YAML
> check on `enlistInMission`; their card shows no panel until they collect
> configs. There
> is also still **no deploy gate**: an owed config shows red and blocks nothing,
> exactly as at a casino table before the room is generated.

### 0.5.8 Claimable slots are exempt — they are live worlds

**Claiming a slot never involves a YAML upload.** Claimable slots exist *only*
on already-generated containers:

- Tile claimable slots are created solely by kick-from-`inprogress` or
  player-reset-from-`inprogress`.
- `claimMissionSlot` rejects unless `mission.state === 'inprogress'`
  ([functions/src/index.ts:1238](../functions/src/index.ts#L1238)).

So the multiworld is already running. The claimer **adopts the departed
player's existing slot and its live world** — a new config is not merely
unnecessary, it is impossible to honour. The claim UI therefore shows *what you
are taking over* (inherited `name` / `game` / `details`) instead of the
declare-slots-and-attach form from §0.5.1.

**The departed player's YAML is retained, not deleted** (§0.5.4). That file
describes a world that is *still in play*, and it is the host's only record of
what is running in that slot. `adminGetYamls({ kind, containerId })` therefore
returns configs for **every historical participant** of the container, not just
the current roster — labelled with the owning uid so the host can see the
succession. This is why `deleteYaml` runs on self-recall / stand-down / deny but
**not** on kick: those three mean "this config was never used", whereas a kick
leaves a live world behind.

**Rewards follow the slot, not the person.** At completion the claimer receives
the full reward and the departed player receives nothing — this is already the
behaviour and needs no work: `awardTileRewards` iterates `tile.adventurers` and
`completeMission` iterates `mission.participants`, and the kick removed the
departed player from both. The claimer also inherits any `bonusXP` / `bonusGold`
carried on the slot.

> One consequence worth being aware of rather than fixing: a claimer can inherit
> a **nearly-finished** world and collect the full reward. That is the intended
> incentive — it is the compensation for taking over someone else's abandoned
> commitment, and it is what makes claiming attractive at all.

**A kick clears the departed player's `statusIncidents` on that world.** The two
mechanisms are deliberately different in weight and must not compound:

- **Status incidents** are a *soft* counter — "this person is being nagged a lot
  to finish their slots." They accumulate quietly and roll up into the
  ≥5-incident auto-warning at completion.
- **A kick** is *rare and hard* — a warning on the account that flags someone as
  possibly not right for the community.

Once the hard consequence lands, the soft counter has done its job and should
not fire again for the same abandonment. Without this, a kicked player would be
warned twice for one incident: once by the kick, and again at completion of a
world they no longer occupy.

Implementation: null `statusIncidents/{playerId}` on the container in the **same
atomic update** as the removal, in all three paths —

| Path | Clears |
|------|--------|
| `adminKickAdventurer` (stays a CLIENT write — §0.5.7 withdrawn) | `tiles/{coord}/statusIncidents/{playerId}` |
| `adminKickMissionParticipant` (existing callable) | `missions/{missionId}/statusIncidents/{playerId}` |
| `playerReset` (stays a CLIENT write — §0.5.7 withdrawn) | the entry on **every** container it removes the player from |

### 0.5.7 ~~Kick and reset must become callables~~ — WITHDRAWN

**This section is struck. It contradicted §0.5.8 and would have been pure risk.**

Its whole justification was that `yaml/**` is owner-scoped, so an admin cannot
delete another player's config and the cleanup must run under the Admin SDK.
But §0.5.8 — decided later — says kick and player-reset **RETAIN** the departed
player's config, because it describes a world that is still in play and is the
host's only record of what runs in that slot.

Retain means there is nothing to delete, which means there is nothing that needs
the Admin SDK. Everything else these two paths do is already admin-writable from
the client: removing tile entries, minting claimable slots, writing warnings, and
(new) clearing `statusIncidents`.

So **`adminKickAdventurer` and `playerReset` stay client writes.** The only
change either needs is nulling `statusIncidents/{playerId}` on the container, in
the same atomic `update()` they already make (decision 36's soft-counter rule).

> Converting them would have meant reimplementing `playerReset`'s ~120 lines —
> including the casino seat teardown with per-card pot fractions — inside a
> callable, against a live casino season, to enable a deletion the design had
> already decided not to do.

### 0.5.5 Deploy gate

Join-time enforcement is the primary gate; the deploy check is the backstop for
everything that only resolves later (bifurcated room assignment, admin-added
slots, a denied config that was never resubmitted).

`adminSetTileState(coord, 'inprogress')` and mission deploy show a
**per-participant YAML checklist** and warn on gaps, following the existing
`completeMission` pattern — return `{ warned, missingYamls }` without acting,
let the caller confirm, then re-call. Not a hard block: an admin sometimes needs
to deploy anyway.

### 0.5.9 The host board needs a submitted-marker on the record

The casino season landed `seatOwesConfig` / `seatsAwaitingConfig`
([missionLogic.ts:180](../src/lib/missionLogic.ts#L180)), which drive the admin
board's "who am I waiting on" roster. **Both assume casino**, and universal
YAML-at-join breaks them in two ways:

1. **`seatsAwaitingConfig` early-returns `[]` for any non-casino mission.** Once
   Patrol, Basic Training and Into the Wilds all collect configs, that gate is
   simply wrong and must widen to every type.
2. **`seatOwesConfig` keys "has submitted" off `played`** — a casino-only flag
   set when a seat locks its hand. A non-casino participant never sets it, so
   **every** such seat would read as owing a config forever.

The fix is not to special-case per type. §0.5.2 has the join callable verify the
Storage object exists — it must **also stamp a marker on the participant /
adventurer record** in the same write (a `yamlAt` timestamp, say). Otherwise the
host board would have to hit Storage once per seat just to render, and
`seatOwesConfig` has nothing type-agnostic to test.

With that marker, `seatOwesConfig` generalises cleanly: **denied → owes; marker
present → doesn't owe; all-slots-`claimed` → doesn't owe** (the pure-claimant
case, which §0.5.8 exempts from YAML entirely). `played` stops being load-bearing
and stays a casino display detail.

### 0.5.10 Non-casino missions — config at enlist (HELD)

**Today, Basic Training, Patrol and Into the Wilds collect no config in-app.**
They still run the S1 way:

- `enlistInMission` writes a bare participant record: no slots, no file check,
  no `yamlAt`.
- The player's mission card tells them to post their YAML in the RPelago
  Discord thread.
- The host types their slots in by hand (`MissionParticipantSlots` →
  `adminSetParticipantSlots`).

No file is stored, so there is nothing for the host to download, screen or deny.
The `yaml/{seasonId}/mission/{missionId}/` folder (§0.5.3) is defined but
nothing writes to it.

**Why it is held:** it changes `enlistInMission`, which every casino table also
runs. That needs a functions deploy against a live casino season. Do it once the
casino season winds down.

**What it takes.** Almost all of it is the challenge work (§0.5.4) pointed at a
mission:

1. **Enlist collects the config.** A non-casino enlist opens `JoinChallengeForm`
   (minus the adventurer step, as in resubmit mode), uploading to the `mission`
   folder. `enlistInMission` then:
   - checks the object exists (`assertYamlAttached`);
   - validates the slots (`cleanSlots` / `assertSlotsValid`);
   - writes `slots` + `yamlAt` in the same update as the seat.

   Into the Wilds' 500 GP charge (§2.6) goes in that same call.
2. **Host review.** `adminGetMissionYamls` / `adminDenyMissionYaml` /
   `resubmitMissionYaml`, built from `yamlStore` and `mergeResubmittedSlots`
   exactly as the challenge three are. `MissionsPage` then renders
   `YamlReviewPanel` for every mission type, not just casino. The player's
   resubmit lives on their own seat in `GuildmasterMissions`, the way
   `ConfigResubmit` sits under a challenge adventurer.
3. **Lift the casino-only scopes.** `missionPendingAction` limits all three of
   its config arms to casino: forming `configs`, in-progress `denied` and
   in-progress `configs`. That is because no non-casino seat carries `yamlAt`
   yet. The scopes come off in this same change, and seats enlisted before it
   need handling. Either:
   - date-gate the scopes on the switch; or
   - backfill `yamlAt` on every live non-casino seat at deploy.

   Without one of these, every Patrol already in flight reads as owing a config.
4. **Replace the Discord prompt.** Remove the "send your YAML in the thread"
   text from the mission card.

**Kick still keeps the file** (§0.5.8). Stand-down and self-removal delete it,
mirroring `deleteSeatYaml`.

### 0.5.6 Tests

- `joinChallenge` rejects when no Storage object exists; accepts when it does;
  rejects slot counts outside 1–5; enforces a `horde` floor.
- `claimChallengeSlot` **succeeds with no YAML present** (§0.5.8) and copies the
  inherited slot onto the new adventurer verbatim.
- `claimChallengeSlot` consumes the slot atomically — two concurrent claims,
  exactly one wins.
- Deny deletes the file and sets the flags; resubmit re-uploads and clears them.
- Self-recall / stand-down / deny delete the file; **kick and player-reset
  retain it**, and it still appears in `adminGetYamls`.
- Reward succession: after kick-then-claim, completion pays the claimer in full
  (including inherited `bonusXP`/`bonusGold`) and pays the departed player
  nothing — for both a tile and a mission.
- A kick clears the departed player's `statusIncidents` on that container, so a
  player sitting at 4 incidents who is then kicked does **not** also receive the
  ≥5-incident auto-warning at completion. Covers tile kick, mission kick, and
  player reset across multiple containers.
- Rules: `adventurers/$advId` rejects direct player writes; the new Storage path
  is owner-scoped and enforces the 1 MB cap.
- Deploy gate reports missing YAMLs without acting, then proceeds when confirmed.

---

## 0.6 Leveled traits (cross-cutting)

Full spec: **[season-2-traits-plan.md](season-2-traits-plan.md)**. Only the parts
that entangle with this plan are repeated here.

S2 upgrades enemy traits from binary on/off to **leveled** — ten traits gain 3–5
levels, six stay binary. Same 16 traits as S1, so it is a model change plus a
rebalance, not new content.

**What this plan depends on:**

- **Tile trait entries change shape** — `{ value: number }` → `{ level: number;
  count?: number }`. No data migration; the reader tolerates the S1 shape for the
  archive.
- **All trait reads go through `resolveTrait(traitId, entry, player?)`.** The
  `player` argument is ignored at launch but must be threaded from the start: the
  replacement equipment system lets a player **reduce a trait's level for
  themselves only**, so "the level of this trait" stops being a single value.
  Reading `entry.level` directly anywhere is a future bug.
- **§0.5 — `joinChallenge` validates the Horde floor** from `values[level − 1]`
  ∈ {2, 3, 4}, not a fixed 2. This is why the trait model must land **with**
  §0.5, not after it.
- **§2.3 — companion Check Count** raises the level-resolved **Agile** cap
  (still not Sturdy).
- **Phase 3** — dungeon and Tower tiles carry traits like any challenge, and sit
  at the top of the generated difficulty scale.
- **`Tile` gains `stunnedAdvIds` / `tauntedAdvIds` / `thiefAdvIds` arrays**,
  replacing the two scalars. **Thief is system-rolled**, never admin-picked.
  The `setTileState` clearing invariant (`CLAUDE.md`) now spans three arrays.
- **The four passive shop items are deprecated**, retiring with the shop
  collapse (§1.8) — `traitEffect()` and `ITEM_TRAIT_REFS` go with them.

**Sequencing:** the model lands with §0.5; trait *generation* and the *UI*
(level meters, admin pip editor, codex) are later passes. Two of those passes are
blocked on open design questions — trait difficulty weights, and the Sorcerer's
trait loadout / orb interaction — catalogued in the traits plan §10.

---

## Phase 1 — Board, districts, shop, orbs

### 1.1 Per-season board geometry ✅ DONE

New module **`src/lib/board.ts`** (no dependencies — it is the bottom of the
import graph):

```ts
export type BoardId = 's1' | 's2';

export interface BoardSpec {
  id:         BoardId;
  rows:       number;
  cols:       number;
  colChars:   string;
  startCoord: string;       // s1: 'D3' (r2,c3) · s2: 'D6' (r5,c3)
  startType:  TileTypeKey;  // 'town_center' | 'castle'
  hasTowns:   boolean;
  hasBoss:    boolean;
  hasShopTiles: boolean;
}

export const BOARD_SPECS: Record<BoardId, BoardSpec> = { … };

// Module state, mirroring src/firebase/season.ts's setCurrentSeason pattern:
// callers don't thread the board through every signature.
export function setActiveBoard(id: BoardId): void;
// DEFAULTS to the s1 spec when unset — it must NOT throw. See the note below.
export function activeBoard(): BoardSpec;

// Geometry helpers move here from constants.ts and read activeBoard():
export function coordFromRC(r: number, c: number): string;
export function rcFromCoord(coord: string): [number, number];
export function getAdjRC(r: number, c: number): [number, number][];
export function getAdjCoords(coord: string): string[];
export function isEdgeTile(r: number, c: number): boolean;
export function manhattan(a: string, b: string): number;
```

Changes:

- **`src/lib/constants.ts`** — delete `ROWS`, `COLS`, `COL_CHARS`,
  `CENTER_COORD` and the five geometry helpers; re-export the helpers from
  `board.ts` so existing import sites keep compiling, then migrate them.
- **`src/types/index.ts`** — `SeasonListEntry` / `DraftSeasonEntry` gain
  `board?: BoardId` (absent ⇒ `'s1'`, so every existing config entry keeps
  working). `ResolvedSeason` gains `board: BoardSpec`.
- **`src/contexts/SeasonProvider.tsx`** — resolve the board alongside the season
  and call `setActiveBoard(spec.id)` in the same effect that calls
  `setCurrentSeason`. This must happen **before** `GameStateProvider` subscribes,
  exactly like the season path helpers.
- **`src/components/MapGrid.tsx`**, **`src/components/admin/mapPage/MapGridPanel.tsx`**
  — read `activeBoard()` instead of the constants.
- **`src/components/PlayerHUD.tsx`** — the two `onTileClick(CENTER_COORD)` calls
  become "open Town Hall" on an S2 board.
- **`functions/src/index.ts`** — mirror `BOARD_SPECS` (it already keeps a private
  `ROWS`/`COLS`/`bossCoordFromSeed` copy for `onOrbAcquired`). Add this to the
  dual-copy list in `CLAUDE.md`.

> **`activeBoard()` must NOT throw — unlike the season path helpers.** `sPath`
> throws when no season is set because guessing a season would write to the wrong
> data. A board is only a rendering concern, and the codebase evaluates geometry
> at **module scope** in at least two places:
>
> - [tileGen.ts:153](../src/lib/tileGen.ts#L153) eagerly runs
>   `buildTypeGrid(DEFAULT_SEED)` at import, and `tileGen` is imported by
>   `Tile.tsx` — i.e. it is in the **main bundle**.
> - [MapGridPanel.tsx:12-17](../src/components/admin/mapPage/MapGridPanel.tsx#L12-L17)
>   builds `allCoords` in a module-scope loop over `COLS`/`ROWS`.
>
> A throwing accessor would therefore break app load for **every** user —
> including live casino players — before any season resolves. Default to the
> `s1` spec instead, and fix `MapGridPanel`'s module-scope loop to build lazily
> during the migration.

> **Invariant to preserve:** `initializeGrid(seed)` must be called before any
> `getTypeKey` lookup. Now it also depends on the board, so `subscribeToGame`
> must resolve the board first. Persisting `typeKey` on the tile (§1.3) makes
> this progressively less load-bearing.

### 1.2 S2 tile types ✅ DONE

- **`TileTypeKey`** gains `'dungeon' | 'tower' | 'castle'`. `'town'`,
  `'town_center'`, `'boss'` stay in the union for the S1 archive.
- **`TILE_TYPES`** gains:

  | key | label | icon | cls |
  |-----|-------|------|-----|
  | dungeon | Dungeon | 🗝️ | `tile-dungeon` |
  | tower | Tower | 🏯 | `tile-tower` |
  | castle | Castle | 🏰 | `tile-castle` |

- Castle tile keeps its 🏰 icon when `complete` (the generic complete-state ✅
  swap in `Tile.tsx` must exempt `castle`, as it already exempts towns).
- New tile progress text: dungeon → `Locked`, tower → `Sealed`, castle → `Start`.
- `.tile-dungeon` / `.tile-tower` / `.tile-castle` rules mirroring the existing
  per-type blocks (background gradient, hover border, `.tile-label` and
  `.tile-name` accents), plus `.lb-title.dungeon|tower|castle` and the
  `.ag-tile-name-*` / `.ag-tile-badge-*` agenda variants.

### 1.2a Theme tokens — the color plan ✅ DONE

RPelago ships **ten themes**: `:root`, moonlit, verdant, aether (dark);
parchment, sakura, mint, lapis (light); obsidian, tidepool (dark). Four are
explicitly accessibility-designed — **moonlit** (CUD-safe), **lapis**
(deutan/protan light), **obsidian** (max accessibility), **tidepool**
(deutan/protan dark) — and they encode tile type on a **lightness ladder**, not
by hue. Any new type token has to earn a rung on that ladder.

**S2 adds exactly one new color.** Two of the three new types alias tokens that
are already hand-tuned in all ten themes:

```css
/* Tower holds the season's goal tile — it IS the S1 boss, visually. */
--tower-fg: var(--boss-fg);  --tower-bg-1: var(--boss-bg-1);  --tower-bg-2: var(--boss-bg-2);
/* S2 has no towns, so the town rung is vacant and already balanced everywhere. */
--castle-fg: var(--town-fg); --castle-bg-1: var(--town-bg-1); --castle-bg-2: var(--town-bg-2);
```

Aliasing (rather than copying values) means both stay correct if a theme is ever
retuned. The design bundle wanted a gold castle at hue 78; gold is rejected
because it collides with tower/boss (hue 40–95 depending on theme), and the
castle is a single permanently-complete tile at a fixed coordinate that never
needs to be distinguished at a glance.

**Dungeon — Arcane Violet, tuned per theme.** Two constraints ruled out the
simpler options:

- The blue-violet gap is only free in the *default* theme. **`puzzle` drifts to
  hue 230–250 in six of ten themes** (moonlit 230, parchment 230, mint 240,
  sakura 250, lapis 250, tidepool 230) — every light theme and all four
  accessibility themes. A flat indigo would sit 15–35° from puzzle exactly where
  that hurts most.
- The low-chroma and dark bands belong to **fog**. `--hidden-*` is chroma ~0.02
  at 8–12% L in dark themes and **72–78% L in light themes, darker than the
  tiles' 84–90%**. So "desaturated stone" and "dungeon is the dark tile" both
  read as *unrevealed*, not *underground*.

So dungeon takes a hue rung where the theme has room and a **lightness rung**
where it doesn't. Chroma is held **below elite's** in every theme, so the two
separate on two axes rather than one:

| Theme | `--dungeon-fg` | `--dungeon-bg-1` | `--dungeon-bg-2` | Separation |
|-------|----------------|------------------|------------------|------------|
| `:root` | `oklch(66% 0.14 270)` | `oklch(13% 0.06 270)` | `oklch(17% 0.05 270)` | hue |
| moonlit | `oklch(70% 0.10 290)` | `oklch(18% 0.05 290)` | `oklch(22% 0.04 290)` | L-rung 70 (66→75 gap) |
| verdant | `oklch(66% 0.12 255)` | `oklch(17% 0.06 255)` | `oklch(21% 0.05 255)` | hue |
| aether | `oklch(65% 0.13 275)` | `oklch(16% 0.06 275)` | `oklch(20% 0.05 275)` | hue |
| parchment | `oklch(36% 0.17 275)` | `oklch(82% 0.05 275)` | `oklch(86% 0.04 275)` | hue |
| sakura | `oklch(33% 0.16 288)` | `oklch(86% 0.05 288)` | `oklch(90% 0.04 288)` | hue + darkest |
| mint | `oklch(30% 0.16 278)` | `oklch(84% 0.05 278)` | `oklch(88% 0.04 278)` | hue + darkest |
| lapis | `oklch(28% 0.14 300)` | `oklch(84% 0.06 300)` | `oklch(88% 0.05 300)` | **L-rung 28** (darkest) |
| obsidian | `oklch(86% 0.12 270)` | `oklch(20% 0.07 270)` | `oklch(24% 0.06 270)` | **L-rung 86** (80→92 gap) |
| tidepool | `oklch(69% 0.11 280)` | `oklch(17% 0.06 280)` | `oklch(21% 0.05 280)` | **L-rung 69** (64→74 gap) |

Resulting ladders in the four accessibility themes (fg lightness, ascending):

- **moonlit** — battle 58 · elite 62 · castle 66 · **dungeon 70** · puzzle 75 · tower 86
- **tidepool** — battle 58 · elite 64 · **dungeon 69** · puzzle 74 · castle 80 · tower 90
- **obsidian** — battle 72 · elite 74 · castle 78 · puzzle 80 · **dungeon 86** · tower 92
- **lapis** — **dungeon 28** · puzzle 36 · elite 38 · battle 40 · castle 46 · tower 54

**Redundant, non-color channels.** Color is not the sole carrier here — every
tile already renders a distinct emoji (⚔️ 🧩 💀 🗝️ 🏯 🏰) *and* a text label, so
type survives full monochrome regardless. `.state-patterns` currently encodes
tile **state**; extend it with a type cue for the two sealed types (a corner
glyph on dungeon/tower), since those are the tiles a player must not mistake for
a joinable challenge.

**Verification pass (required before Phase 1 ships).** Check `--dungeon-fg`,
`--tower-fg` and `--castle-fg` against their own `bg-1`/`bg-2` in all four light
themes (parchment, sakura, mint, lapis) for AA contrast on the `.tile-label` and
`.tile-name` text, and simulate deutan/protan/tritan on moonlit, lapis, obsidian
and tidepool. The light-theme dungeon values above are deliberately dark
(28–36% L) and are the most likely to need a nudge.

### 1.3 S2 generator ✅ DONE — shipped as `src/lib/tileGenS2.ts`

Split the type-grid builder by board: `buildTypeGridS1` (today's function,
unchanged) and **`buildTypeGridS2(seed)`**:

The S2 surface is **6 rows × 7 cols = 42 cells**, cols A–G, rows 1–6.

1. Castle at **D6** (`r=5, c=3`), type `castle`.
2. **Tower** at Manhattan distance exactly **8** from the Castle. Solving
   `|r−5| + |c−3| = 8` on this board yields exactly **A1** and **G1** — a seeded
   pick of the two. (8 is the board's maximum distance; the design's 9 is
   unreachable at 6 rows — see decision 24.)
3. **Dungeons ×3**, one each at distance **3**, **5**, **7**; every
   dungeon/dungeon and dungeon/tower pair ≥3 apart. Seeded pick per band with
   backtracking when a band's candidate set is exhausted. The d=7 band is the
   tight one — with the Tower at A1, both A2 (d 1) and B1 (d 1) are excluded,
   leaving F1 and G2; the backtracker must be able to re-pick the Tower corner.
4. **Elites ×3** — interior cells only (`1 ≤ r ≤ 4`, `1 ≤ c ≤ 5`), Manhattan ≥3
   from the Castle, not adjacent to another elite, not on an occupied cell.
   That admits **16 candidate cells**: all of rows 1–2 (c 1–5), row 3 at
   c ∈ {1,2,4,5}, and row 4 at c ∈ {1,5}.
5. Remaining **34** cells: seeded shuffle → **12 puzzle**, **22 battle**.
   Puzzles are a **fixed count**, not a ratio (decision 25) — battles are simply
   whatever is left, which keeps the generator contract exact.

Also in `tileGen.ts`:

- `generateTileStats` — `castle` returns `{}` like towns; `dungeon`/`tower`
  return `required: 0` and no release/collect/hint/XP (the *surface* tile is a
  doorway, not a challenge — the challenges live inside, see Phase 3). Remove
  the `boss` branch from the S2 surface path (kept for S1; the S2 boss is a
  Tower Floor 3 tile).
- `buildDefaultTileData` — Castle written `complete`, `required: 0`, name
  "The Castle"; reveal cascade seeded from D6 using the pass-through rule
  (§1.4). No town auto-completion. **Persist `typeKey` on every tile record.**
- `computeTownShopIds` / `NON_CENTER_SHOP_IDS` / `tile.shopId` — retired for S2
  (kept behind `spec.hasShopTiles` for the S1 archive).
- `getBossPosition` / `isInBossCornerRegion` / `getBossLiveStats` — S1-only.
- `orbIdForEdgeTile` returns `null` on an S2 board.

### 1.4 Availability cascade — dungeon/tower pass-through ✅ DONE

`computeRecalcUpdates` in `src/lib/gameLogic.ts` currently derives `available`
purely from neighbours of `complete` tiles. S2 adds: **a revealed dungeon or
tower also reveals its neighbours, without itself being complete.**

```ts
export function computeRecalcUpdates(
  tiles: Record<string, Tile>,
  coord: string,
  newState: TileState,
  // Injected so the function stays pure and unit-testable; defaults to the
  // tileGen lookup in production.
  isPassThrough: (coord: string) => boolean = defaultPassThrough,
): Record<string, TileState>
```

Algorithm: seed `available` from `complete` neighbours as today, then **iterate
to a fixpoint** — any tile that is `available`/`inprogress`/`complete` **and**
pass-through reveals its hidden neighbours. (Dungeons are ≥3 apart so chains
can't occur today, but the fixpoint loop costs nothing and survives future
layout changes.)

The same rule applies in `buildDefaultTileData`'s initial reveal.

### 1.5 Dungeon / Tower / Castle panels ✅ DONE

`src/components/TileLightbox.tsx` currently branches `isTown → TownLightbox`,
`typeKey === 'boss' → BossSection`. New branches:

- **`castle`** → `CastlePanel` (ornamental: `D6 · STARTING HOLD`, dashed
  `ORNAMENTAL FOR NOW` placeholder block, the design's blurb).
- **`dungeon`** → `DungeonSection` — Phase 1 ships the sealed blurb; Phase 3
  turns it into the **Enter** door (§3.6).
- **`tower`** → `TowerSection` — replaces `BossSection`. Shows collected orbs
  and floor progress against `TOWER_FLOOR_ORBS = [3, 5, 7]`; Phase 3 adds the
  per-floor **Enter** buttons.

The *surface* dungeon/tower/castle tiles are never joinable challenges in any
phase — their content lives inside (Phase 3). Blocked in **two** places,
mirroring the existing in-progress restriction:

1. **UI** — no adventurer picker on dungeon/tower/castle tiles.
2. **DB rule** — `seasons/$seasonId/tiles/$coord/adventurers/$advId` gains
   `newData.parent().parent().child('typeKey').val() !== 'dungeon' && … !== 'tower' && … !== 'castle'`
   for non-admin writes. This is why `typeKey` is persisted (§1.3).

**Surface progress glyphs** (Phase 3 fills these in; the slot is the one that
shows `{filled}/{required} ⚔` on ordinary tiles):

- **Dungeon** — **two orb silhouettes**, each lighting up when that dungeon's
  corresponding Elite is felled and its orb taken. Both glyphs disappear once
  the dungeon is fully `complete`.
- **Tower** — **three floor pips**, lighting as each floor's terminal clears.

### 1.6 Orbs ✅ DONE (callable retirement deferred to §1.8)

- `OrbConfig` for S2: `eliteDrops: number[]` of length **9** — indices 0–2 are
  the three surface elites, 3–8 are the six dungeon elites (2 per dungeon, in
  dungeon order). `shopOrbs`, `battleOrb`, `puzzleOrb`, `bossMinOrbs` become
  optional and are S1-only.
- `orbIdForElite` unchanged for the surface; Phase 3 adds `orbIdForDungeonElite`.
- `purchaseShopOrb` callable, `ORB_SHOP_COST`, and the shop-orb UI in
  `TownLightbox` retire.
- `onOrbAcquired` (functions) re-points at the **Floor 3 Sorcerer** instead of an
  S1 corner boss (decision 8). Trait stripping behaves exactly as S1 —
  `ELEMENTAL_ORB_TRAITS` minus `BOSS_SOFT_TRAITS` while the boss is
  `inprogress`. In practice players hold 7+ orbs by the time Floor 3 opens, so
  most traits are already gone — which is the intended payoff.
- Admin **Orbs** tab: nine elite-drop selectors (3 surface + 6 dungeon),
  shop/edge selectors removed.

### 1.7 Districts

New `src/components/districts/`:

| File | Role |
|------|------|
| `DistrictWard.tsx` | The bordered "Capital Ward" card + 4 district cards, rendered below `MapGrid` |
| `DistrictCard.tsx` | One card (sprite, name, sample line, disabled state) |
| `TownHallPanel.tsx` | Modal — hosts `GuildmasterMissions` (basic/patrol only) |
| `ShopPanel.tsx` | Modal — the global shop (§1.8) |
| `CastlePanel.tsx` | Modal — ornamental start-tile panel |
| `BarnPanel.tsx` | Modal — Phase 2 (stub in Phase 1) |

- Keys stay `questboard` / `shop` / `casino` / `fields`; **labels** are Town Hall
  / Shop / Casino / Barn.
- Sprites → `src/assets/districts/{town-hall,general-store,casino,barn}.png`,
  imported through a Vite glob so they're hashed and bundled;
  `image-rendering: pixelated`, `object-fit: contain`.
- **Logged out:** cards render at reduced opacity with `pointer-events: none`
  and no click handler (decision 19). No login prompt inside the panels is
  needed because they can't be opened.
- `App.tsx` gains `districtView: 'questboard' | 'shop' | 'fields' | 'casino' | null`.
  The first three render as modals over the map; **`'casino'` replaces the map
  view entirely** (decision 18).
- `PlayerHUD`'s mission shortcuts open the Town Hall instead of the D3 lightbox.

### 1.8 Shop collapse

- RTDB: `seasons/{id}/shop = { itemIds: string[] }` (replaces
  `seasons/{id}/shops/{shopId}`).
- `DEFAULT_SHOPS` retires; a `DEFAULT_S2_SHOP_ITEM_IDS` constant seeds the node.
- `purchaseShopItem` (callable): `coord` becomes optional; when the season's
  board has no shop tiles the server validates against the global shop node
  instead of a town tile. `ITEM_COSTS` in `functions/src/index.ts` is unchanged
  — **it still must mirror `SHOP_ITEMS`.**
- Admin **Shops** tab → a single item-list editor.
- `TownLightbox.tsx` is deleted; its shop markup moves to `ShopPanel.tsx`.

### 1.9 Casino district

`src/components/casino/CasinoShell.tsx` is currently the casino-season root.
Extract its body into **`CasinoLanding.tsx`** with an optional `onBack` prop:

- `CasinoShell` (casino season) → `<CasinoLanding />`, no back button.
- S2 map season, `districtView === 'casino'` → `<CasinoLanding onBack={…} />`
  rendered in place of `MapGrid` + ward.

`CasinoLanding` already reads missions from `GameStateContext`, which is
season-scoped, so it works unchanged in a map season. Two things to verify
during implementation: the table links must carry `?seasonId=` (they already do
via `PhasePanel.tableHref`), and `ChallengePanel`'s `showXp` should now be
**true** in S2 (`shell !== 'casino'`), since a map season pays gambit XP as XP.

**The casino carries over unchanged.** Same variable slot counts, same
**6 semi-rotating tables** (`CASINO_OPEN_TABLES`, no S2 override), same **36h**
decay window, same antes/card values/pot formula. S1.5's retuned numbers are
canonical and are S2's casino baseline — nothing in this plan retunes them, and
`npm run econ` stays the gate for any change that does.

### 1.10 Feat retirement

- Move `FEATS`, `FeatDef`, `getAvailableFeatsForSlot`, `pendingFeatSlot`,
  `getPlayerFeatIds` into **`src/lib/legacyFeats.ts`**, used only by the
  archived-S1 display path and `getFeatWarnings` in the admin Players tab.
- **Keep `calcFeatBonuses` / `buildXpBonusTooltip` / `buildGoldBonusTooltip` /
  `calcSeekerHintReduction` where they are.** They no-op when a player has no
  `feats` field, which is exactly the S2 case — so archived S1 tile panels keep
  rendering their historical multipliers instead of silently losing them. They
  come out when the S2 feat design lands.
- Remove: the feat picker in `ProfileLightbox.tsx`, `SectionFeats.tsx` from the
  help modal, feat-driven values in `SectionYaml.tsx` (replaced by companion
  values in Phase 2), the `feats/$slot` rule in `database.rules.json`.
- **Advisor**: add `advisorCountForLevel(level)` next to
  `adventurerCountForLevel` in `gameLogic.ts`, and make
  `missionClaimCapacity(player)` return `1 + advisorCountForLevel(calcLevel(player.xp))`.
  The threshold is a named placeholder constant (`ADVISOR_LEVELS = [/* TBD */]`)
  pending the S2 level-curve pass — the function shape is what matters now, and
  `functions/src/index.ts`'s `MISSION_CLAIM_CAPACITY` / `heldClaimCount()` copy
  must be updated in lockstep.

### 1.11 Admin & help

- **MapPage / MapGridPanel** — board-driven dimensions; tile-type editor gains
  dungeon/tower/castle; the boss-trait editor is S1-only.
- **Help modal** — `SectionMap` rewritten (6×7, Castle start, dungeons, Tower);
  `SectionBoss` → `SectionTower`; `SectionShop` updated; new `SectionDistricts`;
  `SectionFeats` removed.
- **`seedInitialMissions`** — seeds Basic Training + Patrol + the casino tables
  for S2; Into the Wilds joins in Phase 2.

---

## Phase 2 — Companions

### 2.1 Data model

```
seasons/{id}/players/{uid}/companions/{baseId}  : { xp: number }   // own earned XP
seasons/{id}/players/{uid}/party                : number[]          // DEFAULT party (pre-fills joins)
seasons/{id}/players/{uid}/companionOffers/{missionId} : { pair: [number, number], xp: number, ts: number }
```

Per-challenge snapshots (the authoritative party for rewards):

```ts
interface TileAdventurer { …; party?: number[]; }
interface GMParticipant  { …; party?: number[]; }
```

**Companion levels were doubled (2026-12-26)** to keep pace with S2's raised XP: 500,
1,500, 3,000 and 5,000 for levels 2 to 5. An average challenge pays about 335 XP, so a
companion brought to every one evolves (level 3) after about 5 and maxes out after
about 15, roughly the pace the old numbers gave at S1's rates.

**The XP floor is 1/6 of the player's XP (2026-12-27)**, up from the original draft's
1/25. At 1/25 a level 15 player (9,000 XP) gave a floor of only 360, so an unused or
late-caught companion never left level 1. At 1/6 the floor reaches companion level 2 at
3,000 player XP (level 9) and level 3, evolved, at 9,000 (level 15). Level 4 would need
18,000 player XP, so in practice levels 4 and 5 are earned by bringing the companion along.

Slots are **derived, not stored**: `companionSlots(player)` =
`COMPANION_BASE_SLOTS` (2) + 1 from level 10 ([S2 feats](#s2-feats--in-progress)) + any future feat bonuses, capped at
`COMPANION_MAX_SLOTS` (5). No `petSlots` field — a stored number would be one
more thing to keep in sync with the (not yet designed) feats.

### 2.2 `src/lib/companions.ts` (pure, fully unit-tested)

```ts
export const COMPANION_LEVEL_XP      = [0, 500, 1500, 3000, 5000]; // tunable; doubled 2026-12-26
export const COMPANION_EVOLVE_LEVEL  = 3;
export const COMPANION_MAX_LEVEL     = 5;
export const COMPANION_XP_FLOOR_DIV  = 6;  // was 25; changed 2026-12-27
export const COMPANION_BASE_SLOTS    = 2;
export const COMPANION_MAX_SLOTS     = 5;

export type CompanionEffectId =
  | 'priorityLocations' | 'excludedLocations' | 'hintLocations'
  | 'startingHints'     | 'startingInventory' | 'checkCount'
  | 'battleGp' | 'battleXp' | 'puzzleGp' | 'puzzleXp';

export interface CompanionDef {
  baseId: number; evoId: number;      // sprite ids; baseId is the DB key
  name: string;   evoName: string;
  hue: number;
  effect: CompanionEffectId;
  kind: 'flat' | 'pct';
  values: [number, number, number, number, number];  // per level 1–5
}

export const COMPANIONS: readonly CompanionDef[];   // the ten from COMPANIONS.md

export function companionXpFloor(playerXP: number): number;
export function companionEffectiveXP(stored: number | undefined, playerXP: number): number;
export function companionLevel(effectiveXP: number): number;
export function grantCompanionXP(stored: number | undefined, playerXP: number, gain: number): number;
export function companionBonuses(
  party: number[], companions: Record<string, { xp: number }>, playerXP: number,
): CompanionBonuses;
```

`CompanionBonuses` is the summed, additive bundle:
`{ priorityLocations, excludedLocations, hintLocations, startingHints, startingInventory, checkCountPct, battleGpPct, battleXpPct, puzzleGpPct, puzzleXpPct }`.

**The roster.** Copied from the design bundle's `COMPANIONS.md` and checked against it,
with hues from `Companion Roster.dc.html`. Where that file's other numbers differ (XP
thresholds, floor, mission rewards, party size), this plan wins.

| Base (id) | Evolved (id) | Hue | `effect` | `kind` | L1 | L2 | L3 | L4 | L5 |
|---|---|---|---|---|---|---|---|---|---|
| Rivlet (1) | Rivenne (2) | 210 | `priorityLocations` | flat | 2 | 3 | 4 | 6 | 8 |
| Thistlepaw (3) | Ursabrier (4) | 30 | `battleGp` | pct | 3 | 5 | 7 | 9 | 11 |
| Terrapin (11) | Boulderapin (12) | 135 | `checkCount` | pct | 5 | 10 | 15 | 20 | 25 |
| Verdblade (13) | Glaivewing (14) | 155 | `puzzleXp` | pct | 2 | 3 | 4 | 5 | 6 |
| Corvex (15) | Duskrend (16) | 275 | `excludedLocations` | flat | 2 | 3 | 4 | 6 | 8 |
| Zaptail (17) | Zaptalon (18) | 65 | `puzzleGp` | pct | 3 | 5 | 7 | 9 | 11 |
| Guppin (19) | Gushark (20) | 225 | `startingHints` | flat | 1 | 1 | 2 | 2 | 3 |
| Wyrmkin (21) | Scaldragon (22) | 345 | `startingInventory` | flat | 1 | 1 | 2 | 2 | 3 |
| Inklet (25) | Krakling (26) | 230 | `hintLocations` | flat | 1 | 2 | 3 | 4 | 5 |
| Rimefang (29) | Tundrix (30) | 255 | `battleXp` | pct | 2 | 3 | 4 | 5 | 6 |

Every value is **added** to the player's normal allowance or reward. Evolution is
**cosmetic**: the sprite switches at level 3, and the numbers come from the level.

### 2.3 Where the effects apply

| Effect | Applied where |
|--------|---------------|
| Priority / Excluded / Hint Locations, Starting Hints, Starting Inventory | **YAML allowances** — shown in `SectionYaml` and on the join/enlist panel, since the party is per-challenge |
| Check Count % | Raises the global **2,000-check ceiling** *and* the **Agile** cap — level-resolved via `resolveTrait` (§0.6), so it scales against `[500, 450, 375, 275, 150]` rather than a fixed 250. Not Sturdy. Surfaced in `SectionYaml` and the trait display |
| Battle/Puzzle XP % and GP % | Reward math in `awardTileRewards` (tiles) — elite counts as **battle**. Missions are untyped: no % effect, but pets still earn XP |

> **The five allowance effects plug into an EXISTING seam — `yamlLimitsForFeats`.**
> The casino season landed a full YAML-limits pipeline that the plan predates:
> `BASE_YAML_LIMITS` (constants) → `yamlLimitsForFeats(featIds)` /
> `yamlLimitsForPlayer(player)` (gameLogic) → `checkYamlLimits(text, limits)`
> (apYaml), already consumed by the casino attach-time warning
> (`CasinoTable.tsx`), the host download badge (`MissionsPage.tsx`) and the rules
> text (`SectionYaml.tsx`).
>
> The companion allowances map **1:1 onto `YamlLimitKey`**, so companions extend
> that one function rather than building a parallel path:
>
> | Companion effect | `YamlLimits` key | Companion |
> |---|---|---|
> | Priority Locations | `priorityLocations` | Rivlet |
> | Excluded Locations | `excludeLocations` | Corvex |
> | Hint Locations | `startLocationHints` | Inklet |
> | Starting Hints | `startHints` | Guppin |
> | Starting Inventory | `startInventory` | Wyrmkin |
>
> Since feats retire (decision 10), `yamlLimitsForFeats` becomes party-aware —
> something like `yamlLimitsFor(player, party)`. Every existing consumer then
> picks up companion bonuses for free, including the host's download badge. This
> makes half of §2.3 a change to one function instead of new plumbing.
>
> ⚠️ **Check Count has no `YamlLimits` key** — it bounds *checks*, not a capped
> setting, and `checkYamlLimits` screens only the five above. It stays a separate
> concern applied against the global ceiling and the Agile cap.

Reward formula: `Math.round(base * (1 + featBonus + companionPct))` — additive,
per decision 15. With feats retired, `featBonus` is 0 in S2.

### 2.4 Pet XP on completion

Both `awardTileRewards` (`gameLogic.ts`) and `completeMission` (`db.ts`) grant
each pet in the **snapshot party** the same XP the player earned, via
`grantCompanionXP` (which normalizes to the floor before adding). Writes go into
the same atomic multi-path `update()` that already writes player XP/gold — no
second round-trip, no partial state.

### 2.5 Party selection UI

- **Barn** edits the *default* party (`players/{uid}/party`).
- **Tile join** (`AvailableState`) and **mission enlist** (`GuildmasterMissions`)
  show a compact picker pre-filled from the default party, editable until the
  tile/mission goes `inprogress`.
- Once `inprogress`, the snapshot is frozen; the panel shows it read-only with
  each pet's live contribution.

### 2.6 Into the Wilds mission

`MISSION_DEFS.wilds` — a normal Guildmaster Mission with an Archipelago:

```
type: 'wilds', label: 'Into the Wilds', icon: '🌿'
baseMax: 6, xp: 120, gp: 120, traits: null, decayHours: 30
release: 'on', collect: 'off', hint: 10
special: false, repeatable: true
entryCosts: [{ label: 'Provisions', gold: 500 }]
companionReward: true
```

`baseMax 6` / `decayHours 30` — a faster decay than Casino's 36h on a comparable
cohort, so Into the Wilds rolls over quickly and the ten runs a full collection needs
stay reachable (§Economy notes).

> **`decayHours` is dead code today — this needs plumbing first.** Both
> `decayWindowMs` ([src/lib/missionLogic.ts:28](../src/lib/missionLogic.ts#L28))
> and its server mirror `gmDecayWindowMs`
> ([functions/src/index.ts:849](../functions/src/index.ts#L849)) are hardcoded
> ternaries — `m.type === 'casino' ? 36h : 24h`. **Nothing reads
> `MISSION_DEFS.*.decayHours`**, which is why all three defs say `24` while the
> casino actually decays at 36h. Writing `decayHours: 30` into the `wilds` def
> would silently do nothing and Into the Wilds would decay at 24h.
>
> Fix: **stamp `decayHours` onto the mission record** in `gmFreshMission` /
> `freshMission` (add it to `GMMission`, which doesn't carry it today) and have
> both decay functions read it. Stamping beats looking the def up because
> in-flight cohorts keep the decay they were created with when a def is retuned
> mid-season, and it avoids adding another client/server mirrored table. The two
> decay functions are already an undocumented dual copy — add them to the
> `CLAUDE.md` mirror list while touching them.
>
> **Decay is per mission type, and casino stays 36h in S2:**
>
> | Type | `decayHours` |
> |------|--------------|
> | `casino` | **36** |
> | `wilds` | **30** |
> | `basic` / `patrol` | **24** |
>
> ⚠️ **`MISSION_DEFS.casino.decayHours` currently says `24` and is wrong** — it
> is dead code, and the live 36h comes from the hardcoded ternary. Correct the
> def to **36** in the same change that starts reading it, or plumbing the field
> will silently cut every casino table's decay by a third.
>
> ⚠️ **The legacy fallback must be type-aware, not a flat 24.** Missions created
> before the field exists carry no `decayHours`, so read
> `m.decayHours ?? (m.type === 'casino' ? 36 : 24)`. A flat `?? 24` would
> accelerate decay on every casino table already in flight.

- `GMMissionType` gains `'wilds'`.
- **YAML at enlist** per §0.5 — `enlistInMission` is already a callable, so this
  is a Storage-existence check plus slot validation alongside the 500 GP gate.
- **One cohort open at a time, respawning on deploy — inherited, not built.**
  `deployMission` already spawns a same-type replacement at `series + 1` for
  every non-casino type (only casino takes the special least-represented-game
  path). Into the Wilds gets Patrol's exact lifecycle for free; the only work is
  seeding the first cohort in `seedInitialMissions`.
- `enlistInMission` (callable) validates ≥500 GP and deducts it. **No refund** —
  `standDownFromMission` and every admin removal leave it spent, exactly like the
  casino ante (§0 confirmed decisions). Same shape as the casino ante gate.
- **`onMissionComplete`** (existing trigger) rolls the offer per participant —
  server-side, since the client must not pick its own creature:
  - `c1` — uniform over all ten base ids.
  - `c2` — never `c1`; prefers an id the player doesn't own; falls back to any
    non-`c1` id when they own everything else.
  - Writes `players/{uid}/companionOffers/{missionId}`, including `xp`: what this player
    earned from the run, with bonuses. A duplicate pick pays it out later, after the
    mission itself is archived.
- **`claimCompanionOffer`** (new callable) — validates the offer exists and the
  chosen id is one of the pair; then:
  - new companion → `companions/{id} = { xp: grantCompanionXP(undefined, playerXP, 0) }`
    (i.e. it starts at the floor);
  - duplicate → `xp = grantCompanionXP(stored, playerXP, missionXP)`, per
    `COMPANIONS.md`'s "choosing the dup levels an existing companion";
  - deletes the offer.
- The Barn surfaces a pending offer as a two-card choice on open.

### 2.7 Barn / Petdex UI

`src/components/districts/barn/`:

| File | Role |
|------|------|
| `BarnPanel.tsx` | View switch: `main` \| `detail` \| `offer` |
| `PetdexGrid.tsx` | Ten base slots, three display states (unowned silhouette + "???", base-only, evolved) |
| `PetdexDetail.tsx` | Level + XP bar, floor note, effect + current value, evolution status, default-party toggle |
| `PartyBar.tsx` | Default party with each pet's live contribution, Hero XP, floor, slot usage |
| `CompanionOffer.tsx` | The two-creature choice |
| `WildsSection.tsx` | Into the Wilds mission cards (enlist / status) |

Sprites are in `src/assets/companions/{id}.png` (**copied 2026-12-27**, all 20, 192×192;
numeric ids preserved as the DB key). Load with a Vite glob import, `image-rendering: pixelated`; silhouettes via
`filter: brightness(0); opacity: 0.5`.

Theme note: each companion carries a `hue`, so the detail/roster cards must be
checked in light mode and the color-blind themes — ten hues at
`oklch(84% 0.08 <hue>)` will not all clear contrast on a light background. Unlike
the tile types (§1.2a), companion hue is **decorative only**: the sprite and name
identify the creature, so these need a contrast fix, not a distinguishability
one. Simplest approach is to derive card text from the theme's own
`--parchment`/`--text-muted` and let the hue live only in the border and
background wash, clamped via `oklch(from … )` against `--bg-card`.

### 2.7a Mission throughput — already general, with two gaps

S2 leans on pooled claims as a load-bearing design element ("missions should be
meaningful, not something on the side"), so this was verified against the code
rather than assumed. **Early claim reclaim already applies to every mission
type** — there is no casino gate anywhere:

- `tickSlotStatuses` (`functions/src/index.ts`) loops all `inprogress` missions
  regardless of `mission.type` and nulls `players/{pid}/activeMissions/{id}` once
  a participant's slots are all terminal.
- `enlistInMission` / `claimMissionSlot` gate on `heldClaimCount >= MISSION_CLAIM_CAPACITY`,
  type-agnostically.
- `completeMission` clears the claim for everyone at settle.

So **no new work is required** for Patrol / Basic Training / Into the Wilds to pool
claims the way casino tables do. Two real gaps to close, though, now that this is
depended upon rather than incidental:

1. **Reclaim requires a Cheesetracker link.** The loop starts
   `if (mission.state !== 'inprogress' || !mission.cheese) continue;` — a cohort
   with no `cheese` link never syncs and therefore **never auto-reclaims**, so
   its claims stick until settle. **Fix: change the admin warn from "no room
   link" to "no cheese link."** The cheese link is set immediately after the
   room, so it's the strictly stronger signal — and it's the one the sync
   actually depends on.
2. **No self-heal.** `if (!hasActiveSlots(allSlots)) continue;` skips a mission
   whose stored statuses are *already* all terminal, so reclaim only fires on the
   tick where the last slot flips. A claim that survives that tick — admin
   manually set statuses, or a claim re-added afterwards — is never reclaimed.
   Fix: run the reclaim check **before** the `hasActiveSlots` bail.

> **Both gaps apply identically to tile Challenges.** The tile loop in
> `tickSlotStatuses` ([functions/src/index.ts:2785](../functions/src/index.ts#L2785),
> [:2792](../functions/src/index.ts#L2792)) has the same `!cheeseId` and
> `!hasActiveSlots` bails wrapping the **adventurer-free** block — so an
> adventurer can stay stuck `busy` on a tile for exactly the same two reasons.
> Apply both fixes symmetrically to the tile and mission loops; the tile version
> keys off `tile.cheese` / `tile.cheese2` per room.

**Admin warn-count change** (`App.tsx`, `adminWarnCount`): both the tile branch
(`if (!tile.link) return true;`) and the mission branch (`if (!m.link) return true;`)
switch from `link` to `cheese` — and the tile branch must check `cheese2` as well
when the tile is bifurcated, since room 2 syncs independently.

**A `restricted` player is exempt from early reclaim — and it is now live code.**
`playerStatus` / `releasesClaimsEarly`
([gameLogic.ts:66](../src/lib/gameLogic.ts#L66)) landed with the casino season:
a restricted player keeps holding their claim until the *world* resolves, rather
than the moment their own slots go terminal. Every early-release site gates on
`releasesClaimsEarly`, and `tickSlotStatuses` inlines the same check. The two
gap fixes above must preserve that — in particular, moving the reclaim check
above the `hasActiveSlots` bail must not let it bypass the restricted gate.

Note the split of responsibilities for §0.5's join callables: **`disabled` blocks
joining outright; `restricted` does not.** A restricted player enlists, plays and
settles normally — the penalty is purely that the claim comes back late.

**Capacity interaction.** With reclaim general, `MISSION_CLAIM_CAPACITY` 1 means
"one *unfinished* mission at a time, plus any number settling" — a player starts
their next cohort as soon as their own slots go terminal, not at settle. If ten
Into the Wilds runs still proves tight in playtest, the lever is the **Advisor**
level-up (capacity → 2, decision 10), not the 500 GP price.

### 2.8 Rules & functions

`database.rules.json`, under `seasons/$seasonId/players/$playerId`:

| Path | Write |
|------|-------|
| `party` | owner or admin; validate: array of numbers, length ≤ `COMPANION_MAX_SLOTS` |
| tile `adventurers/$advId/party` | **callables only**: pin it in the `$advId` `.validate` like `yamlAt`, because the owner can write that node |
| `companions/$baseId/xp` | **admin only** (tile completion is an admin action; Into the Wilds goes through the Admin SDK) |
| `companionOffers` | **`.write: false`** — Cloud Functions only |

New/changed functions:

- `claimCompanionOffer` — new callable.
- `onMissionComplete` — rolls Into the Wilds offers.
- `enlistInMission` — Into the Wilds gold gate (charge only; `standDownFromMission`
  needs no change, since nothing is refunded).
- `functions/src/companions.ts` — server mirror of the level thresholds, floor
  math and the ten defs. **Add to the dual-copy list in `CLAUDE.md`** alongside
  `ITEM_COSTS` and `casinoEngine.ts`.

### 2.8a Implementation check (2026-12-27)

The roster, sprites, levels, floor, effects, rewards and offer rules are settled. These
gaps turned up when checking the plan against the code.

**Work the sections above don't mention**

- **The server needs the player level curve.** Party size depends on level 10, and
  `functions/` has no level math. A database rule can only cap a party at 5, so the join
  and enlist callables must check party size, ownership and repeats. Followers need the
  same mirror.
- **Changing a party after joining needs a callable**, allowed only while the challenge
  is `available` or the mission is `forming`. A smaller allowance can put an attached
  config over its limits, so the picker should re-show the warning. Limits stay advisory.
- **Three config checks must read the party**, not only the player: `JoinChallengeForm`,
  `CasinoTable` (which subscribes to `feats` alone) and the host's `YamlReview`.
- **Check Count can't be screened.** Nothing knows a game's check count from its config.
  Show the raised limit to the player and to the host in `YamlReview`.
- **`playerReset` must clear** `companions`, `party` and `companionOffers`.
- **A trigger can fire twice.** `onMissionComplete` must not re-roll an offer that exists
  or was claimed, so `claimCompanionOffer` should mark the offer claimed, not delete it,
  and claim it in a transaction.

**Defaults to build unless changed**

- Reward percentages use the companion's level **before** that challenge's XP is added.
- Companions earn the XP the player actually receives, after any merc's share.
- Mercs bring no companions. Islands have no party, as with feats.
- Casino tables take a party like any other mission.
- With two offers waiting, both can show the same new companion. The second pick is then
  a duplicate, so a full set can take more than ten runs.

**Needs a decision**

1. Can the same companion be in two parties at once? Players can hold several challenges
   and missions, so this decides whether a full set is worth having.
2. Can someone who claims a kicked player's slot bring companions? The config is already
   fixed, so only the XP and gold effects and companion XP would matter.
3. Does someone who claims an Into the Wilds slot get the companion offer? They did not
   pay the 500 gold.

### 2.9 Help

New `SectionCompanions` (catching, levelling, the floor, evolution, party slots,
the effect table). `SectionYaml` gains companion-driven values in place of the
retired feat values, including the Check Count interaction with the 2,000-check
ceiling and `agile`.

---

## Phase 3 — Dungeons & the Tower

### 3.0 Deviations from the dungeon design bundle

The dungeon bundle predates the map design and disagrees with it in seventeen
places. **The map design wins in every case.** Catalogued so nothing is
silently inherited from `maze.jsx` / `app.jsx`:

| # | Dungeon bundle says | Resolution (authoritative) |
|---|---------------------|----------------------------|
| D1 | Surface is 5×7, start is Town Center **D3** | **6 rows × 7 cols**, start is Castle **D6** |
| D2 | Four **Towns** at B2/D1/G4/C5 | **No towns in S2** |
| D3 | Dungeons hardcoded G1/A4/E5, Tower G5 | **Seeded**; dungeons at distance 3/5/7, Tower at 8 |
| D4 | ≥3 from start, ≥4 between dungeons, **Tower exempt** | Exact bands, **≥3 spacing including the Tower** |
| D5 | *"No Elites live on the surface anymore"* | **3 surface elites** (interior, ≥3 from Castle, non-adjacent) |
| D6 | **1 orb per dungeon, 3 total** | **9 orbs**: 3 surface + **2 per dungeon** |
| D7 | Tower sealed until 3/3, then **all floors open** | **3 → F1, 5 → F2, 7 → F3** |
| D8 | Orbs Sunfire / Tideglass / Emberheart | The **nine elemental orbs** |
| D9 | **One** true path, Elite at BFS-farthest cell | **Two** true paths in dungeons, one Elite each |
| D10 | `minPathLength` 10 | **≥8** per true path |
| D11 | Floor 3 penultimate is a regular tile | **Elites gate F1 and F2**; F3's terminal is the boss alone |
| D12 | No treasure paths or chests | **2 treasure dead-ends** per dungeon and per floor |
| D13 | Hardcoded stats (battle 4/60/75, elite 8/200/240, boss 12/600/800) | **Seeded `generateTileStats`** |
| D14 | Boss is "The Sorcerer" 🧙 | **Kept** — S2 fights the Sorcerer |
| D15 | Dungeons 4×6, floors 5×5 | **Dungeons 5×7**, floors 5×5 |
| D16 | Portal side is a global tweak | Dungeons: seeded non-corner edge. Tower F1: **bottom-middle**; F2/F3: **the stairs cell below** |
| D17 | State resets when the seed changes | **Firebase-persisted**; layout frozen once any tile leaves `hidden` |

Two mechanics from the bundle are **kept as-is** — they conflict with nothing:

- **Wall-respecting cascade.** Completing a tile reveals neighbours only through
  *open* edges. This is a different adjacency rule from the surface's
  `getAdjCoords` and is the core of the whole feature.
- **Progressive wall reveal.** Walls render only adjacent to already-revealed
  tiles, so the maze is discovered rather than displayed. This is what makes the
  two-true-paths choice meaningful — players cannot see which branch holds which
  Elite, or which dead-end holds a Chest.

### 3.1 Maze generation (`src/lib/mazeGen.ts`)

Ported from `maze.jsx` (recursive-backtracking carve + BFS), then extended for
the multi-path constraints. All layout is **derived from the season seed**, never
stored — only the seed and the freeze flag persist.

**Dungeon — 5 rows × 7 cols (35 cells):**

1. Carve a perfect maze (spanning tree; every cell reachable, no loops).
2. **Portal** — seeded pick among non-corner edge cells.
3. BFS from the portal → depth + parent for every cell.
4. **Two Elite terminals**: both must be **leaves**, each ≥**8** moves from the
   portal, and their root paths must share a prefix of ≤**3 cells** (including
   the portal — so they diverge by the 4th cell at the latest).
5. **Two Chest terminals**: both **leaves**, each ≥**6** moves, pairwise shared
   prefix ≤**2 cells**, and ≤**3 cells** shared with *either* true path.
6. **Two decoy stubs**: 1–2 cells branching off any path, terminating in nothing.
7. Every cell not on a path and not a stub becomes **impassable rock**.
8. **Assign types** to the challenge cells: the two true-path terminals are
   Elites; **5 cells are Puzzles** (seeded pick among the remaining challenge
   cells); everything else is a Battle (decision 25).
9. Reject and reseed if any constraint fails (bounded attempt loop, as the
   bundle's `generateDungeon` already does).

**Tower floor — 5 rows × 5 cols (25 cells):** same, but **one** true path
(min **8**), one Elite terminal (F1/F2) or the **Sorcerer** (F3), two Chest
terminals, **one** decoy stub, and **4 Puzzles** per floor.

> Because a perfect maze is a tree, "overlap" between two root paths is exactly
> their shared prefix — so every constraint above reduces to a lowest-common-
> ancestor depth check. Constraint 4 is `depth(LCA(e1,e2)) ≤ 2`; constraint 5 is
> `depth(LCA(t1,t2)) ≤ 1` and `depth(LCA(tᵢ,eⱼ)) ≤ 2`. Implement it that way —
> it's O(1) per pair and far clearer than set intersection.

**Tower floors generate sequentially.** Floor 1's portal is bottom-middle;
Floor 2's portal is *the cell where Floor 1's stairs sit*, and likewise F2→F3.
Interior portals are why the true-path minimum drops to 8 (decision 26) — a
centre start has a shorter maximum depth than an edge start.

### 3.2 Content volume

With decision 27 (only path cells are challenges) and the fixed puzzle counts of
decision 25:

| Area | Cells | Elite | Puzzle | Battle | Challenges |
|------|-------|-------|--------|--------|-----------|
| Surface | 42 | 3 | 12 | 22 | **37** |
| Dungeon ×3 | 35 each | 2 each = 6 | 5 each = 15 | ~15 each = ~45 | ~**66** |
| Tower F1 / F2 | 25 each | 1 each = 2 | 4 each = 8 | ~9 each = ~18 | ~**28** |
| Tower F3 | 25 | boss | 4 | ~10 | ~**15** |
| Mimics | — | — | 2 | — | **2** |
| **Total** | | **11** | **41** | **~95** | **~148** |

Against S1's 35. The surface was shrunk from 7×7 to 6×7 specifically to absorb
this. Portals and un-triggered chests are **not** challenges and are excluded;
the two Mimics are counted as Puzzles because that is what they become
(§3.5).

**Hand-authored: 52 tiles** — the 11 elites and all 41 puzzles (§6 of the
[traits plan](season-2-traits-plan.md)). The ~95 battles are generated. For
scale, S1 hand-authored 31 (16 battles + 9 puzzles + 5 elites + boss), so this
is ~1.7× S1's authoring load — heavier per tile, since puzzles and elites carry
more design thought than battles do.

### 3.3 Data shape — interiors live in the MAIN `tiles` map

> **This section was reversed.** It originally put interiors in a separate
> `seasons/{id}/dungeons/…` tree, to stop existing loops seeing ~108 extra
> tiles. That rationale did not survive contact with the server work the casino
> season has since landed — see the audit below.

```
seasons/{id}/tiles/{coord}            // ALL challenges: surface AND interior
seasons/{id}/dungeons/{surfaceCoord}  // container metadata only
  meta:   { seed, name, portal: "r_c", frozen: boolean }
  chests/{r_c}: DungeonChest
seasons/{id}/tower/{floor}             // floor = 1 | 2 | 3
  meta:   { seed, name, portal: "r_c", stairs: "r_c", frozen: boolean }
  chests/{r_c}: DungeonChest
```

**Coord scheme.** An interior coord carries its world in the key, so one lookup
tells you where a tile lives and nothing can collide with a surface coord
(`A1`–`G6`, which never contain `:`):

| World | Coord | Example |
|-------|-------|---------|
| Surface | `{col}{row}` | `D4` |
| Dungeon interior | `{surfaceCoord}:{r}_{c}` | `G1:2_3` |
| Tower interior | `T{floor}:{r}_{c}` | `T1:0_2` |

`:` and `_` are both legal RTDB key characters. One helper —
`parseWorldCoord(coord)` → `{ world: 'surface' } | { world: 'dungeon', at, r, c }
| { world: 'tower', floor, r, c }` — is the only place that scheme is decoded.

**Why this reversed.** Nine of the ten loops over the tiles map *want* interiors;
one needs scoping; none break. Audited:

| Consumer | With interiors in the map |
|---|---|
| `tickSlotStatuses` (`sp(seasonId,'tiles')`) | ✅ **required** — interiors get Cheesetracker sync and adventurer auto-free |
| `onTileComplete` (`tiles/{coord}/state`) | ✅ **required** — interior completions reach `profiles/` |
| `roomProgress` sampling · `roomTelemetry/{season}/tiles/{id}` | ✅ works unchanged; the compound coord is just an id |
| `statusReport` / Report tab | ✅ wanted — interiors are real rooms needing chasing |
| `ChallengesPage`, `AdminDashboard`, `App` warn counts | ✅ wanted |
| `OrbsPage` elite scan | ✅ **this is how dungeon-elite orbs get assigned** — no special case needed |
| `agendaHelpers` | ✅ wanted — an adventurer inside a dungeon belongs on the agenda |
| `getFeatWarnings` double-assignment scan | ✅ wanted |
| `renameAdventurer` name propagation | ✅ wanted |
| `computeRecalcUpdates` | ⚠️ **must be scoped** — see below |
| `MapGrid` / `MapGridPanel` | ✅ unaffected — they iterate board geometry and look tiles up BY coord, never over the map |

Keeping the separate tree would have meant adding a third branch to five
independent server systems, each one a place to forget. Two of those — slot sync
and adventurer-free — are not optional polish: without them an interior
challenge can never resolve.

**The one real cost: `computeRecalcUpdates` must be scoped to one world.** It
iterates the whole tiles map and derives `available` from adjacency, and the
three world kinds have *different* adjacency (surface = orthogonal with
pass-through; interior = wall-aware). Callers pass only that world's tiles, and
the matching `Adjacency` (§3.4). Mixing them would let a surface tile reveal
through a dungeon wall.

Challenges inside behave **identically** to surface challenges: adventurers from
the same pool, slots, YAML, traits, claimable slots, Cheesetracker sync, status
reports, companion parties (battle/puzzle typing applies normally; elite counts
as battle). Interior joins go through the same `joinChallenge` /
`claimChallengeSlot` callables (§0.5.2) — the compound coord IS the
`containerId`, so no extra argument is needed and the Storage path falls out for
free.

**A dungeon is a container, not a world.** Each interior challenge is its own
world for the admin board, the status report and settle purposes — *"every slot
Goaled/Done"*, exactly like a mission (`missionSettleBlockers`). The dungeon
groups them for **progress display only** (the two orb glyphs, the §3.6
completion rule). Nothing treats a dungeon as a single settleable unit.
### 3.4 Wall-aware cascade

`computeRecalcUpdates` (§1.4) takes a pluggable adjacency. Phase 3 adds a second
implementation:

```ts
// Surface: orthogonal neighbours, dungeon/tower tiles are pass-through.
// Interior: only neighbours through an OPEN edge; rock is never revealed.
type Adjacency = (coord: string) => string[];
```

Interior rules: rock cells never leave `hidden`; the portal starts `complete`;
its open-edge neighbours start `available`. Chest cells are revealed by the
cascade but are not challenges — reaching `available` is what stamps
`revealedAt` and starts the 24-hour clock.

### 3.5 Chests, tiers and Mimics

**Timer.** A chest's predecessor completing → chest becomes `available` →
`revealedAt` stamped → `opensAt = revealedAt + 24h`.

**Tiering** is evaluated **at settle time**, not at reveal — the 24-hour window
is a deliberate last call, and joining or finishing during it improves a
player's tier.

| Tier | Condition | Gold per path tile |
|------|-----------|--------------------|
| **high** | completed ≥1 challenge **on this chest's treasure path** | `randInt(15, 25)` |
| **medium** | completed ≥1 challenge elsewhere in this dungeon/floor | `randInt(10, 15)` |
| **low** | ≥1 challenge **in progress** here, none completed | `randInt(5, 10)` |
| **none** | no participation | — |

Payout is **summed per tile**, not one roll times the length:
`gold = Σᵢ₌₁..pathTiles randInt(lo, hi)` — smoother distribution, less swingy.
`pathTiles` counts the **challenge cells** on that treasure path (excludes the
portal and the chest itself), so a minimum 6-move path pays 5 tiles: high
75–125 GP, medium 50–75, low 25–50.

**Gold only.** No XP, no companion or feat multipliers — this is a participation
payout, not a challenge reward (decision / Q12).

Tiers are **per chest**, so a player can be `high` on one chest and `medium` on
the other in the same dungeon. That is the point: it rewards exploring the branch
that turned out not to be the "real" path.

**Mimics.** Two, both seeded: one among the **6 dungeon chests**, one among the
**4 chests on Tower Floors 1–2**. A Mimic is **indistinguishable from an ordinary
Chest** to players until its timer fires. At `opensAt` it does *not* settle —
instead it flips to a live **Puzzle challenge**.

- The Mimic's challenge content (name, room link, tracker, slot roster) is
  **authored in advance** by the admin and hidden until reveal, so the flip can
  happen at any hour without blocking players.
- On defeat: normal challenge rewards to its participants, **plus** the chest
  payout to everyone, tiered **at defeat time**.
- Because fighting the Mimic is itself "a challenge on this treasure path",
  every Mimic participant lands in **`high`** — including players who had no
  prior involvement with that dungeon.
- `adminForceSettleChest` is the escape hatch if a Mimic is never defeated.

### 3.6 Navigation & views

Mirrors the Casino district's view swap (§1.9) rather than a modal — a dungeon
is a full board, not a panel.

- `App.tsx` gains `interiorView: { kind: 'dungeon', coord } | { kind: 'tower', floor } | null`.
  When set, the surface `MapGrid` + district ward are replaced by `MazeView`.
- **`MazeView.tsx`** — renders one maze: wall layer (SVG, progressive reveal),
  tile layer, top bar with **← Return to Surface**, and a floor-pip HUD in the
  Tower.
- **Entering** — the surface dungeon tile is enterable as soon as it is revealed
  (no orb requirement). Tower floor N requires `TOWER_FLOOR_ORBS[N-1]` orbs.
- **Portal tile** — clicking it returns to the surface (Floor 1) or descends a
  floor (F2/F3). Players may **freely ascend and descend**.
- **Stairs tile** (F1/F2 terminal) — climbs to the next floor. It sits behind
  that floor's Elite on the true path, so the Elite genuinely gates the climb.
- **Interior tile lightbox** reuses the surface `TileLightbox` wholesale
  (challenges are identical); it gains `portal`, `stairs`, `chest` and `boss`
  branches.

**Dungeon completion** requires **both Elites felled *and* both Chests settled**
(a Mimic counts as settled once defeated). Only then does the surface tile go
`complete` and drop its two orb glyphs.

**Season end.** The Sorcerer falling on Floor 3 flips the surface Tower tile to a
**Conquered** state with a crown. **No automatic season-status change** — forming
challenges and missions are left to finish, and the admin moves the season to
`closing` by hand (decision 31).

### 3.7 Cloud Functions

Chests move gold, so they are server-authoritative:

| Function | Trigger | Purpose |
|----------|---------|---------|
| `tickDungeonChests` | Scheduled, every 15 min | Settle chests past `opensAt`; for a Mimic, flip its tile to `available` and stamp `mimicRevealedAt` instead |
| `onInteriorTileComplete` | DB write on the interior tile `state` | Interior analogue of `onTileComplete` — profile snapshots, orb grants on Elite kills, and settling a Mimic's chest on defeat |
| `adminForceSettleChest` | Callable (admin) | Escape hatch for an undefeated Mimic or a stuck chest |

Rules: `dungeons/**/chests` and `tower/**/chests` are **`.write: false`** —
functions only. Interior `tiles` mirror the surface tile rules, plus a guard that
rock and chest cells reject adventurer writes.

### 3.8 Admin

- **Map** tab gains a dungeon/Tower selector that renders the interior grid with
  the same tile editor as the surface.
- Mimic authoring: the chosen Mimic cells surface in the admin UI (marked) so
  their Puzzle content can be filled in before reveal.
- Layout **freeze**: once any interior tile leaves `hidden`, regeneration is
  refused. Regenerating Tower Floor 1 invalidates Floors 2 and 3 (their portals
  derive from it) — the admin action must refuse or cascade explicitly.


### 3.9 World-shaped infrastructure interiors plug into

The casino season grew a body of code that assumes exactly **two** kinds of
world — mission and tile. Interiors are a third, and §3.3 makes them tiles so
most of it applies for free. What still needs doing, and what must NOT be
rebuilt in parallel:

**Extend, never duplicate — `WorldScope`.** `missionScope` / `tileScope` /
`worldSlotReport` ([statusReport.ts](../src/lib/statusReport.ts)) build "the set
of slots a world is judged over" once, shared by the report and the admin room
peek. Its own header warns that a second construction differing *even slightly*
silently changes verdicts — `allIdle60` and both last-player warnings compare a
slot against every other slot in that list. Interiors are ordinary tiles under
§3.3, so `tileScope` already covers them; do not add a fourth.

**Room telemetry needs no new path.** `roomTelemetry/{seasonId}/tiles/{id}/{room}`
takes the compound coord as `{id}` unchanged. `roomProgress` sampling likewise
writes to `tiles/{coord}/roomProgress`. Both work the moment interiors are
tiles — which is most of why they are.

**Room health** (`roomHealth`, `worstRoomTier`) applies per interior challenge,
not per dungeon (decision 36).

**Bifurcated interiors.** `roomProgress2` and the room-2 telemetry branch exist
for bifurcated tiles. Nothing stops an interior challenge carrying `bifurcated`,
and it costs nothing to allow — but it doubles that cell's rooms inside a maze
that is already 20-odd challenges. Worth deciding during authoring rather than
in code; the machinery does not care either way.

**APworld eras reset.** `sourcedGameLists` scopes to the active season, so every
game reads `NEW` again on S2's first tables. Documented behaviour, not a bug —
but it will look like one on launch day if the host is not expecting it.

---

## Outskirts missions — design pending

> **STATUS: rules decided (2026-12-26), reward weights open.** Not built. The
> weights wait on the trait difficulty numbers, and the build waits on the
> [dependencies](#dependencies) below.

### Decided

Outskirts missions are created **by players**, in three tiers unlocked by level.
**Any player may join any of them**; only creating one is level-gated.

| | City | Kingdom | Island |
|---|---|---|---|
| Level to create | 4+ | 6+ | 8+ |
| What it is | A normal mission with a rule bent | The same, more relaxed | A player's own Archipelago, shown as an RPelago mission |
| Large changes | 1 | 1–3 | n/a, the host sets the rules |
| Traits | 1–2 | 1–5 | n/a |
| Release / Collect / Hint | One of 3 presets | Each set separately | n/a |
| Seats | 5–8 | 5–16 | The host decides |
| Decay per seat | 24h, 30h or 36h | 24h, 30h or 36h | None |
| XP / gold | Computed from the choices | Computed from the choices | Flat amount set at approval; the host gets a multiple |
| Uses a mission claim | Everyone seated | Everyone seated | **The host only** |
| Admin approval before it is visible | No | **Yes** | **Yes** |
| Settlement | As a normal mission | As a normal mission | Manual, by the admin |

- **The large changes** are:
  - allow Keymaster's Keep;
  - allow Manuals;
  - the maximum games per player;
  - the maximum total checks;
  - a looser cap on excluded locations (starting items and hints belong to the Wounded
    trait, see [traits plan §3b](season-2-traits-plan.md#3b-new-traits--draft));
  - the meta-game share, raised from 50% to **at most 75%**;
  - a required genre or theme.
- **Reward follows the choices.** Large changes, traits and the room-settings
  preset together set what a City or Kingdom mission pays, on a base that grows with
  the number of players at deploy.
- **Island hosts write their own description**, since the mission is not one
  RPelago knows anything about.
- **An Island host is paid a multiple** (below), for the work and for a claim that
  stays busy for the whole mission. So the claim is **not** released early when their own
  slots finish, unlike every other claim.
- **Outskirts retire Patrol.** They are meant to be a more enjoyable mix than one
  generic repeatable mission. See [Retiring Patrol](#retiring-patrol).

**Creating one**

- **Nobody can create one at launch, and that is intended.** Outskirts are a step
  up from the opening missions: Basic Training, Into the Wilds and the Casino. No
  admin-seeded City missions are needed.
  ⚠️ On the **current** curve this is not quite true: the 10% S1 carry-over starts
  one player at 446 XP, which is level 3 (300 XP). The
  [draft S2 curve](#s2-level-curve--draft) puts level 3 at 500, and City now needs level 4.
- **One hosted Outskirts mission per player at a time, across all three tiers**,
  whatever their claim capacity. This is its own check; the claim does not cover
  it once the Advisor raises capacity.
- **City opens immediately. Kingdom and Island need admin approval** before they
  are visible.
- **The admin runs City and Kingdom rooms** as today: review configs, generate,
  sync, kick, settle. The creator picks the options, can lower the seat count, and
  plays a seat.

**City and Kingdom rules**

- **Reward is signed.** Each trait and change carries a weight: harder raises the
  reward, easier lowers it, and most rule bends are **neutral**. KMK and Manuals
  are neutral too: they are usually left out because they make a mission longer,
  not harder.
- **KMK and Manuals, when allowed, are limited to one per player.**
- **Maximum games per player** can be set up to 8 (normally 5), as one large change.
  **The creator cannot set a minimum**: Horde is how a mission requires more games.
- **Traits count one pick each, whatever their level.** The level shows up in the
  reward instead.
- **City presets:** Standard (Release on, Collect off, 10% hints), Relaxed (both
  on, 5%), Strict (both off, 15%). Kingdom sets each of the three separately, and may
  also use the custom (`special`) setting for Release and Collect.
- **The creator picks the seats and the decay speed**: fast (24h), average (30h) or
  slow (36h). Decay is always one seat per window, at any size.
- **The creator or admin can lower the seat count any time before it deploys.**
  This is the answer to a big mission filling slowly: 16 seats with 6
  players would wait 10 windows (10 to 15 days), and cutting it to 12 takes 4 of
  those off. It can only go down, and never below the players already seated;
  lowering it to that number starts the mission.
- **Numeric ranges.** Maximum total checks: up to 5,000 (normally 2,000). The
  minimum stays at 50: Sturdy raises it, and Agile lowers the maximum. Excluded
  locations: up to 3× the normal cap. Kingdom hint cost: 5–25%.
- **A Kingdom allowing both KMK and Manuals** lets each player bring one of each.
- **Every trait is eligible except Bifurcated**, which splits the world into two
  rooms.
- **If the creator leaves before it deploys**, the mission carries on as long as
  anyone else is seated.
- **Never bendable:** the blanket `Everything` / `Everywhere` block and the
  progression-balancing ceiling.

**Island**

- **The roster can be matched to RPelago players later.** The host runs the
  Archipelago their own way, and participants are linked to player records
  afterwards so rewards can be paid. Joining inside RPelago is not a precondition.
- **At most 3 active Islands at once**, season-wide. This is a tunable number, to
  raise if they prove popular.
- **The host's claim is taken at approval.**
- **The host submits the roster** as Discord handles, and the admin confirms it at
  settlement.
- **A participant is paid for reaching their goal**, a flat amount the admin sets
  at approval. Nothing is paid until the world itself settles.
- **The host's payout scales with the size of the mission**, as a multiple of the
  participant amount:

  | Players | Host multiplier |
  |---|---|
  | 8 or fewer | 2× |
  | 9–16 | 2.5× |
  | 17 or more | 3× |

  This is the host's whole payout, not an extra on top of a participant's share.
  Size is everyone on the confirmed roster except the host, goaled or not.
- **Tracking**: the host supplies a room or tracker link. We sync it to show
  progress, but it stays out of the status report and charges no incidents.
- **After approval the host may change** the description and the roster.
  Description edits are logged.
- **If the host abandons it**, the admin may still pay the players who finished.
  The host is paid nothing.
- **With 3 already active, a fourth can still be proposed** and waits unapproved.
  Pending proposals do not count toward the 3, but do count as that host's one
  Outskirts mission.

**All tiers**

- **Restricted players** may join any tier but may not create one.
- **Mercs** follow the normal rules in City and Kingdom. Islands have none.
- **They appear in the Town Hall**, in Patrol's place.

### Remaining work

The rules above are settled. What is left is approving the **reward weights**. A
first draft covering traits, large changes, Release / Collect / Hint and the floor
and ceiling per tier is in the [traits plan §3a](season-2-traits-plan.md).

### Dependencies

- **Trait difficulty weights** (traits plan §10) are the same numbers the City and
  Kingdom reward formula needs. Set them once, and allow **negative** weights:
  some traits make a mission easier.
- **The S2 level curve** decides how soon each tier unlocks. The server has no
  level math today, and a level-gated create call needs it. So does the Advisor.
- **Config at enlist (§0.5.10)** comes first. City and Kingdom are that flow with
  different limits passed in.
- **The economy retune** should include the reward formula and the host bonus.

### Engineering notes for when it is built

- **Store the choices on the mission, frozen at creation**, along with the reward
  they produced. Config screening, slot validation and the rules text all read
  that record, so what a player is told and what they are checked against cannot
  drift. The server computes the reward; the client only previews it.
- **Three existing limits need to accept it**: `checkBannedGames` (KMK / Manuals,
  which has no exception path today), the 1–5 slot rule (`assertSlotsValid`,
  `MAX_SLOTS`) and the advisory caps (`checkYamlLimits`, which already takes its
  limits as an argument). **Check counts are not screened anywhere**; that limit is
  rules text the admin enforces by hand, so a bend to it is text only.
- **Mission traits still use the S1 `{ value }` shape**, and the random target
  rolls (Stunning, Taunt, Thief) exist only for tiles. Leveled traits on missions
  are new work.
- **City and Kingdom fit the ordinary mission lifecycle. Island does not**: it
  needs a proposed / approved step, no config, no automatic deploy, and
  settlement from an admin-confirmed roster. Consider two mission types.
- **A new `GMMissionType` inherits every mission path silently** (the finale's
  lesson in CLAUDE.md). Every callable and helper that branches on `m.type` must
  decide explicitly:
  - enlist / stand-down / kick / claim;
  - `missionPendingAction`;
  - `deployMission`, which must **not** spawn a replacement: these are created on
    demand;
  - `completeMission`;
  - `tickSlotStatuses`, including the early claim release an Island host is
    exempt from;
  - the profile triggers.
- **Lowering seats is a new control for the admin too.** Today the admin can only
  force-deploy; nothing edits `baseMax`. Treat the number entered as the seats
  open **now**: `baseMax` is the starting figure that decay is subtracted from, so
  setting it to 15 directly after 3 windows would leave 12. Lower `baseMax` by the
  same amount instead. It must be a callable that checks the creator, re-reads the
  seated count, and runs the deploy check afterwards.
- **Decay speed is per mission**, so it needs the stamped `decayHours` from §2.6.
  That plumbing is already planned and is on hold for the casino season.
- **Games per player must agree with Horde**: a Horde floor above the chosen
  maximum is unjoinable, so refuse that combination at creation.
- **Island joiners hold no claim**, which is the finale's `holdsMissionClaim`
  precedent, but here it differs by seat within one mission.
- `MISSION_DEFS` and anything keyed `Record<GMMissionType, …>` need entries.

### Retiring Patrol

- Stop creating it: `seedInitialMissions` no longer seeds it, and any Patrol still
  open at the switch must deploy without spawning a replacement.
- **Keep the `patrol` definition.** Archived S1 missions still render from it.
- **Into the Wilds must ship first.** It is still unbuilt (Phase 2), and with
  Outskirts locked at launch it and the Casino are the only repeatable missions.
  If S2 opens without it, keep Patrol until it lands.
- Mentions of Patrol elsewhere in this plan (§0.5.10, §2.6) describe the current
  code. Read them as "ordinary non-casino missions" once this ships.

## Testing

Extends `npm run test:unit` (`tests/lib`, `tests/casino`) and `npm run test:rules`.

**Phase 1**

- `tests/lib/board.test.ts` — both specs; coord round-trips; `getAdjRC` edges on
  5×7 and 6×7; `isEdgeTile`.
- `tests/lib/tileGenS2.test.ts` — **property test over ≥500 seeds**: exactly
  1 castle / 1 tower / 3 dungeons / 3 elites / 22 battle / 12 puzzle; tower at
  distance **8** (⇒ A1 or G1); dungeons at 3/5/7; all dungeon+tower pairs ≥3
  apart; every elite interior, ≥3 from the Castle, non-adjacent to another
  elite; every cell reachable from D6 under the pass-through cascade. Assert the
  generator **never fails to find a layout** — the d=7 band is tight enough that
  a naive non-backtracking pick would.
- `tests/lib/cascade.test.ts` — dungeon/tower pass-through reveal; fixpoint
  termination; S1 behaviour unchanged.
- Rules: adventurer writes rejected on dungeon/tower/castle tiles; global shop
  node read/write.
- **Theme audit** (manual, checklist in §1.2a): dungeon/tower/castle fg-on-bg
  contrast in the four light themes; deutan/protan/tritan simulation of the
  four accessibility themes; a monochrome pass confirming the lightness ladders
  above hold with six types instead of five.

**Phase 2**

- `tests/lib/companions.test.ts` — level boundaries (499/500, 1499/1500, …);
  floor behaviour as player XP rises; `grantCompanionXP` normalization;
  additive stacking of two same-effect pets; evolution at level 3;
  `companionSlots` cap.
- `tests/lib/companionRewards.test.ts` — battle vs puzzle typing (elite→battle,
  missions untyped); `Math.round` at the boundary; pets in the snapshot party
  earn exactly the player's XP; pets left behind earn nothing beyond the floor.
- `tests/lib/missionDecay.test.ts` — `decayWindowMs` reads the mission's stamped
  `decayHours`: casino still 36h, Into the Wilds 30h, Patrol/Basic 24h, and an
  unstamped legacy record falls back to 24h. Guard against the regression this
  replaces (a hardcoded `type === 'casino'` ternary silently ignoring the def).
- Rules: `companionOffers` unwritable by clients; `companions/{id}/xp`
  unwritable by the owning player; `party` length cap.

**Phase 3**

- `tests/lib/mazeGen.test.ts` — **property test over ≥500 seeds per maze kind.**
  Dungeon: carve is a spanning tree (every cell reachable, no loops); both Elite
  terminals are leaves at ≥8 moves with `depth(LCA) ≤ 2`; both Chest terminals
  are leaves at ≥6 moves with `depth(LCA(t1,t2)) ≤ 1` and
  `depth(LCA(tᵢ,eⱼ)) ≤ 2`; exactly 2 decoy stubs of 1–2 cells; every non-path
  cell is rock; **exactly 5 Puzzles** among the challenge cells (4 per Tower
  floor), everything else Battle. Tower floor: same with one true path and one
  stub. **Assert the
  attempt loop always converges** — these constraints are tight in 35 and 25
  cells, and a silent `null` return would ship an empty dungeon.
- `tests/lib/towerChain.test.ts` — floors generate sequentially; F2's portal is
  F1's stairs cell, F3's is F2's; the chain is deterministic for a given seed;
  an interior portal still yields a ≥8 true path.
- `tests/lib/mazeCascade.test.ts` — reveal passes only through open edges; rock
  never leaves `hidden`; a chest is revealed by its predecessor completing;
  descending/re-entering preserves state.
- `tests/lib/chests.test.ts` — tier classification across all four tiers,
  including the boundary cases (in-progress-only ⇒ `low`; a completed challenge
  on the *other* treasure path ⇒ `medium`, not `high`); payout ranges per tier
  for a 5-tile path; per-tile summation, not one roll × length; tiering
  evaluated at settle time, so a completion during the 24h window promotes.
- `tests/lib/mimic.test.ts` — exactly 2 Mimics, one from the 6 dungeon chests
  and one from the 4 chests on Floors 1–2; selection is seed-deterministic; a
  Mimic does **not** settle at `opensAt` but goes live; on defeat every
  participant tiers `high`.
- Rules: chest nodes unwritable by clients; adventurer writes rejected on rock
  and chest cells; interior tiles otherwise accept the same writes as surface.

Regression check: load an archived S1 season and confirm the 5×7 board, towns,
boss tile, shop tiles, and historical feat multipliers all still render.

---

## Deploy order

Per `CLAUDE.md`, **functions before frontend**, and S2 stays a draft season
throughout so nothing is player-visible until launch.

1. `cd functions && npm run build` →
   `firebase deploy --only functions,database,storage` (new callables + RTDB
   rules + the `yaml/**` Storage rules must all exist before any client can
   upload a config or call a join callable).
2. Commit + push → Netlify builds and publishes the frontend.
3. Playtest as admin/alpha via `previewSeason('rpelago_s2')`.
4. Launch (`activeSeasonId` flip + `minClientVersion` bump) only after the S2
   gold-seed migration runs — deferred per decision 22, tracked on the launch
   checklist rather than here.

---

## Economy notes (inputs to the deferred balance pass)

Not a balance pass — just the S2 gold picture assembled in one place, since the
inflows and sinks are being designed in three separate phases and no single
document currently sees all of them.

> **Decided (2026-12-26): challenges pay ×1.5 and missions ×2**, in XP and gold,
> except casino gold, to handle expected inflation. With that included, challenges
> add 15 XP per required adventurer (S1: 5), and missions add 10 XP and 10 gold per
> player above 5. The gap is deliberate, to encourage play on the map. See
> [traits plan §3a](season-2-traits-plan.md).

**The casino is in line with the raised rewards; leave its gold alone** (checked
2026-12-26 against 465 settled non-finale seats):

| | XP | Gold |
|---|---|---|
| Average challenge | ~335 | ~505 |
| **Casino seat, 4.4 games on average** | ~140 (doubled) | **+233 net** |
| City, 5 players, Standard with light traits | 140 | 140 |
| Kingdom, 5 to 16 players | 120–520 | 120–520 |
| Into the Wilds | 120 | 120, less the 500 fee |

- Net gold depends on how many games a seat commits: about +63 for 2 games, +131 for
  3, +197 for 4 and +276 for 5.
- 80% of seats netted between +105 and +344. The worst lost 137.
- A map season pays penalty gambits in XP instead of gold, which takes about 20 to 40
  gold off a seat that plays one.
- It pays more gold than most other missions and only average XP, which suits a
  casino. Challenges still pay about twice as much of both.

**S2 runs hotter than S1 by design.** Three independent changes push gold up:

- **Casino payouts carry forward.** The S1.5 numbers are canonical and become
  S2's casino baseline (per [casino-season-1_5-plan.md](casino-season-1_5-plan.md)),
  but they were tuned for a season where the casino was the *entire* game. In S2
  it is one district of four, so the same per-table economics land on top of tile
  rewards, mission rewards and chests rather than replacing them. Players
  carrying a large S1.5 balance start ahead as well (`max(final, 250)`).
- **Chests** add roughly **1,200 GP** to a thorough player across the 12 chests
  (§3.5) — a brand-new source with no S1 equivalent.
- **Companions** are the largest new sink: **3,800 GP net** for the full set.

**Collecting all ten companions costs exactly 10 Into the Wilds runs.** The offer
algorithm draws `c2` from *unowned ids other than `c1`*, falling back only when
that set is empty — so an unowned creature is always on offer, including at 9/10
owned. There is no duplicate tax and no variance: 10 × 500 GP out, 10 × 120 GP
back, plus 1,200 XP. That is the floor, not a guarantee — the fee is never
refunded, so each stand-down adds another 500 GP to a player's total.

> **The binding constraint on a full companion set is mission throughput, not
> gold.** Into the Wilds is a real GM Mission (§2.6), so ten runs means ten cohorts.
> Pooled claims soften this considerably — a claim frees the moment a player's
> own slots go terminal, not at settle (§2.7a), so the practical limit is "one
> unfinished mission at a time" rather than "one mission at a time". Into the Wilds'
> `baseMax 6` / `decayHours 30` keeps cohorts rolling over faster than Casino.
> If ten runs still proves unreachable in playtest, the levers are the **Advisor**
> capacity bump and Into the Wilds' decay — **not** the 500 GP price.

**`npm run econ` does not cover this.** It models a casino table in isolation
from live engine values, which is still the right gate for ante/card/pot
changes. It cannot see tile rewards, chest payouts or companion costs, so the
season-level balance pass needs its own model. Worth building alongside the
XP/GP retune rather than stretching `econ` to do both.

---

## S2 level curve — DRAFT

> **STATUS: aims decided (2026-12-26), numbers are a first draft.** They move with
> the XP raise and with the level-up rewards, which are still being designed.

### Aims

- **Level 15 is the cap. Level 10 is roughly the average player** at season's end.
- **Players: 100–150% of the casino season.** 111 people played at least one casino
  table, so plan for about 110–165. S1 (26 active) was run in a side server and is
  not a guide to numbers.
- **toto00 does not start at level 3.** The 10% carry-over gives 446 XP, so level 3
  must sit above that.

### Challenge size

S1 paid out 235 challenge places to 26 players, about 9 each. S2 has about 147
challenges. At S1's sizes that is 915 places, or only 5 to 8 per player, so the map
would run out before the players did. Raising the sizes restores S1's rate:

| | S1 sizes (4–8, Elites 6–12) | **S2 (Battles 6–10, Puzzles 8–12, Elites 10–16)** |
|---|---|---|
| Adventurer places | 915 | **1,313** |
| Challenges each, 111 players | 8.2 | **11.8** |
| Challenges each, 135 players | 6.8 | **9.7** |
| Challenges each, 167 players | 5.5 | **7.9** |

Trade-off: bigger rooms take longer to fill, and one slow player holds up more people.

### Model players

An average challenge pays about 335 XP and 505 gold: 290 XP for a Battle, 370 for a
Puzzle and 475 for an Elite. An average mission pays about 140
XP and 180 gold, taking half of them as casino seats. These totals leave out the
starting 500 gold, any S1 carry-over, and Into the Wilds fees.

| Player | Challenges | Missions | XP | Final level | Gold |
|---|---|---|---|---|---|
| Devoted | 16 | 4 | 5,940 | **12** | 8,790 |
| Normal | 8 | 8 | 3,810 | **10** | 5,480 |
| Unlucky | 3 | 14 | 2,970 | **8** | 4,030 |
| Top (S1's busiest pace) | 25 | 12 | 10,090 | **15** | 14,780 |

- **Devoted**: plays the map first. S1's five busiest players did 14 to 25 challenges
  and 2 to 6 missions.
- **Normal**: about the same number of each. **Level 10 is set to this player.**
- **Unlucky**: rarely gets a challenge place, and fills the time with missions.
- The mix fits the map: 30 devoted, 70 normal and 35 unlucky players use 1,145 of the
  1,313 places.

### Draft curve

| Level | Total XP | Step | Unlocks (Outskirts) |
|---|---|---|---|
| 1 | 0 | | |
| 2 | 200 | 200 |  |
| 3 | 500 | 300 |  |
| 4 | 800 | 300 | City |
| 5 | 1,150 | 350 |  |
| 6 | 1,550 | 400 | Kingdom |
| 7 | 2,000 | 450 |  |
| 8 | 2,500 | 500 | Island |
| 9 | 3,000 | 500 |  |
| 10 | 3,600 | 600 |  |
| 11 | 4,300 | 700 |  |
| 12 | 5,200 | 900 |  |
| 13 | 6,300 | 1,100 |  |
| 14 | 7,600 | 1,300 |  |
| 15 | 9,000 | 1,400 |  |

- **When the tiers open for a normal player**: City after about 2 of each activity,
  Kingdom after 3 to 4 of each, Island after 5 to 6 of each. An unlucky player
  reaches Island late in the season.
- **A 16-player Kingdom at its ceiling (520 XP) can beat a 16-player Elite** with only
  Collect off (440). Accepted: it takes the hardest settings and a full room.
- Seven S1 players start at level 2 from the carry-over. Nobody starts higher.

### Building it

- **The curve must be per season.** `LEVEL_THRESHOLDS` is one constant, and archived
  S1 profiles read their level from it.
- `adventurerCountForLevel` grants adventurers automatically at levels 2, 4 and 6. S2
  replaces that with one automatic grant at 6 and follower picks at 2, 8 and 12 (see [S2 feats](#s2-feats--in-progress)).
- Companion XP floors derive from player XP (`playerXP / 6`), so raising XP moves
  them too.

---

## S2 feats — in progress

> **STATUS: five feats recorded (2026-12-26); more to come.** Not built. S1's
> feats stay retired (§1.10). This is a new set.

### Recent Games and Favorite Games

Two lists on a player's season profile, which the feats below read.

- **Recent Games**: the 10 most recently played games.
- **Favorite Games**: the 5 most played games this season, most plays first.

**Recent Games updates when a challenge or mission starts for the player.** The new
order is:

1. games just played that were **already on the list**, in the order they held;
2. games just played that are **new to it**, alphabetically;
3. everything else that was on the list, in its old order.

Anything past the 10th drops off. For example, starting a challenge with B, D, Zelda
and Celeste:

| | List |
|---|---|
| Before | A, B, C, D, E, F, G, H, I, J |
| After | **B, D, Celeste, Zelda**, A, C, E, F, G, H (I and J drop off) |

### What each level gives

| Level | Reward |
|---|---|
| 2 | **Follower** |
| 3 | Feat (Generalist and Specialist join the pool) |
| 4 | Host City Outskirts |
| 5 | Feat (Mentor I joins) |
| 6 | **+1 Adventurer** (everyone); host Kingdom Outskirts |
| 7 | Feat (Benefactor joins) |
| 8 | **Follower**; host Island Outskirts |
| 9 | Feat (Mentor II joins) |
| 10 | **+1 companion party slot** (2 → 3) |
| 11, 13, 15 | Feat |
| 12 | **Follower** |
| 14 | Nothing yet |

- **A feat pick at every odd level from 3**: 7 at level 15. A normal player (level 10)
  gets 4, an unlucky one (level 8) gets 3.
- **Everyone gets a second Adventurer at level 6.** It is not a pick, and does not stop
  a player from also picking Adventurer as a follower.
- **Everyone gets a third companion party slot at level 10.** It raises rewards a
  little: four companion effects add battle or puzzle XP or gold, so a third companion
  can add another.
- **A follower pick at levels 2, 8 and 12**, from the five below. ("Follower" is a
  working name.)
- Feats sit in **one pool that grows with level**: "from level" is when a feat joins.
- ⚠️ **The pool is too small so far.** Generalist and Specialist exclude each other, so
  after level 3 each pick has exactly one feat to take, and none at level 11 and up.
  It needs at least 3 more feats to fill every pick, and more than that for real
  choices.

### Followers

Everyone starts with **1 challenge slot** (one adventurer) and **1 mission slot** (the
guildmaster's claim). Level 6 adds a challenge slot for everyone. At levels 2, 8
and 12 a player picks one follower, with **no repeats**. A normal player (level 10)
ends with 2 of these 5, and level 12 gives a third:

| Follower | Extra slot | Bonus |
|---|---|---|
| **Adventurer** | +1 challenge | None |
| **Advisor** | +1 mission, any type | None |
| **Gambler** | +1 mission, Casino only | Casino fees cost 20% less, and 60% of what you pay goes to the pot (normally 40%) |
| **Outsider** | +1 mission, Outskirts only | +10% rewards from Outskirts missions |
| **Trainer** | +1 mission, Into the Wilds only | Into the Wilds costs 20% less (400 gold instead of 500), and companions earn +10% XP from it |

- **Gambler, worked through**: a 150 gold Blackjack seat costs 120, and the pot gets 72
  instead of 60. The player saves 30, the table gains 12, and the house keeps 48
  instead of 90.
- **Outsider has nothing to use at first.** No Outskirts exist until someone reaches
  level 4 and hosts one, so the level 2 pick screen should say so.
- **Outsider's +10%** covers XP and gold, on top of the final reward, so it can pass the
  +100% ceiling. It includes Islands, for hosts and participants. Its slot can hold an
  Island host's claim, and hosting stays limited to one at a time.
- **Gambler's discount** covers every fee: ante, reroll and Hold 'Em play-on. The gold
  needed to sit down drops to match.
- **Trainer's companion bonus** applies to each companion's share: 132 XP instead of 120
  for a run. The player's own XP is unchanged.
- **Challenge slots**: 1 at the start, 2 from level 6, and 3 for anyone who picks
  Adventurer. S1 reached 4.
- **Special slots fill before general ones**, so a Gambler's Casino table never takes
  their Advisor's slot needlessly.

### Feats

| Feat | From level | Effect | Exclusive with |
|---|---|---|---|
| **Generalist** | 3 | +5% XP on a challenge or mission when at least one submitted game is not in your Recent Games. Doubled to +10% if that game is not in your Favorite Games either | Specialist |
| **Specialist** | 3 | +5% XP and gold on a challenge or mission when at least one submitted game is in your Favorite Games | Generalist |
| **Mentor I** | 5 | Every other player gets +2% XP, doubled to +4% for players below your level. You get **1/4** of the total you give out | |
| **Benefactor** | 7 | Every other player gets +5% gold, doubled to +10% for players below your level. You get **1/5** of the total you give out | |
| **Mentor II** | 9 | Every other player gets +3% XP, doubled to +6% for players below your level. You get **1/3** of the total you give out | |

All three apply to challenges and missions, and the player's own share is worked out
from the **percentages** given, not the XP or gold. With 4 players at or above your
level and 2 below:

| Feat | Given out | You receive |
|---|---|---|
| Mentor I | 4 × 2% + 2 × 4% = 16% | 4% |
| Mentor II | 4 × 3% + 2 × 6% = 24% | 8% |
| Benefactor | 4 × 5% + 2 × 10% = 40% | 8% |

**Balance: Generalist and Specialist.** Neither is hard to trigger: one game out of up to five is enough. A game
missing from the 10 most recent is rarely one of the 5 favorites, so Generalist will
nearly always pay the doubled 10%. For a normal player who takes one at level 3, that
is worth about 315 XP over the rest of the season, against about 160 XP and 190 gold
for Specialist. Those are close enough to be a real choice.

**Balance: Mentor and Benefactor.** The owner's share grows with the room, and high
levels gain most because more of the room is below them:

| Owner's share | 8 players, 4 of 7 below | 12 players, all below | 16 players, all below |
|---|---|---|---|
| Mentor I | 5.5% | 11% | 15% |
| Mentor II | 11% | 22% | 30% |
| Benefactor | 11% | 22% | 30% |

### Soft cap on Mentor and Benefactor bonuses

Decided 2026-12-26. Everything a player gets from Mentor and Benefactor feats is added
up, including their **own share** if they own one, then reduced in bands:

| | XP | Gold | XP, Mentor owner | Gold, Benefactor owner |
|---|---|---|---|---|
| Counted in full | first 15% | first 25% | first 20% | first 30% |
| Counted at half | next 30% | next 50% | next 40% | next 60% |
| Counted at a quarter | the rest | the rest | the rest | the rest |

The half band is twice as wide as the full one, so it is worth the same amount once
halved. The final figure rounds **up** to a whole percent. Bonuses from other feats
(Generalist, Specialist) are outside the cap.

| Incoming | Working | Result |
|---|---|---|
| 45% XP | 15 + 30/2 | **30%** |
| 86% XP | 15 + 30/2 + 41/4 = 40.25 | **41%** |
| 42% XP (seven Mentor II owners above you) | 15 + 27/2 = 28.5 | **29%** |
| 30% XP, Mentor owner (16-player room, all below) | 20 + 10/2 | **25%** |
| 100% gold | 25 + 50/2 + 25/4 = 56.25 | **57%** |

### Rules for the feats above

- **Generalist and Specialist are decided when the config is submitted**, then fixed.
  Resubmitting checks again.
- **A play counts once per challenge or mission**, however many slots the game fills.
  Ties in Favorite Games go to the most recently played.
- **Claimed and merced slots** never change the lists or earn the bonus.
- **At the casino, feats raise XP only**, never gold.
- **Weighted (random) games** earn no bonus, and join the lists once the room settles
  which game it is.
- **Island missions** do not count toward the lists.
- **A player may own both a Mentor feat and Benefactor.**
- **Mentor II replaces Mentor I**: it requires Mentor I and costs its own pick.
- **Levels are compared when the room starts**, then fixed. The same level counts as
  not below.
- **Feat and follower picks are permanent**, unless the admin changes one.

### Open questions

1. **At least 3 more feats** to fill every pick.
2. **What does level 14 give?** *Proposed: something cosmetic, such as a title.*

### Building it

- **The lists must be tracked from the season's first room**, even if the feats ship
  later. They start empty, and rebuilding the order afterwards would be unreliable.
- Challenges start from an admin client write and missions from the server, so update
  the lists in one server trigger on the move to `inprogress`, guarded so a room sent
  back and restarted does not count twice.
- **Followers replace the automatic adventurer grants** in `adventurerCountForLevel`
  (levels 2, 4 and 6). Store the picks on the player record. The server can then read
  a player's slots directly, which settles the missing server-side level math for
  claims and makes `ADVISOR_LEVELS` unnecessary.
- **Slot use can be worked out from the types of the missions held**, with nothing extra
  stored: count each special type against its own slot first, and the rest against the
  general ones. `MISSION_CLAIM_CAPACITY` is a flat 1 in `enlistInMission` and
  `claimMissionSlot`, and `missionClaimCapacity` on the client; all three need this.
- **The Gambler changes money math in two places**: `seatSpend` (what a seat pays, also
  used to show net results) and `potContribution` (the 40% cut). Both have a client
  and a server copy. Re-run `npm run econ` afterwards.
- Mentor and Benefactor need every player's level and feats saved on the room at the
  start. Tile rewards (`awardTileRewards`) and missions (`completeMission`) each have
  their own copy of the S1 feat math, so give both one shared function.
- Match titles with `gameTitleKey`, which ignores case and spacing. Any game name used
  as a database key needs a safe encoder (`gameKey` in `profileKeys.ts`).
- Players must not be able to write the lists, the locked bonus or their own feats.
  Choosing a feat goes through a callable that checks the level and the exclusive pair.

---

## S2 player seed

Rules decided 2026-12-26. **Not built**: it waits on the last casino tables and
the remaining S2 design work. Sources are `rpelago_s1` (S1) and `casino_s1`
(S1.5, "the Casino"); the target is `rpelago_s2`.

### Decided

| # | Rule |
|---|---|
| 1 | **Coat of Many Colors** carries over if held in S1 or the Casino. |
| 2 | **XP** = 10% of final S1 XP, rounded up. No S1 record: 0. |
| 3 | **Gold** = final Casino gold. No Casino record: 500. A poor run can start a player as low as 250. |
| 4 | **Banned** players stay banned and disabled. |
| 5 | **More than one Casino warning** becomes a single starting warning: "Warned X times for the following in the Casino season: [A] [B] [C]". |
| 6 | **Disabled, not banned**, in the Casino: starts restricted, with the note "Was disabled during the Casino season; starting this season Restricted." |
| 7 | **Restricted, not banned**, in the Casino: starts active, with the note "Was restricted during the Casino season." |

### Implementation constraints

- **Rule 6 must re-enable the Firebase Auth account.** Disabling a player also
  disables their login, so changing only the season flag leaves them locked out.
- **Identify bans from `config/bannedDiscordIds`**, not from `disabled`, which
  is set for both groups.
- **Notes are stored as `warnings` entries.** Players have no separate note field.
- **Carry `joinedAt`** (earliest known). `syncPlayerProfile` copies it to the
  cross-season profile, so a fresh date would overwrite the real one.
- **Order**: settle every Casino table, clear S2 playtest data, seed, then flip
  `activeSeasonId`. The script must refuse to run once S2 is no longer a draft,
  and needs a dry run that lists each player's result.

### Also decided

- **Exactly one Casino warning is dropped**, on purpose: one mistake, never
  repeated, earns a clean slate. Rules 6 and 7 still add their note, so a
  restricted player with one warning starts with one entry, and with two or more
  starts with two.
- **Gold is copied as is, with no clamp.** The weekly top-up will have lifted
  everyone to 250 well before S2 opens. It only runs while the Casino is `active`
  or `closing`, so do not archive the Casino until a Saturday top-up has run after
  the last table settles. The dry run should flag any balance under 250.
- **Carry name color.**
- **Record final S1 XP in `xpHistory`**, which the admin card already shows.
- **Do not carry** Coat progress (`casinoGamesCompleted`), S1 items other than the
  Coat, S1 feats, or Basic Training completion.
- **Do not carry adventurers.** The old ones have retired; everyone starts with a
  new one to level.

---

## Deferred (future designs)

- **S2 feats** — under way, see [S2 feats](#s2-feats--in-progress).
- **Equipment & consumables** — the expanded backend-driven shop; chest rewards
  become item drops rather than gold-only.
- **XP/GP retune** for a ~145-challenge season.
- **S2 seed migration**: rules decided, script not written. See
  [S2 player seed](#s2-player-seed).
- **Multi-phase Sorcerer encounter** — the dungeon bundle flagged that a
  single-tile boss may want a staged fight; S2 ships it as one Elite-shaped tile.
