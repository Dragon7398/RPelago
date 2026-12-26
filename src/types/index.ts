import type { DeckCard } from '../lib/casinoData';

export type TileState = 'hidden' | 'available' | 'inprogress' | 'complete';
export type SlotStatus = 'Unstarted' | 'In-Progress' | '100%' | 'Goaled' | 'Done';
// S1 types: town / town_center / boss. S2 replaces them with castle (the D6
// start tile) plus dungeon and tower doorways — the S1 members stay in the union
// so the archived season keeps rendering.
export type TileTypeKey =
  | 'town' | 'town_center' | 'battle' | 'puzzle' | 'elite' | 'boss'
  | 'castle' | 'dungeon' | 'tower';

/**
 * Which board geometry a season uses. The specs themselves live in
 * src/lib/board.ts; the id is declared here so season types can reference it
 * without board.ts and types/ importing each other.
 */
export type BoardId = 's1' | 's2';
export type TriState = 'on' | 'off' | 'special';
export type AdvClass = 'Warrior' | 'Mage' | 'Rogue' | 'Cleric' | 'Ranger' | 'Paladin' | 'Bard' | 'Druid';
export type CasinoDeckChoice = 'purist' | 'unconsoled' | 'indie' | 'safety';
// Which card game a casino table is pinned to (S1.5 multi-table model).
// `finale` is the season CLOSER, not part of the table rotation.
// ⚠️ It is deliberately absent from `CASINO_GAME_ORDER`, which drives respawn
// (`pickNextCasinoGame`), the `casinoSeries` counters and `minCasinoAnte`. Adding it
// there would put the finale in the rotation and zero the minimum ante. The Coat
// reads `COAT_TABLE_TYPES` instead, which is that array plus this.
export type CasinoGame = 'five_card_draw' | 'seven_card_stud' | 'holdem' | 'blackjack' | 'finale';

/** A finale card's worth, 1–5. Set by inverse weighted popularity — see `finaleStars.ts`. */
export type FinaleStars = 1 | 2 | 3 | 4 | 5;

/**
 * One player's history at the finale, held on the MISSION rather than the seat.
 *
 * ⚠️ It has to live outside `participants/{uid}`, because three paths delete a
 * finale seat — stand-down, the `startBy` sweep and an admin removal — and a
 * counter that vanished with the seat would hand back a free entry
 * (fold → stand down → re-enlist). `kickedPlayers` is the existing precedent for
 * a record that outlives its seat.
 */
export interface FinalePlayRecord {
  /** How many boards this player has folded. The first is free; each later board costs gold. */
  folds:   number;
  /** Set once they lock in. This is what enforces one play each. */
  played?: true;
}

export interface ShopItem {
  id: string;
  name: string;
  description: string;
  cost: number;
  consumable: boolean;
}

export interface AdvSlot {
  name: string;       // player-chosen slot name, e.g. "BrisbeLTTP"
  game: string;       // game title, e.g. "Link To The Past"
  details?: string;   // optional extra info for complex challenges
  status?: SlotStatus;
  room?: 1 | 2;       // bifurcated tiles: which room this slot belongs to
  bonusXP?: number;   // extra XP awarded to the player who completes this slot
  bonusGold?: number; // extra gold awarded to the player who completes this slot
  // Three timestamps of unequal weight (ms epoch, or null). They drive the status
  // report AND the landing page's idle badges. The first two are stamped from
  // Cheesetracker on sync; the third is written by the player here.
  //   lastActivity — STRONG: last server-verified activity from the Archipelago
  //                  server (the real "still playing / making progress" signal).
  //   lastChecked  — WEAK: the player's last manual self-report vouching status
  //                  (e.g. "I'm stuck"); may be inaccurate.
  //   lastReported — WEAK: stamped when the player saves `note` below. The same
  //                  kind of unverified claim as lastChecked, made in our UI
  //                  instead of Cheese's, and weighted identically. Deleting the
  //                  note does NOT clear it — the report was still made.
  lastActivity?: number | null;
  lastChecked?: number | null;
  lastReported?: number | null;
  // The player's own explanation of where this slot stands ("stuck behind a Varia
  // gate", "travelling until Sunday"). Written via the `setSlotStatusNote`
  // callable, which stamps `lastReported` in the same update. Readable by anyone
  // at the table; editable only by the slot's owner.
  note?: AdvStatusNote;
  // This slot was CLAIMED from a vacated seat rather than dealt to its holder.
  // On every world it bars the claimant from passing the slot on to a merc. The
  // pay effects are casino only: its card pays out flat (no deck boost — the
  // claimant never chose the deck), and it carries its OWN pot weight rather than
  // a slice of the holder's hand, because it was carved off a different seat with
  // a different `lockedCount`. Storing the fraction on the slot keeps that unambiguous: a
  // seat-level total could not say which slot contributed what.
  claimed?: boolean;
  claimedFraction?: number;
  claimedFrom?: string;   // the vacating player's name, for provenance
  // A MERCENARY helping on this slot. Lighter than a claim: the slot stays the
  // owner's (their adventurer / mission claim, their status-report incidents),
  // the merc holds no seat and spends no claim — they just get 60% of this slot's
  // value at settle (XP and gold alike; for casino, 60% of its card and of its
  // pot weight). Written only by the `setSlotMerc` callable. See mercLogic.ts.
  merc?: SlotMerc;
}

