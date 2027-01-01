# RPelago Season 2 — Leveled Enemy Traits

Companion document to [season-2-map-plan.md](season-2-map-plan.md) (see its
**§0.6**, which holds the cross-cutting hooks). Source: the design bundle
`RPelago Season 2 - Classes` — `README.md`, `traits-data.js`, `mock-player.jsx`,
`mock-admin.jsx`.

> The bundle also prototyped **class/adventurer abilities**. Those are a design
> dead-end, explicitly **out of scope**, and may be revisited for S3. Ignore all
> class material in that folder.

S2 upgrades enemy traits from binary on/off to a **leveled** model: ten traits
gain 3–5 levels, six stay binary. The roster is unchanged — the same 16 traits
as S1 — so this is a model change plus a rebalance, not new content. The point
of the exercise is the **framework**: adding traits and tuning difficulty
becomes data, not code.

> **Added 2026-12-31:** nine new traits are now planned on top of those 16. See
> [§3b](#3b-new-traits--draft). Everything else in this document describes the
> original 16.

---

## 0. Decisions locked

| # | Decision |
|---|----------|
| T1 | **Camouflage becomes additive** on the tile's `hint` cost — `hint 10` at Camouflage L1 (+10%) resolves to `20`. The S1 boolean gate (hints fully off until first goal) is **retired by intent**; a genuine hint blackout is now a bespoke per-tile rule an admin sets on specific challenges (typically puzzles), not a systemic trait. |
| T2 | **Orbs reduce a boss trait's level by one**, removing it at level 0 — they no longer strip the whole trait. *Which* traits the Sorcerer carries, at what levels, and how the nine orbs map onto them is an **open question** (§10). |
| T3 | Multi-target traits store **arrays** of rolled targets. **Thief is rolled by the system**, not hand-picked — explicitly so the admin cannot introduce bias, real or perceived. |
| T4 | **Elites and Puzzles keep hand-authored traits** (low counts, worth the care). **Battle traits are generated**, scaling with distance from the Castle → Dungeons → Tower. Generated traits remain hand-editable. |
| T5 | Trait difficulty **feeds XP and GP significantly**. Requires an internal per-trait **difficulty modifier** — an **open question** (§10). |
| T6 | **The current four passive items are deprecated.** The replacement equipment system works two ways: **partial/full immunity** (the player is still rolled, the effect fizzles — higher-tier gear improves the fizzle chance) and **per-player level reduction** (a player lowers Horde by 1–2 *for themselves*, leaving it intact for everyone else). Both are future designs, but the trait model must be built to accommodate them — see §4. |
| T7 | Data model + resolver land **with `season-2-map-plan.md` §0.5**; the three UI surfaces are a **later pass** (§11). |

---

## 1. Data model

### Today (S1) — `src/lib/constants.ts`

```ts
export interface TraitDef {
  id: string; name: string;
  description: string;   // "{value}" substituted with the numeric parameter
  hasValue: boolean;
  defaultValue: number;
}
```

Stored on a tile as `traits: Record<string, { value: number }>`; presence in the
map means "on", and `hasValue: false` traits store `{ value: 0 }`.

### S2 — leveled

```ts
export interface TraitDef {
  id:     string;
  name:   string;
  blurb:  string;                      // one-line codex summary
  max?:   number;                      // level count; absent ⇒ binary
  values?: number[];                   // per-level parameter, length === max
  describe: (level: number) => string; // player-facing text for that level
  multi?: {                            // stunning / taunt / thief only
    from: number;                      // first level at which multi-target applies
    min: number; max: number; def: number;
    noun: 'stunned' | 'taunted' | 'thieves';
  };
  /** Difficulty weight feeding XP/GP and generation. OPEN — see §10. */
  difficulty?: number[];
}
```

Stored on a tile as:

```ts
traits: Record<string, { level: number; count?: number }>
```

`count` applies only to `multi` traits at or above `multi.from`. Level 0 or
absent ⇒ off.

### Migration

**No data migration.** S1 is archived and read-only, so its `{ value }` records
stay as they are; the reader tolerates both shapes:

```ts
function traitLevel(entry: { level?: number; value?: number }, def: TraitDef): number {
  if (entry.level != null) return entry.level;
  // Legacy S1 record: map the stored value back onto the nearest level, or 1 for binary.
  if (def.values && entry.value != null) {
    const i = def.values.indexOf(entry.value);
    return i >= 0 ? i + 1 : 1;
  }
  return 1;
}
```

**Nothing is converted.** Every S2 tile is authored fresh — hand-authored for
elites and puzzles, generated for battles (§6) — so **no S2 tile ever carries an
S1-shaped entry.** The legacy-tolerant reader above exists solely to keep the
**archived S1 season** rendering, and can be deleted whenever that archive stops
being served. The only trait data still needing decisions is the Sorcerer's
loadout and the equipment interaction, both open (§10).

> **This matters because a straight L1 conversion would not have been neutral.**
> Several traits are *easier* at L1 than their S1 equivalents: Stunning L1 is
> "several of its locations excluded" vs S1's "all locations excluded"; Aerial L1
> accepts "Jump, Fly, or short+ range" vs S1's "Fly or Ranged Weapon"; Enduring
> L1 is 90% vs S1's 95; Agile L1 is 500 checks vs 250. Sturdy L1 is harder (250 vs
> 150), and only Horde L1 is unchanged. Authoring sets levels deliberately — there is no bulk default to 1.