export interface SlotMerc {
  playerId:   string;
  playerName: string;   // display name at the time of hire, for rendering
  since:      number;   // ms epoch
  by?:        string;   // uid that set it — the owner, or the admin
}

/**
 * What a player declares when joining a world (map plan §0.5.1): one entry per
 * game they are bringing, 1–5 of them. It is the subset of `AdvSlot` a player
 * authors — status, timestamps, room and the casino's card fields are all
 * stamped later by the system, never by the join form.
 */
export interface DeclaredSlot {
  name:     string;
  game:     string;
  details?: string;
}

export interface AdvStatusNote {
  text: string;
  timestamp: number;
}

export interface TileAdventurer {
  advId: string;
  name: string;
  cls: AdvClass;
  owner: string;       // player ID
  ownerName: string;   // display name for rendering
  slots?: AdvSlot[];
  room?: 1 | 2;
  statusNote?: AdvStatusNote;
  /**
   * When this player's config was verified present, ms epoch — the
   * type-agnostic "has submitted" marker (map plan §0.5.9). Stamped by the join
   * path in the same write as the join.
   *
   * It exists because the host board renders from world state alone (hitting
   * Storage once per seat is not an option), and because the casino's `played`
   * flag is casino-only. Absent on a CLAIMANT, who adopts a live slot and never
   * submits anything. Read it through `seatOwesConfig`, never directly.
   */
  yamlAt?: number;
  /**
   * The host denied this player's config (`adminDenyChallengeYaml`): the stored
   * file is deleted and the player is prompted to resubmit, which clears all
   * three. The same fields, with the same meaning, as on a casino
   * `GMParticipant`. Server-written only — the rules pin them against the owner.
   */
  yamlDenied?:       boolean;
  yamlDeniedReason?: string;
  yamlDeniedAt?:     number;
}

export interface Tile {
  state: TileState;
  // The tile's generated type, persisted from S2 onward. It is derived from the
  // season seed at runtime (tileGen), but the DB rules cannot run that code —
  // and "you may not join a dungeon/tower/castle" has to be enforced
  // server-side. Absent on S1 records, which predate it; read it through
  // typeKeyForCoord, never directly.
  typeKey?: TileTypeKey;
  required: number;
  adventurers: Record<string, TileAdventurer>;  // keyed by advId
  name: string;
  release: TriState;
  collect: TriState;
  hint: number;
  details: string;
  rules?: string;
  traits?: Record<string, { value: number }>;
  publicSlots?: AdvSlot[];
  claimableSlots?: Record<string, AdvSlot[]>;
  // Lock-time target rolls, written when the tile enters `inprogress` and
  // cleared on every transition away from it (see setTileState). Arrays because
  // Stunning/Taunt/Thief target several players at their higher levels.
  // Read them through rolledTargets() in lib/traits.ts, never directly — it
  // handles the S1 singulars below.
  stunnedAdvIds?: string[];
  tauntedAdvIds?: string[];
  thiefAdvIds?:   string[];
  /** @deprecated S1 shape — single target, and no thief field existed. */
  stunnedAdvId?: string;
  /** @deprecated S1 shape — see stunnedAdvId. */
  tauntedAdvId?: string;
  link: string;
  link2?: string;
  // When the room link first went up — the Elapsed clock's origin, mirroring GMMission.
  // Stamped on first link set, cleared when the link is removed.
  linkedAt?: number;
  // When the most recent official status report reset this challenge's timer.
  // Drives the status report's "Recently Reported" bucket.
  lastReportAt?: number;
  // Per-player count of official reports where the player had ≥1 Problem slot here.
  // Read at completion to auto-warn players with 5+ incidents.
  statusIncidents?: Record<string, number>;
  // Players kicked off this tile while it was in progress (see KickRecord).
  kickedPlayers?: Record<string, KickRecord>;
  tracker?: string;
  tracker2?: string;
  cheese?: string;
  cheese2?: string;
  // Room-pace samples, one tree per cheese room — `roomProgress2` is the second
  // room of a bifurcated tile, mirroring `cheese`/`cheese2`. Keyed by ms epoch.
  roomProgress?: Record<string, RoomProgressSample>;
  roomProgress2?: Record<string, RoomProgressSample>;
  gold: number;
  xp: number;
  bonusXP: number;
  diffBonus: number;
  baseRelease: TriState;
  baseCollect: TriState;
  baseHint: number;
  adminOverride: boolean;
  shopId?: string;
  slotsLocked?: boolean;
}

export interface Adventurer {
  id: string;
  firstName: string;
  lastName: string;
  cls: AdvClass;
  busy: boolean;
  busyTile: string | null;
}

export interface PlayerFeats {
  level3?: string;
  level5?: string;
  level7?: string;
}

export interface PlayerWarning {
  timestamp: number;
  message: string;
  auto?: boolean;
}

// One entry in `config/bannedDiscordIds`, keyed by the bare Discord snowflake.
// Pre-emptive: checked by exchangeDiscordCode before any account is minted, so
// it applies to people who have never signed in. See database.rules.json.
export interface DiscordBan {
  reason?: string | null;
  ts:      number;          // when the ban was applied
  by:      string;          // admin uid
  handle?: string | null;   // Discord username, stamped on a rejected attempt
  lastAttemptAt?: number;   // last time this ID tried to sign in
}

export interface Player {
  id: string;
  displayName: string;
  xp: number;
  gold: number;
  adventurers: Record<string, Adventurer>;  // keyed by adventurer id
  inventory: Record<string, number>;         // itemId → quantity owned
  xpHistory?: number[];                      // archived XP totals from previous campaigns
  nameColor?: string;                        // color ID from NAME_COLORS palette
  preferredDeckChoice?: CasinoDeckChoice;    // last casino deck picked; pre-fills the picker next cohort
  // Two independent flags, read together as one tri-state by `playerStatus`:
  // active (neither set) → restricted → disabled. `disabled` is the kill-switch
  // (it also disables the Auth account); `restricted` is a play-on penalty that
  // only changes when the player gets their claims back — see `restricted`.
  disabled?: boolean;
  // Restricted: plays as normal, but claims are NOT released early. A restricted
  // player keeps holding a mission claim / tile adventurer until the world itself
  // resolves (the mission or tile completes), instead of the moment their own
  // slots all go terminal. This is the pre-pooled-claims behaviour, applied as a
  // penalty to one player. Every early-release site gates on `releasesClaimsEarly`
  // (client) or an inline `restricted` check (functions/tickSlotStatuses); the
  // completion paths clear claims for everyone and are deliberately untouched.
  restricted?: boolean;
  feats?: PlayerFeats;
  warnings?: Record<string, PlayerWarning>;
  discordHandle?: string;
  avatarHash?: string | null;
  joinedAt?: number;
  // Missions the player currently holds a claim on. A claim is held from enlist
  // until the player's slots on that mission are all free (100%/Goaled/Done),
  // then it is auto-released on the next status sync — the mission analogue of an
  // adventurer's busy/busyTile clearing on a Challenge. Capacity is per-player
  // (missionClaimCapacity); a player may hold several settling tables at once but
  // only `capacity` un-finished ones. Replaces the old scalar `activeMission`.
  activeMissions?:    Record<string, true>;
  basicTrainingDone?: boolean;
  // Casino: which game types this player has successfully completed a table of.
  // When all four are true, the Coat of Many Colors is granted (name-color unlock).
  casinoGamesCompleted?: Partial<Record<CasinoGame, boolean>>;
}

export interface OrbConfig {
  /**
   * Indices into ALL_ORBS, one per elite position in row-major order.
   *   S1 — 5 entries (its five surface elites).
   *   S2 — 9 entries: [0..2] the three surface elites, [3..8] the six dungeon
   *        elites (two per dungeon), which do not exist until Phase 3 but are
   *        assignable now so the season's orb layout can be authored up front.
   */
  eliteDrops: number[];
  // ── S1 only ────────────────────────────────────────────────────────────────
  // S2 has no shop tiles and no edge-tile orbs: all nine come from elites, and
  // the Tower's gate replaced bossMinOrbs (see TOWER_FLOOR_ORBS). Left optional
  // rather than removed so archived S1 configs still typecheck.
  shopOrbs?: number[];     // indices into ALL_ORBS for each shop town
  battleOrb?: number;      // index into ALL_ORBS for edge battle reward
  puzzleOrb?: number;      // index into ALL_ORBS for edge puzzle reward
  bossMinOrbs?: number;
  bossNegEffects: Record<string, string>;  // orbId -> curse text
}

export interface OrbDef {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly icon: string;
}

export interface GameMeta {
  // NOTE: adminId moved to config/adminId (global, season-independent).
  // kmkActiveListId is gone — KMK lists now carry their own `active` flag.
  initialized: boolean;
  seed: number;
}

// ── Season config (global, at config/) ────────────────────────────────────────

/** Which root UI a season renders. */
export type SeasonShell  = 'map' | 'casino';

/**
 * draft    — unlaunched. NOT listed in the public config/seasonList; readable
 *            and playtestable only by admin + alpha users.
 * active   — live and public.
 * closing  — public and still writable, but no new missions spawn. In-flight
 *            missions play out to completion.
 * archived — public, frozen. Read-only to everyone but admin.
 */
export type SeasonStatus = 'draft' | 'active' | 'closing' | 'archived';