---

## 2. The ten leveled traits

Descriptions are **verbatim** from the design bundle. `’` is the curly
apostrophe (U+2019) — preserve it.

### Aerial — max 5 — *Engagement requirement — mobility / range*

| Lv | Description |
|----|-------------|
| 1 | In order to engage this enemy, one of your games must feature the ability to Jump, Fly, or use a short+ range weapon. |
| 2 | In order to engage this enemy, one of your games must feature the ability to Fly or use a short+ range weapon. |
| 3 | In order to engage this enemy, one of your games must feature the ability to Fly or use a medium+ range weapon. |
| 4 | In order to engage this enemy, one of your games must feature the ability to Fly or use a long+ range weapon. |
| 5 | In order to engage this enemy, one of your games must feature the ability to attack with a ranged weapon while flying, or use an extreme range weapon. |

### Agile — max 5 — values `[500, 450, 375, 275, 150]` — *Caps total checks*
`Your slot may not have more than {value} checks.`

### Camouflage — max 3 — values `[10, 25, 50]` — *Raises hint cost until first goal*
`Hints are at +{value}% until at least one slot has goaled.`

**Additive on the tile's `hint`** (decision T1): a tile with `hint: 10` and
Camouflage L2 resolves to `35` until the first goal, then back to `10`.

### Cursed — max 3 — *Randomizes some YAML settings on submit*

Template: `After submitting your slot, one or more of your settings will be randomized. <SEVERITY> (This will not affect logic or ER settings. Please talk with the admin if there is a setting that should not be touched.)`

| Lv | `<SEVERITY>` |
|----|--------------|
| 1 | This will have a minor effect on the file’s settings. |
| 2 | This will have a moderate effect on the file’s settings. |
| 3 | This will have a strong effect on the file’s settings. |

### Enduring — max 4 — values `[90, 92, 94, 96]` — *Requires a % of all checks sent*
`Goaling all slots does not complete this challenge. In order to complete the challenge, {value}% of all checks must be sent.`

### Horde — max 3 — values `[2, 3, 4]` — *Minimum number of games per slot*
`Your slot must have at least {value} games.`

### Sturdy — max 5 — values `[250, 350, 500, 700, 1000]` — *Minimum number of checks per slot*
`Your slot must have at least {value} checks.`

### Stunning — max 3 — multi from L3 (`min 1, max 5, def 2`, noun "stunned")

| Lv | Description |
|----|-------------|
| 1 | One slot will be chosen at random to be stunned. It will have several of its locations excluded. |
| 2 | One slot will be chosen at random to be stunned. It will have the majority of its locations excluded. |
| 3 | One or more slots will be chosen at random to be stunned. They will have the majority of their locations excluded. |

### Taunt — max 3 — multi from L3 (`min 1, max 5, def 2`, noun "taunted")

| Lv | Description |
|----|-------------|
| 1 | One slot will be chosen at random to be taunted. It will have several of its locations prioritized. |
| 2 | One slot will be chosen at random to be taunted. It will have the majority of its locations prioritized. |
| 3 | One or more slots will be chosen at random to be taunted. They will have the majority of their locations prioritized. |

### Thief — max 3 — multi from **L2** (`min 1, max 5, def 2`, noun "thieves")

| Lv | Description |
|----|-------------|
| 1 | One slot will be chosen at random to be a thief. It will steal one or more important items from the other slots. |
| 2 | One or two slots will be chosen at random to be thieves. They will steal one or more important items from the other non-thief slots. |
| 3 | One or two slots will be chosen at random to be thieves. They will steal several important items from the other non-thief slots. |

---

## 3. The six binary traits

Unchanged from S1 — no level, no meter. Admin renders a toggle; the player sees
name + description only.

| Trait | Description |
|-------|-------------|
| **Bifurcated** | This challenge will be split into two worlds that must both goal to complete this challenge. |
| **Confounding** | An additional Simon Tatham's Portable Puzzle Collection slot will be added to this challenge as a Public slot. |
| **Magic Resist** | In order to engage this enemy, your slot must not involve magic. (Subject to discussion with admins.) |
| **Physical Resist** | In order to engage this enemy, your slot must involve magic. (Subject to discussion with admins.) |
| **Puzzling** | An additional Jigsaw will be added to this challenge as a Public slot. |
| **Unbalanced** | Progression balancing will be set to 0 for this challenge. |

---