/** An entry in the PUBLIC config/seasonList (live + archived seasons only). */
export interface SeasonListEntry {
  label:  string;
  shell:  SeasonShell;
  status: Exclude<SeasonStatus, 'draft'>;
  /**
   * Which board geometry this season renders. Absent means `s1` (5x7, town
   * centre at D3), so every pre-existing config entry keeps working untouched.
   * S2 sets `s2` (6x7, Castle at D6). See src/lib/board.ts.
   */
  board?: BoardId;
  /** Casino tables kept open concurrently. Per-season so S2 can differ from S1.5. */
  casinoOpenTables?: number;
}

/** An entry in the PRIVATE config/draftSeasons (admin + alpha only). */
export interface DraftSeasonEntry {
  label: string;
  shell: SeasonShell;
  /** Board geometry — see SeasonListEntry.board. */
  board?: BoardId;
  casinoOpenTables?: number;
}

export interface SeasonConfig {
  adminId:          string;
  activeSeasonId:   string;
  minClientVersion: number;
  seasonList:       Record<string, SeasonListEntry>;
  /** Only present for admin/alpha readers; undefined for normal players. */
  draftSeasons?:    Record<string, DraftSeasonEntry>;
  /** Only present for admin/alpha readers. */
  alphaUsers?:      Record<string, boolean>;
}

/** The season the client is currently rendering, resolved from SeasonConfig. */
export interface ResolvedSeason {
  id:     string;
  label:  string;
  shell:  SeasonShell;
  /** Resolved board geometry. SeasonProvider publishes it via setActiveBoard. */
  board:  BoardId;
  status: SeasonStatus;
  /** True when viewing an unlaunched season (admin/alpha preview + playtest). */
  isDraft: boolean;
  /** False for archived seasons — the UI should render read-only. */
  writable: boolean;
}

// ── Keymaster's Keep ──────────────────────────────────────────────────────────
export type KmkStatus = 'Incomplete' | 'Pending' | 'Verifying' | 'Complete';

export interface KmkTask {
  trial: string;
  desc: string;
  order: number;
  status: KmkStatus;
  playerId?: string | null;
  playerName?: string | null;
  claimedAt?: number | null;
}

export interface KmkArea {
  name: string;
  order: number;
  locked: boolean;
  tasks: Record<string, KmkTask>;
}

export interface KmkList {
  name: string;
  createdAt: number;
  areas: Record<string, KmkArea>;
  /**
   * Lists come and go and MULTIPLE may be active at once, so activation is a
   * property of each list rather than a single global pointer. (Replaces the
   * old game/meta/kmkActiveListId.) KMK is global — not season-scoped.
   */
  active?: boolean;
}

export interface OrbAcquisition {
  method: 'battle' | 'puzzle' | 'elite' | 'boss' | 'shop' | 'admin';
  tileCoord: string;
  tileName?: string;
  buyerName?: string;
}

// S1's per-town shop. Four of them, one per town tile, each with an optional orb
// slot. RETAINED for archived-season rendering — S1 data still holds these nodes
// and `TownLightbox` still draws them. S2 uses `GlobalShop` below.
export interface Shop {
  id: string;
  name: string;
  orbId: string | null;
  itemIds: string[];
}

// S2's single shop (map plan §1.8, decision 17). No `orbId`: S2 sources all nine
// orbs from elite drops, so nothing is bought with gold. No `name` or `id` either
// — there is one, and it lives at a fixed path.
export interface GlobalShop {
  itemIds: string[];
}

export interface GameState {
  tiles:    Record<string, Tile>;
  players:  Record<string, Player>;
  missions: Record<string, GMMission>;
  // Settled tables/cohorts. Already arrives with the season subscription (it is a
  // child of the season root), so reading it here costs no extra bandwidth.
  missionsHistory: Record<string, GMMission>;
  orbState: Record<string, OrbAcquisition>;
  orbConfig: OrbConfig;
  // S1: one shop per town tile, keyed by shop id. Empty on an S2 season.
  shops:    Record<string, Shop>;
  // S2: the single global shop. Absent on an S1 season, so every reader must treat
  // a missing node as "no shop", never as an error.
  shop?:    GlobalShop;
  // Casino-season audit trail of weekly gold-floor top-ups — the one place outside
  // gold enters the economy. Absent (→ {}) in map seasons. Written by weeklyGoldTopUp.
  goldTopUpLog: Record<string, GoldTopUpEntry>;
  // Admin Status Report snapshots, keyed by push id, capped at the newest 10.
  // Arrives free with the season subscription.
  statusReports?: Record<string, OfficialReport>;
  meta:     GameMeta;
}

// ── Official Status Report snapshots ─────────────────────────────────────────
// Persisted when an admin runs an official report; see src/lib/statusReport.ts.

// ⚠️ `allIdle60` is a persisted WIRE VALUE, not a live threshold. It predates the
// 60h→72h move and stored reports still carry it, so the string stays put while
// WARN_ALL_STALE_HOURS supplies the number the text renders. Do not rename it.
// ── Room progress ────────────────────────────────────────────────────────────
// One periodic sample of a whole ROOM's check progress, summed across every game
// in its Cheesetracker payload. Written by `tickSlotStatuses`, which already
// fetches that payload for every in-progress room — the sample costs no extra
// call. Stored as `roomProgress/{msEpoch}: RoomProgressSample`, so appending is a
// single leaf write and pruning is a null, rather than rewriting an array.
//
// ⚠️ `total` is stored RAW, never as a precomputed percentage, because it MOVES:
// a slot that has not connected yet reports `checks_total: 0` and adds its whole
// location count on first connect, and a voided card sits in the denominator
// forever. A stored percentage cannot tell "nobody played" from "the room grew",
// which would have the report accuse a world that just gained a player.
export interface RoomProgressSample {
  done:  number;   // `checks_done`  summed over every game in the room
  total: number;   // `checks_total` summed the same way
}

// `roomCaution` / `roomDanger` are WORLD-general (no playerId) and carry no slot
// names — the finding is about the room's pace, not about anyone's slot. Like
// `allIdle60` these are persisted wire values: never rename one, and let the
// rendered text read the threshold constants so the two cannot drift.
export type StatusWarnCode =
  | 'lastPlayer' | 'lastChecker' | 'noActivity144' | 'allIdle60'
  | 'roomCaution' | 'roomDanger';

/** Slots a problem player is MERCING for one owner, on a stored report. */
export interface OfficialMercOwner {
  playerId:   string;
  handle:     string;     // "@discordHandle" of the slot's owner
  slots:      string[];   // the problem slots they merc for them
  escalated?: string[];   // the subset quiet long enough (⛔) to ping the owner too
}

export interface OfficialProblemPlayer {
  playerId:  string;
  handle:    string;    // "@discordHandle"
  stalled:   string[];  // In-Progress problem slot names ("Status on …?")
  unstarted: string[];  // Unstarted problem slot names ("Don't forget to start …")
  // Set when some of those slots are ones this player is mercing. The merc is the
  // one pinged and charged; the owner is pinged as well only for `escalated`.
  mercFor?:  OfficialMercOwner[];
  // Longest quiet period (whole hours) across this player's problem slots, frozen
  // at run time: since the last sign of life, or since the room went up for a
  // never-touched Unstarted slot. Drives the excuse ledger's ⚠ (6d) / ⛔ (8d)
  // escalation icon. Optional: absent when unknown and on reports stored before
  // the field existed — both render no icon.
  quietHours?: number;
  // ── Excused ────────────────────────────────────────────────────────────────
  // The admin accepted an explanation given OUTSIDE the tracker (typically in
  // Discord) — the automated signals can't see it, so the flag is manual. An
  // excused player is kept in the snapshot for the audit trail but is dropped
  // from the player-facing Problems block and never charged a statusIncident.
  // Set either before the run (from the live card) or after it (on the stored
  // report, which refunds the incident it already charged).
  excused?:       boolean;
  excusedReason?: string;   // optional free text, e.g. "explained in Discord"
  excusedAt?:     number;
  excusedBy?:     string;   // admin uid
}

export interface OfficialProblemWorld {
  kind:    'mission' | 'tile';
  id:      string;      // missionId or tile coord
  name:    string;
  players: OfficialProblemPlayer[];
}

export interface OfficialWarnItem {
  code:     StatusWarnCode;
  playerId?: string;    // present for player-specific codes (all but allIdle60)
  handle?:   string;
  // Names of the slots that actually tripped this warning. For player-specific
  // codes these are that player's slots; for the world-general allIdle60 they
  // are every idle slot in the world, across players. Optional because reports
  // stored before this field existed have none.
  slots?:    string[];
  // Pre-rendered specifics for codes whose numbers cannot be recomputed later —
  // the room-pace items, whose samples are pruned at 14 days while reports are
  // kept for 10 runs. Rendering it at build time is what keeps an old report
  // readable after its samples are gone.
  detail?:   string;
}

export interface OfficialWarnWorld {
  kind:      'mission' | 'tile';
  id:        string;
  name:      string;
  handled:   boolean;   // admin marked the warning addressed
  handledAt?: number | null;
  items:     OfficialWarnItem[];
}

export interface OfficialReport {
  ts:       number;     // when the report was run (also the timer origin for its worlds)
  runBy?:   string;     // admin uid
  problems: OfficialProblemWorld[];
  warnings: OfficialWarnWorld[];
}

// One gold injection from outside the game economy. Two sources write here:
// `weeklyGoldTopUp` (a player below the floor raised to it) and the admin's manual
// grant on the Players page. Both belong in the same ledger — the money-in audit
// only means anything if it accounts for every coin that wasn't won at a table.
export interface GoldTopUpEntry {
  ts:               number;  // epoch ms of the top-up
  uid:              string;
  playerName:       string;
  granted:          number;  // gold added — the floor gap, or the admin's amount (may be NEGATIVE on a manual clawback)
  resultingBalance: number;  // the floor for weekly; the expected new balance for manual
  // Absent on every entry weeklyGoldTopUp has ever written, so a MISSING kind
  // reads as 'weekly' — never default it the other way.
  kind?:            'weekly' | 'manual';
  reason?:          string;  // manual only, optional (why the admin adjusted it)
}

export interface AuthUser {
  id: string;
  displayName: string;
}