## 3a. Difficulty weights — DRAFT

> **STATUS: first draft (2026-12-26), not approved.** Resolves §10 item 1 once
> agreed. `difficulty` stays unset in `src/lib/traits.ts` until then.

**The unit is a percentage of the reward.** `calcDifficultyBonus` in `tileGen.ts`
already pays +25 for Release off, +25 for Collect off and +15 for each `special`,
as one additive percentage on XP. Trait weights join that sum, so Aerial at +25 is
worth exactly as much as playing with Release off.

`total % = 100 + release/collect bonus + sum of trait weights`

**What earns a weight:** something every player is *made* to deal with. Something a
player is merely *allowed* to do (bring a KMK, bring more games) is neutral.

### Leveled traits

| Trait | L1 | L2 | L3 | L4 | L5 | Reasoning |
|---|---|---|---|---|---|---|
| Aerial | +5 | +10 | +15 | +25 | +35 | L1 is met by nearly any game with a jump; L5 leaves very few |
| Agile | 0 | 0 | −5 | −10 | −15 | Caps checks, so the world is shorter. The only trait that lowers the reward |
| Camouflage | +5 | +10 | +20 | | | Temporary: it ends at the first goal |
| Cursed | +5 | +15 | +25 | | | |
| Enduring | +20 | +25 | +30 | +40 | | **Full value only with Release and Collect both off.** See below |
| Horde | +5 | +15 | +25 | | | |
| Sturdy | +5 | +10 | +20 | +30 | +40 | Raised at L3–L5 for the 2026-12-26 ladder, which reaches 1,000 checks |
| Stunning | +5 | +10 | +15 | | | L3 is for 2 targets: +10, plus 5 per target after the first |
| Taunt | +5 | +10 | +15 | | | As Stunning |
| Thief | +10 | +15 | +30 | | | For 2 targets. L2 (up to 2): +10, plus 5 for the second. L3 (up to 5): +20, plus 10 per extra |

### Binary traits

| Trait | Weight | Reasoning |
|---|---|---|
| Bifurcated | 0 | Two worlds, but each is half the size |
| Confounding | +5 | One extra slot someone has to finish |
| Puzzling | +5 | The same |
| Magic Resist | +5 | Plenty of games have no magic |
| Physical Resist | +10 | Requiring magic rules out more |
| Unbalanced | +10 | More waiting on other players |

### Combinations

- **Enduring depends on Release and Collect.** Either one sends checks nobody
  played for, and those count toward the percentage.

  | Release / Collect | Enduring is worth |
  |---|---|
  | Both off | Full |
  | One `special`, the other off | Half |
  | Both `special` | 0 |
  | Either one on | 0 |

- **Mutually exclusive** (decided 2026-12-26): Agile with Sturdy, and Magic Resist
  with Physical Resist. Never both, at any level. The pairs live in
  `EXCLUSIVE_TRAITS` (`traits.ts`); the admin trait editor enforces them, and
  generated traits, Outskirts creation and the Sorcerer's loadout must too. S1's
  boss carried both Agile and Sturdy, so its loadout cannot be copied.

### Applying it

**S2 raises rewards for inflation** (decided 2026-12-26): **challenges pay ×1.5 and
missions ×2**, in both XP and gold, except casino gold, which stays as it is. The
figures below already include this. For challenges it multiplies the finished `calcXP`
result, which raises gold with it (gold is 100–200% of XP).

**Player count.** Challenges scale faster than missions, on purpose, to
encourage play on the map.

| | Added to the base, before percentages |
|---|---|
| Challenges | **15 XP per required adventurer** (S1: 5). Gold follows, at 100–200% of XP |
| Missions | **10 XP and 10 gold per player above 5** (S1: none) |
| Casino, Islands | Casino pot unchanged, since it already scales with seats. An Island pays a flat amount |