export type GMMissionType  = 'basic' | 'patrol' | 'casino';
export type GMMissionState = 'forming' | 'inprogress' | 'complete';

// Shared odds table for casino missions; all participants' gambits write to this.
export interface CasinoStats {
  release: number;  // 0–100 — percentage chance release is ON at deploy
  collect: number;  // 0–100 — percentage chance collect is ON at deploy
  hint:    number;  // hint cost modifier (percentage)
  xp:      number;  // XP floor; raised by penalty gambits
}

// One money-moving or outcome event in a casino mission's audit trail.
export interface CasinoLogEntry {
  ts:           number;
  uid:          string;
  playerName:   string;
  // 'adminvoid' — a card (or a whole seat) was VOIDED: killed outright, no
  // replacement possible, its pot weight released back to the table.
  // 'adminkick' — a card (or a whole seat) was KICKED: the AP slot survives and is
  // reopened as a claimable slot, its pot weight reserved for whoever takes it.
  event:        'deal' | 'reroll' | 'gambit' | 'lock' | 'fold' | 'playon' | 'adminvoid' | 'adminkick' | 'claim';
  game?:        CasinoGame;
  amount?:      number;           // gold the player paid for this event (negative = paid TO the player)
  potAdd?:      number;           // gold added to the shared pot from this event
  goldSwing?:   number;           // final reward at 'lock', and the RECOMPUTED reward at 'adminvoid'
  deckChoice?:  CasinoDeckChoice; // at 'lock'
  gambitDefId?: string;           // at 'gambit'
  cardName?:    string;           // at 'adminvoid' — the card the host struck
}

export interface GMParticipant {
  playerId:    string;
  playerName:  string;
  avatarHash?: string | null;   // Discord avatar hash, stamped at enlist (for the seat icon)
  joinedAt:    number;
  slots?:      AdvSlot[];
  statusNote?: AdvStatusNote;
  // casino-only fields
  startBy?:     number;              // epoch ms — must start a casino round by this time or be stood down
  played?:      boolean;             // true once the player has locked their casino hand (immutable)
  goldSwing?:   number;              // sum of committed card values; paid out at mission complete
  lockedCards?: DeckCard[];          // the cards this seat COMMITTED, written from the secret hand at
                                     // lock so the landing can show them (they map 1:1 to the public
                                     // slots, so nothing secret is exposed). Only set once played.
  casinoXp?:    number;              // XP earned from gambits; merged into mission.xp at deploy
  // The number of cards this seat held when it LOCKED — the denominator for every
  // pot fraction carved off it. Stamped once at lock and never moved, so repeated
  // voids/kicks each carve a consistent 1/lockedCount rather than an ever-growing
  // slice of a shrinking hand. Claimed cards never change it (they carry their own
  // fraction from the seat they came from).
  lockedCount?: number;
  /**
   * Cards the HOST has struck off this seat (`adminRemoveCasinoSlot`), by uid.
   *
   * The admin's removal rewrites `slots` / `lockedCards` / `goldSwing`, but it
   * cannot touch the seat's dealt POOL — the secret hand, the hole+community, or
   * the finale row — which is what `resubmitCasinoYaml` re-selects from. Without
   * this list a denied player simply re-picks the card the host just took off
   * them: after a KICK that card is live as someone else's claimable slot, so the
   * room ends up with two slots for one card and the pot pays weight for both;
   * after a VOID the card was declared unplayable and its weight already released
   * to the table, so re-picking it over-pays against a denominator that has
   * already shrunk.
   *
   * ⚠️ OWN cards only. A claimed card's uid belongs to ANOTHER player's deck —
   * `DeckCard.uid` is a per-deck index from 0 — so recording one could exclude an
   * unrelated own card that happens to share the number. A claimed card is absent
   * from this seat's pool in any case.
   */
  removedCardUids?: number[];
  gambitPlayed?: boolean;            // true once the player has played (or skipped) their gambit
  gambitOffer?:  string[];           // the gambit defIds the server dealt this seat (authoritative — the
                                     // only ones playCasinoGambit will accept); drawn from the shared deck
  // Set when the host denies this seat's uploaded config: the stored YAML is
  // deleted and the seat is flagged so the player is prompted to resubmit (works
  // whether the table is still forming or already in progress). Cleared on resubmit.
  yamlDenied?:       boolean;
  yamlDeniedReason?: string;
  yamlDeniedAt?:     number;
  gameType?:    'poker' | 'blackjack'; // legacy single-sitting selector; Hold 'Em uses mission.casinoGame
  rerolled?:    boolean;             // true once the poker reroll has been used this session
  deckChoice?:  CasinoDeckChoice;    // which deck variant this seat is drawing from this cohort
  // Hold 'Em (two-sitting) only:
  holeLocked?:  boolean;             // sitting 1: hole cards anted + locked in
  playedOn?:    boolean;             // sitting 2: paid the play-on and selected the final hand
  // Stamped onto the ARCHIVED copy at settle (see completeMission). The pot split
  // has a random remainder, so the ledger cannot re-derive it — it must be recorded.
  potShare?:    number;              // gold this seat took from the pot
  net?:         number;              // goldSwing − mercOut + potShare − entry costs actually paid
  mercOut?:     number;              // card gold this seat handed to mercs at settle (its pot share already excludes theirs)
  /**
   * When this player's config was verified present, ms epoch — the
   * type-agnostic "has submitted" marker (map plan §0.5.9). Stamped by the join
   * path in the same write as the join.
   *
   * It exists because the host board renders from world state alone (hitting
   * Storage once per seat is not an option), and because the casino's `played`
   * flag is casino-only. Absent on a CLAIMANT, who adopts a live slot and never
   * submits anything. Read it through `seatOwesConfig`, never directly.
   */
  yamlAt?: number;
  // ── The finale (casinoGame === 'finale') ────────────────────────────────────
  /** Which of the three rows this seat took. The kept cards must all come from it. */
  finaleRow?:      1 | 2 | 3;
  /** Which reels (0–4) the one free reroll respun, kept for the audit. */
  finaleRerolled?: number[];
  /**
   * The deck variant the seat's current BOARD was dealt from, stamped by
   * `dealFinaleBoard`. Read it through `deckChoiceOf`, which prefers it over
   * `deckChoice` — the player's standing pick can still move behind a concurrent
   * deal, and pricing a board off a deck it was not built from is a real gold
   * difference (±10%). Nulled by a fold, with the board it describes.
   */
  finaleDeck?:     CasinoDeckChoice;
}

export interface GMMission {
  id:              string;
  type:            GMMissionType;
  series:          number;
  label:           string;
  state:           GMMissionState;
  baseMax:         number;
  xp:              number;
  gp:              number;
  traits?:         Record<string, { value: number }>;
  release:         TriState;
  collect:         TriState;
  hint:            number;
  link?:           string;
  // When the room link first went up. The Elapsed clock runs from here, not from
  // deploy — players can't actually start until there's a room to join. Cleared
  // when the link is removed, so a re-added link restarts the clock.
  linkedAt?:       number;
  // When the most recent admin status report was filed. The "since last report"
  // clock runs from here; unset (no report yet) falls back to the Elapsed origin.
  lastReportAt?:   number;
  // Per-player count of official reports where the player had ≥1 Problem slot here.
  // Read at completion to auto-warn players with 5+ incidents.
  statusIncidents?: Record<string, number>;
  tracker?:        string;
  cheese?:         string;
  // Room-pace samples keyed by ms epoch (see RoomProgressSample). Stripped by
  // `archivedMission` — it is live telemetry, not part of the settled record.
  roomProgress?:   Record<string, RoomProgressSample>;
  firstJoinAt:     number | null;
  createdAt:       number;
  deployedAt?:     number;
  // When the mission settled into missionsHistory. Stamped by `archivedMission`,
  // so rows archived before it existed have none — read it through
  // `missionSettledAt`, which falls back to the deploy/creation clock.
  completedAt?:    number;
  participants:    Record<string, GMParticipant>;
  // Vacated slots waiting for a replacement. Two shapes are accepted on read (see
  // `normalizeClaimEntry`): a bare AdvSlot[] is the legacy/non-casino form, while
  // casino tables write the richer ClaimableEntry so the card's gold value and pot
  // fraction survive the kick — a bare array destroys both.
  claimableSlots?: Record<string, AdvSlot[] | ClaimableEntry>;
  slotsLocked?:   boolean;
  // casino-only fields
  variableReward?: boolean;                         // true → show "50+ XP / ? GP" until locked
  tableUrl?:       string;                          // route opened in a new tab
  entryCosts?:     { label: string; gold: number }[]; // house-cut note on the mission card
  pot?:            number;                          // shared gold pot; seeded at cohort creation
  casinoStats?:    CasinoStats;                     // shared odds table modified by gambits
  // The odds this table ROLLED at creation, frozen. Every table rolls its own
  // release/collect (rollTableSetup), so drift can only be measured against this
  // — not against CASINO_START_STATS, which is merely where the roll centres.
  casinoOpenStats?: CasinoStats;
  // The pot this table OPENED with (rollTableSetup), frozen. The opening pot is
  // variable (4×seats² + difficulty + premium) and is never logged as a potAdd, so
  // the audit needs it banked to reconcile the pot and to sum injected money.
  casinoOpenPot?:  number;
  casinoLog?:      Record<string, CasinoLogEntry>;  // audit trail of money-moving/outcome events
  casinoGame?:     CasinoGame;                      // which game this table is pinned to (multi-table)
  community?:      DeckCard[];                       // Hold 'Em: shared PUBLIC community cards (post-reveal)
  communityDrawnAt?: number;                        // Hold 'Em: when community was dealt; also the phase-2 gate
  // ── Pot-share bookkeeping (casino) ──────────────────────────────────────────
  // The number of seats that had LOCKED a hand when this table deployed — the
  // denominator every pot share is measured against. Banked because a voided or
  // kicked seat is deleted from `participants`, which makes the original count
  // unrecoverable at settle.
  casinoShareUnits?: number;
  // Running total of pot weight RELEASED back to the table by voids. Voiding kills
  // a slot outright, so its weight rejoins the split: the effective denominator is
  // `casinoShareUnits − casinoVoidedShare`, which raises every survivor's share.
  // Kicks deliberately do NOT touch this — their weight stays reserved on the
  // claimable slot for whoever takes it, and goes unpaid if nobody does.
  casinoVoidedShare?: number;
  // Stamped onto the ARCHIVED copy at settle: what each mercenary took home from
  // this world, keyed by their playerId. Casino gold includes their slice of the
  // pot, whose random remainder means the ledger could not re-derive it.
  mercPayouts?: Record<string, MercPayout>;
  // Players kicked off this mission while it was in progress (see KickRecord).
  kickedPlayers?: Record<string, KickRecord>;
  // ── The finale (casinoGame === 'finale') ────────────────────────────────────
  // Star value per card NAME, FROZEN when the table is created and the only thing
  // read at settle. Frozen for two reasons, both breaking: the finale's own hands
  // are casino seats, so computing live would let it shift its own tiers as it is
  // played; and a player's payout could then move between their spin and
  // settlement. It is also the audit trail for "why was Sonic worth five".
  finaleStars?:    Record<string, FinaleStars>;
  // When entry closes. ⚠️ This is NOT when the table deploys — closing entry and
  // deploying are two moments with the whole closing phase in between. All it does
  // is shut the cap: `currentMaxSlots` returns Infinity before this instant and the
  // seated count after it, which makes the table read as full and lets the ordinary
  // `shouldDeploy` / enlist / triage machinery handle the rest unforked. The seats
  // already in then finish choosing a row and submitting configs, and the table
  // deploys when the last of them locks in — see `finaleEntryClosed`. Also drives
  // the player-facing countdown.
  finaleClosesAt?: number;
  // Per-player fold/played history that outlives seat deletion — see FinalePlayRecord.
  finalePlays?:    Record<string, FinalePlayRecord>;
}