**Challenge size** (decided 2026-12-26): the S1 ranges leave too few places for S2's player
numbers. See the [map plan](season-2-map-plan.md#s2-level-curve--draft).

| | S1 | S2 |
|---|---|---|
| Battle | 4–8 | **6–10** |
| Puzzle | 4–8 | **8–12** |
| Elite | 6–12 | **10–16** |

- Missions count the players **seated at deploy**, not the seats offered. Otherwise a
  host could open 16 seats, cut to 5 and keep the 16-player reward. The card shows a
  range until then.
- In practice this reaches City, Kingdom and a full Into the Wilds (6 seats, so +5).
  Basic Training tops out at 5 players.

**Challenges.** Add the trait sum to the existing bonus. A battle for 8 with Collect
off pays about 245 XP, or 265 with Sturdy L2.

**Outskirts (City and Kingdom).**

| | City | Kingdom |
|---|---|---|
| Base XP and gold, 5 players | 100 each | 150 each |
| Base, most players | 130 each (8 players) | 260 each (16 players) |
| Total modifier | −20% to +100% | −20% to +100% |
| Resulting range, 5 players | 80 to 200 | 120 to 300 |
| Resulting range, most players | 105 to 260 | 210 to 520 |

Results round to the nearest 5. The other choices use the same percentages:

| Choice | Weight |
|---|---|
| Release off / Collect off | +25 each |
| Release special / Collect special (Kingdom only) | +15 each |
| Hint cost | +1 per point above 10%, −1 per point below |
| → City presets | Relaxed −5, Standard +25, Strict +55 |
| KMK, Manuals, maximum games per player, check limits, meta-game share | 0 |
| Looser cap on excluded locations | −10 |
| Required genre or theme | +5 |

**Mission limits never overlap a trait.** The creator can raise the maximum number of
games and the maximum checks, and nothing else. Minimums come only from Horde and
Sturdy, and a lower check maximum only from Agile, so no trait is ever paid for
twice.

Worked examples, with 5 players:

| Mission | Modifier | Pays |
|---|---|---|
| City: Manuals, Standard, Sturdy L2, Camouflage L1 | +25 +10 +5 = +40% | 140 |
| City: looser excluded cap, Relaxed, Agile L5 | −10 −5 −15 = −30%, held at −20% | 80 |
| City: KMK, Strict, Enduring L4, Thief L3 | +55 +40 +30 = +125%, held at +100% | 200 |
| Kingdom: strict settings, Horde L3, Cursed L2, Stunning L2 | +55 +25 +15 +10 = +105%, held at +100% | 300 |

**Generated battle traits (§6)** spend a budget of the same points:

| Area | Trait budget |
|---|---|
| Surface, 1–3 from the Castle | 0–10 |
| Surface, 4–6 | 10–25 |
| Surface, 7+ | 20–35 |
| Dungeons | 30–50 |
| Tower floors 1 / 2 / 3 | 45–60 / 55–75 / 65–90 |

### Building it

- **The challenge rate is `5 * required` inside `calcXP` (`tileGen.ts`), which S1
  shares**, as are the 4–8 and 6–12 size ranges in `generateTileStats` (S2 also
  needs Battles and Puzzles split). Make the
  rate, the ranges and the ×1.5 per board, so regenerating an S1 tile still gives S1 numbers.
  Existing S2 draft tiles store their XP and need Regen Stats afterwards.
- Mission XP and gold double in `MISSION_DEFS` (Basic Training 100 → 200 XP, Into
  the Wilds 60 → 120 each) and its server copy. The casino's XP floor and gambit XP double too, but
  only in a map season; the live casino season pays no XP.
- Missions store `xp` and `gp` at creation, so the player bonus is a new step in
  `deployMission`, on the server.
- `difficulty?: number[]` holds one number per level. It cannot express a cost per
  extra target or Enduring's dependence on Release and Collect, so read weights
  through one function that takes the level, the target count and both settings.
- Outskirts rewards are computed on the server, so the weights need a mirrored copy
  in `functions/src/traits.ts`.
- **Thief L3 may hit up to 5 players** (decided 2026-12-26). Its text still says "one
  or two slots" and should read "one or more", as Stunning L3 does. L2 keeps "one or
  two", which needs a cap of 2 at that level: `multi.max` is one number for the
  whole trait today.

---

## 3b. New traits — DRAFT

> **STATUS: the nine traits are agreed (2026-12-31). Levels, weights and wording are a
> first draft, and nothing is built.** Fleeing's deadlines and who plays Reborn's second
> world were decided 2027-01-01, along with the other rules below. Only the weights
> still need approval (§10 item 1).

These are new content, on top of the 16 traits carried over from S1. They fill two
gaps: almost nothing in the original roster links players to each other, and only
Agile lowers the reward. Weights use the §3a scale (a percentage of the reward).

| Trait | Levels | Weight | Used on |
|---|---|---|---|
| **Adaptive** | Your slot can't use any of the season's 5 / 10 / 20 most-played games | +5 / +10 / +15 | Generated |
| **Venomous** | Traps on in one of your games / every game that has them / every game that has them, set high | +5 / +10 / +15 | Generated |
| **Chimera** | Binary. No two players may bring the same game | +5 | Generated |
| **Wounded** (boon) | +1 starting hint / +1 starting item / both | −5 / −10 / −15 | Generated |
| **Fleeing** | Bonus gold for finishing within 14 / 10 / 7 days, fading as the deadline nears | 0. The bonus is the reward: +10 / +20 / +30% gold | Generated |
| **Scattering** | Some / most / all of your key items are placed outside your world | +5 / +10 / +20 | By hand at first |
| **Entwined** | One pair, a few items / one pair, many items / two pairs, many items | +10 / +15 / +25 | Elites |
| **Hivemind** | Binary. At least two players bring the same game and link their items | +5 | Elites |
| **Reborn** | Binary. Finishing the world opens a smaller second one | +25 | Sorcerer, a few Elites |

**Exclusive pairs to add to `EXCLUSIVE_TRAITS`:** Chimera with Hivemind, and Reborn
with Bifurcated. Scattering should also avoid Sturdy L4–L5 (below), but that depends
on the level, which the pair list cannot express.

### Rules per trait

- **Adaptive counts this season only** (decided 2026-12-31).
  - Only games played at least three times can be banned (decided 2027-01-01). The list is
    short early in the season and grows by itself.
  - Freeze the list on the tile when it opens, so a game can't become banned while a
    player is preparing a config.
  - `tallyGames` (`src/lib/gameStats.ts`) already ranks games, but only on the
    client. The server needs its own copy to enforce the ban.
- **Adaptive and Chimera are checked at join and again on resubmit**, or a player
  could join with one game and swap to a banned one. A randomized
  `game:` is refused on these tiles (decided 2027-01-01). Working out which games it
  could roll is possible, but not worth the trouble it causes other players. Chimera's check must be atomic, since two players can join
  at the same moment.
- **Venomous** has no common Archipelago option behind it. Trap settings differ per
  game, so the host checks it by hand. L1 needs a game that has traps; L2 and L3 do not.
- **Wounded raises the player's YAML allowance**, through the same limits the
  companions will use (map plan §2.3). The player picks the hint or item, so the host
  has no YAML to edit.
- **Fleeing** counts from the room link (`linkedAt`) to the last slot's final
  activity, not to the admin's click on Complete. It is only ever a bonus: finishing
  late costs nothing. Deadlines are 14 / 10 / 7 days, with a fading bonus (decided
  2027-01-01): the full bonus up to half the deadline, then an even daily drop to zero
  at the deadline.
- **Scattering** uses `non_local_items`, added by the host after submission. L3 can name
  the `Everything` group; L1 and L2 need item names for each game. Generation can fail
  when one slot is larger than all the others combined, hence the Sturdy limit.
- **Entwined** is rolled by the system when the tile locks, like Thief (T3). Each
  partner's world holds some of the other's key items, placed by the host. The pairs
  need their own roll field, listed in `TILE_ROLL_FIELDS`. If one partner goes quiet
  the other is stuck, so it stays on Elites.
- **Hivemind** uses `item_links`, which only links slots of the same game. It is checked
  before the host starts the tile, not at join: the first player in has nobody to match.
- **Reborn keeps the same players, and holds their adventurers until the second world
  finishes** (decided 2027-01-01). Every early release must respect that: the scheduled
  `tickSlotStatuses`, the admin Sync buttons and the admin slot edit all free an
  adventurer once their slots finish. A one-game config for the second world is
  collected at join, so nobody waits for it (decided 2027-01-01).

### Boons in generation

Boons are meant for early tiles and should become rarer later. **The point budget does
not do that by itself**: a −10 boon makes room for 10 more points of threats, so it
fits a high-budget area just as easily. So the generator rolls the boon first, with
a chance set by area (decided 2027-01-01):

| Area | Chance of a boon |
|---|---|
| Surface, 1–3 from the Castle | 35% |
| Surface, further out | 25% |
| Dungeons | 15% |
| Tower | 5% |

### Outskirts

**The "looser caps" change now covers excluded locations only** (decided 2027-01-01).
It used to cover starting items and hints too, which Wounded now does, and mission
limits never overlap a trait (§3a). §3a and the map plan are updated to match.

### Fleeing: where the deadlines come from

Days from the room link to the last slot's final activity, for the 94 casino tables
settled by 2026-12-31. None of them had a speed incentive:

| Players | Tables | Median | Within 7 days | 10 | 14 | 21 |
|---|---|---|---|---|---|---|
| 2–5 | 54 | 11.9 | 19% | 39% | 65% | 89% |
| 6 | 19 | 12.4 | 16% | 32% | 68% | 89% |
| 7–8 | 21 | 19.3 | 14% | 33% | 43% | 52% |
| All | 94 | 12.6 | 17% | 36% | 61% | 81% |

- **21 days is too generous**: most tables manage it without trying.
- Tables still running are not counted, so the real times are somewhat longer.
- Larger groups are slower, and S2 challenges are larger (6–10 for a battle). They
  also had fewer slots per player in S1 than a casino seat has. Recheck after the
  first S2 challenges.
- **S1 has no usable times**: its tiles never recorded when the room opened.

**S1's "Speedrun" tile is the precedent**, and the host reports that players did
exceptionally well on it. It paid +50 XP and +75 gold within 48 hours, less 10 XP and
15 gold per further 24 hours, and nothing after 7 days, on a reduced base reward.
Fleeing borrows its fade, so one slow day costs a little instead of everything.

---

## 4. Resolution — and the per-player hook

A single resolver replaces the scattered `{value}` substitution:

```ts
export interface ResolvedTrait {
  def:    TraitDef;
  level:  number;          // effective level for this viewer
  base:   number;          // the tile's authored level, before player modifiers
  value:  number | null;   // def.values[level-1], or null
  count:  number | null;   // multi-target count, or null
  text:   string;          // fully substituted player-facing description
}

export function resolveTrait(
  traitId: string,
  entry:   { level?: number; value?: number; count?: number },
  // OPTIONAL player context. Unused at launch — this is the seam the future
  // equipment system plugs into (decision T6). Passing nothing yields the
  // tile's authored level, which is exactly today's behaviour.
  player?: Player,
): ResolvedTrait
```

**Why the seam exists.** The replacement equipment system (T6) works two ways,
and one of them makes trait level **per-player**:

- **Immunity, partial or full** — the player is still rolled as a target, but
  the effect *fizzles*, wasting the roll that would otherwise have hit someone
  else. Higher-tier gear improves the fizzle chance. (This is already how S1's
  Stunning text describes Ring of Resistance, so the concept is established.)
- **Per-player level reduction** — a player lowers Horde by 1–2 *for
  themselves*, leaving it at full strength for teammates with different gear.

That second mode means **there is no single "the level of this trait"** once
equipment lands. Every consumer must therefore go through `resolveTrait` with
the viewing player rather than reading `entry.level` directly — build it that
way now, even though `player` is ignored until the equipment design lands.

**The four current passive items are deprecated** (T6). `traitEffect()` in
[lbHelpers.tsx](../src/components/lightbox/lbHelpers.tsx) and `ITEM_TRAIT_REFS`
in `constants.ts` retire alongside the shop collapse
([map plan §1.8](season-2-map-plan.md)). Their IMMUNE/MODIFIED badge rendering is
worth keeping as a component — the new system will need exactly that display.

---

## 5. Lock-time target resolution

`adminSetTileState(coord, 'inprogress')` in
[GameStateProvider.tsx:177](../src/contexts/GameStateProvider.tsx#L177) currently
rolls **one** adventurer each for Stunning and Taunt, and **nothing** for Thief.
S2 needs all three, multi-target, system-rolled.

**Type change** — `Tile` gains arrays, replacing the two scalars:

```ts
stunnedAdvIds?: string[];
tauntedAdvIds?: string[];
thiefAdvIds?:   string[];   // new — no equivalent today
```

Rules:

- Roll `count` **distinct** targets, clamped to the number of available
  adventurers. Below `multi.from`, `count` is implicitly 1.
- **Thief is always system-rolled** (T3). The admin never picks thieves — the
  point is to remove any possibility of bias, real or perceived, in a mechanic
  that materially disadvantages whoever is chosen.
- The **`setTileState` clearing invariant must cover all three arrays.** Today
  `setTileState` always writes `stunnedAdvId: null` / `tauntedAdvId: null`
  alongside the state so any transition away from `inprogress` resets them (see
  `CLAUDE.md`). That invariant now spans three array fields — miss one and a
  stale thief roll survives a state bounce.
- Rolls are written in the same atomic `update()` as the state transition, as
  today.

---

## 6. Trait authoring — hand vs generated

| Tile kind | Traits |
|-----------|--------|
| **Elite** | Hand-authored. **11 total** — 3 surface + 6 dungeon (2 per dungeon) + **2 Tower** (F1 and F2, each gating that floor's stairs). |
| **Puzzle** | Hand-authored. **41 total** — 12 surface + 5 per dungeon (15) + 4 per Tower floor (12) + the **2 Mimics**, which become Puzzles when they reveal. |
| **Battle** | **Generated** (~95), then hand-editable. |
| **Boss (Sorcerer)** | Hand-authored + orb interaction — **open, see §10**. |

**Hand-authored total: 52 tiles** (11 elites + 41 puzzles); the ~95 battles are
generated. Puzzle counts are **fixed per area**, not a ratio — battles are the
remainder (map-plan decision 25), which makes the generator contract exact:
place the specials, place N puzzles, everything else is a battle.

> For scale: S1 hand-authored **31** tiles (16 battles + 9 puzzles + 5 elites +
> boss). S2 is ~1.7× that, and heavier per tile — puzzles and elites carry more
> design thought than battles. This is a deliberate, accepted cost; generation
> is what keeps it from being ~145.

Generated battle traits scale with position:

- **Surface** — fewer and lower-level traits near the Castle, rising with
  Manhattan distance from D6.
- **Dungeons** — a step above surface battles.
- **Tower** — a step above dungeons, rising per floor.

Generation reuses the existing override convention: `adminOverride: true` marks
a hand-tuned tile, and Regen Stats clears it back to seeded defaults — exactly
how tile stats already behave. Generated traits are seeded from
`gameState.meta.seed`, so a given seed always produces the same board.

> This is what makes the leveled system usable at ~145 challenges. Without
> generation, battles would in practice ship traitless and the model would only
> ever appear on hand-authored tiles.

---

## 7. UI surfaces

Three surfaces, all reusing existing classes (`lb-trait-*`, `admin-trait-*`)
rather than introducing new tokens.

### 7.1 Player — tile lightbox ([TileDetails.tsx](../src/components/lightbox/TileDetails.tsx))

Existing `.lb-traits` block. Each leveled trait becomes a card: name left,
**level meter** right, description below. Binary traits render exactly as today.

**Level meter — "segmented bar"** (the chosen treatment; two alternates were
prototyped and rejected):

- `max` segments of `13 × 7px`, `border-radius: 1px`, `gap: 2px`, followed by a
  `level / max` numeral (Cinzel `0.6rem`, `--gold-dim`, the `/` at `opacity: 0.5`).
- Filled segments ramp green → red: `oklch(64% 0.165 H)` where
  `H = 145 − (i / (max − 1)) · 122`, plus `box-shadow: 0 0 6px <same colour>`.
  Unfilled: `oklch(24% 0.02 40)`.

> **Theme requirement.** A green→red hue ramp is the canonical deuteranopia
> failure. Here it is *decorative reinforcement, not the data* — the
> filled-segment **count** and the `level / max` **numeral** each carry the value
> independently, so the meter stays readable in monochrome. That is not licence
> to ship a hue ramp everywhere:
>
> - In the four accessibility themes (moonlit, lapis, obsidian, tidepool — see
>   [map plan §1.2a](season-2-map-plan.md)) the ramp **must** become a
>   **lightness** ramp at fixed hue, so filled and unfilled stay distinguishable.
> - The four light themes (parchment, sakura, mint, lapis) need the **unfilled**
>   colour inverted — `oklch(24% 0.02 40)` is near-black and would read as
>   *filled* against a cream tile.
> - Both the admin pip selector (§7.3) and the codex meter (§7.2) use the same
>   ramp and need the same treatment — three surfaces, one shared helper.

### 7.2 Player — trait codex ([SectionTraits.tsx](../src/components/help/SectionTraits.tsx))

Extend the existing section from a few featured traits to the full leveled
scale. Per trait: name (gold) + italic blurb + a meter; then one row per level
with a `LV n` tag and that level's description. The row matching the tile's
current level is highlighted (`.sel` — brighter text, battle-red tag).

### 7.3 Admin — tile editor ([TraitEditor.tsx](../src/components/admin/mapPage/TraitEditor.tsx))

Replaces the current checkbox + number-input row.

- **Leveled row** — `max` clickable pips (13px circles, `gap: 5px`) plus a
  `level / max` or `OFF` label. Pip click math:
  `onClick(i) → setLevel(level === i + 1 ? i : i + 1)`, clamped at 0. So clicking
  the current top pip turns it down one, and clicking pip 1 at level 1 turns the
  trait off. Same threat ramp as the player meter; hover `scale(1.18)`.
- **Preview box** when level > 0 — `LV n · PLAYERS SEE` with the resolved
  description, left gold accent border.
- **Target stepper** (Stunning / Taunt / Thief) — appears **only** at or above
  `multi.from`. Dashed box labelled `TARGETS ON LOCK`, −/＋ stepper clamped to
  `multi.min..multi.max`, defaulting to `multi.def` when the trait first reaches
  `multi.from`. Caption: *"roll **N** player(s) at random to be `<noun>` when the
  tile locks."* Persists as `count`.
- **Binary row** — 30×17 ON/OFF pill + name + `FIXED` tag; description shows
  when on.

Transitions ~0.12–0.15s on knob and pip fills; no other animation.

---

## 8. Downstream references

| File | Change |
|------|--------|
| [constants.ts](../src/lib/constants.ts) | `TraitDef`, `TILE_TRAITS`; `BOSS_ELEMENTAL_TRAIT_VALUES` → levels; `ELEMENTAL_ORB_TRAITS`, `BOSS_SOFT_TRAITS` |
| [types/index.ts](../src/types/index.ts) | `Tile.traits` entry shape; `stunnedAdvId`/`tauntedAdvId` → three arrays; same on `GMMission` |
| [lbHelpers.tsx](../src/components/lightbox/lbHelpers.tsx) | `traitEffect()` retires with the items (T6); keep the badge component |
| [TileDetails.tsx](../src/components/lightbox/TileDetails.tsx) | Trait render + meter; `{value}` substitution moves into `resolveTrait` |
| [TraitEditor.tsx](../src/components/admin/mapPage/TraitEditor.tsx) | Replaced wholesale (§7.3) |
| [GameStateProvider.tsx](../src/contexts/GameStateProvider.tsx) | Multi-target + thief roll (§5) |
| [SectionTraits.tsx](../src/components/help/SectionTraits.tsx) | Full codex (§7.2) |
| [tileGen.ts](../src/lib/tileGen.ts) | Seeded battle-trait generation (§6) |
| `OrbsPage.tsx`, `agendaHelpers.ts`, `GuildmasterMissions.tsx` | Read trait values/names — verify they resolve through `resolveTrait` |
| `functions/src/index.ts` | Server copy of the trait table wherever join validation needs it (map plan §0.5) |

---

## 9. Cross-cutting hooks into the map plan

Recorded here and in [map plan §0.6](season-2-map-plan.md):

- **§0.5 — YAML at join.** `joinChallenge` validates the **Horde floor**, now
  `values[level − 1]` ∈ {2, 3, 4} rather than a fixed 2. It must resolve through
  `resolveTrait`, and once equipment lands, through the *player's* effective
  level (§4).
- **§2.3 — Companions.** Check Count raises the **Agile** cap, now
  level-resolved; it still does not affect Sturdy.
- **Phase 3 — Dungeons and Tower.** Interior tiles carry traits like any
  challenge, and are the top end of the generated difficulty scale (§6).

---

## 10. Open questions — require a design pass

These are deliberately unresolved. **Do not guess at implementation time** —
each needs a decision first.

1. **Trait difficulty modifiers (T5).** **Drafted in §3a, awaiting approval.** Every trait/level needs an internal
   difficulty weight. Two consumers: seeded battle-trait generation (§6) needs
   a budget to spend, and XP/GP are to be modified *significantly* by the total.
   Blocks: generated traits, and the reward retune.
2. **The Sorcerer's trait loadout (T2).** Which traits, at which levels, and how
   the nine orbs map onto reducing them. S1's `BOSS_ELEMENTAL_TRAIT_VALUES` maps
   four orbs to eight traits; S2 has nine orbs and a leveled model, so the
   mapping is genuinely open. Blocks: `onOrbAcquired` and the Floor 3 boss tile.
3. **Equipment ↔ traits (T6).** The fizzle-chance mechanic and per-player level
   reduction both need specifying before `resolveTrait`'s `player` argument does
   anything. The *seam* ships now; the behaviour does not.
4. **The nine new traits (§3b).** The traits and their rules are agreed. Only their
   draft weights are open, and need approval along with item 1.

> **Resolved — the hint blackout stays retired.** Hints-fully-off is gone as a
> systemic trait effect, intentionally. Where a specific challenge genuinely
> needs one (a puzzle, typically), the admin applies it as a **bespoke per-tile
> rule** rather than through Camouflage. Camouflage is now purely the additive
> hint-cost trait described in §2. A general "admin-authored one-off trait"
> capability would be a natural future extension of this framework, but is not
> built here.

---

## 11. Sequencing & testing

> **Status (2026-09-13): nothing in this document is implemented yet.** The map
> plan's Phase 1 foundation has landed (board geometry, S2 generator, tile types
> and themes, cascade, panels, orbs) but no trait work has started. Phase A here
> lands together with [map plan §0.5](season-2-map-plan.md#05-universal-yaml-at-join-cross-cutting),
> which is the next slice. Phases B and C remain blocked on open questions 1 and
> 2 in §10.
>
> One thing already in place that Phase A must not disturb: `Tile.traits` is
> still `{ value: number }` and `stunnedAdvId` / `tauntedAdvId` are still single
> strings — the casino-season merges did not touch either, so the §1 and §5
> migrations are exactly as written.

**Phase A — model (lands with [map plan §0.5](season-2-map-plan.md)).** The join
callable cannot validate a Horde floor without the level resolver, so this is a
hard prerequisite.

- `TraitDef` + the 16 definitions with level tables
- `resolveTrait` including the ignored `player` seam
- Tile trait entry shape + the legacy-tolerant reader
- Multi-target arrays + system-rolled thief (§5)

**Phase B — authoring.** Seeded battle-trait generation (§6). *Blocked on open
question 1.*

**Phase C — UI.** Level meter, codex, admin pip editor (§7).

### Tests

- `resolveTrait` — every trait at every level produces the exact verbatim text;
  `{value}` substitution matches the `values` arrays; binary traits return no
  meter data; curly apostrophes survive.
- Legacy reader — an S1 `{ value: 250 }` Agile entry resolves to L1 but
  still displays 250 (Agile, Sturdy and Enduring show the number they stored);
  `{ value: 0 }` binary entries resolve to on; unknown values fall back to L1.
- Camouflage — additive on `hint`, and reverts once a slot goals.
- Multi-target — rolls exactly `count` **distinct** targets; clamps to the
  adventurer count when `count` exceeds it; `count` is ignored below
  `multi.from`; thief rolls without any admin input.
- `setTileState` clears **all three** target arrays on every transition away
  from `inprogress` (the invariant most likely to be missed).
- Horde floor at L2/L3 rejects a 2-game join in `joinChallenge` (map plan §0.5).

**Theme audit** (manual, per §7.1): the level meter, admin pip selector and codex
meter all render legibly in the four light themes and the four accessibility
themes — lightness ramp substituted for the hue ramp in the latter, unfilled
colour inverted in the former — plus a monochrome pass confirming segment count
and numeral carry the value without colour.