// A player kicked off a world while it was IN PROGRESS — the abandonment that
// reopens their slots for someone else. Keyed by playerId on the world itself
// (`kickedPlayers`), and never cleared: for the rest of that world the player may
// not claim one of its open slots back, nor be hired as a merc on any of its
// slots. Written by every in-progress kick path and by a player reset. A forming
// removal writes none — nothing was abandoned.
export interface KickRecord {
  at:    number;   // ms epoch
  name?: string;   // display name at the time, for the admin's reference
}

export interface MercPayout {
  playerName: string;
  xp:         number;
  gold:       number;
  slots:      number;   // how many slots they were mercing
}

// A vacated slot offered up for another player to take over. Only created from an
// in-progress table, so the Archipelago room already exists and the claimant is
// adopting a live slot — there is no config to collect, which is why claiming is
// instant. Written by the kick paths; voids deliberately create none.
export interface ClaimableEntry {
  slots:         AdvSlot[];   // the live slot(s), carried whole: name, game, details, status, timestamps
  card?:         DeckCard;    // casino: the card behind the slot — the ONLY surviving record of its gold value
  potFraction?:  number;      // casino: share of one seat's pot unit this slot carries (1 / lockedCount)
  fromPlayerId?:   string;    // provenance: who vacated it
  fromPlayerName?: string;
  createdAt?:    number;
}

// ── Host peek: an admin-only reveal of what a casino seat is holding ──────────
// Returned by the `adminGetCasinoHands` callable, which reads the seat's pool out
// of seasonSecrets/ with the Admin SDK — no client, the admin's included, may read
// that tree. `origin` is what makes the pool readable:
//   'hole' / 'hand' — the seat's own private cards
//   'community'     — Hold 'Em's SHARED five: an option for every seat at the table,
//                     not this player's private holding
//   'claimed'       — adopted from a vacated seat, so it was never a card this
//                     player could have chosen differently
export interface CasinoPeekCard {
  card:      DeckCard;
  origin:    'hole' | 'community' | 'hand' | 'claimed';
  committed: boolean;
}

export interface CasinoSeatPeek {
  uid:        string;
  playerName: string;
  played:     boolean;
  // False once the secret pool is gone — a settled table has its secrets purged by
  // onMissionComplete, leaving only the committed cards. Not an error, but the
  // "what else could they have picked" half of the answer is unrecoverable.
  poolKnown:  boolean;
  cards:      CasinoPeekCard[];
}

export interface CompletedChallenge {
  coord:       string;
  name:        string;
  xpAwarded:   number;
  goldAwarded: number;
  completedAt: number;
}

export type ActivityType =
  | 'tile_complete'
  | 'tile_inprogress'
  | 'tile_available'
  | 'orb_collected'
  | 'item_purchased'
  | 'orb_purchased'
  | 'mission_deploy'
  | 'mission_complete';

export interface ActivityEntry {
  id: string;
  timestamp: number;
  type: ActivityType;
  message: string;
  icon: string;
}
