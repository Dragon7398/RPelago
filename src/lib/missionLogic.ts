import type { GMMission, GMMissionType, GMParticipant, AdvSlot, CasinoGame, FinaleStars, Tile, TileAdventurer } from '../types';
import { MISSION_DEFS, CASINO_START_STATS, toRoman } from './constants';
import { CASINO_GAMES, CASINO_GAME_ORDER, FINALE_GAME, isFinale, seatSpend } from './casinoData';
import { FINALE_REBUY_GOLD } from './finaleStars';
import { CASINO_XP_FLOOR, rollTableSetup } from './casinoEngine';
import { countUnfinishedSets, normalizeSlots, claimEntries } from './slotHelpers';
import { parseApYaml } from './apYaml';
import { AP_LISTS, apListIndexAt, isCurrentApList, type ApList } from './apLists';
import { casinoMercCuts, mercTotals } from './mercLogic';
import type { TriState } from '../types';

export type GMMissionStatus = 'open' | 'filling' | 'inprogress';

export interface GMMissionCard {
  key:             string;
  mission:         GMMission;
  def:             typeof MISSION_DEFS[string];
  status:          GMMissionStatus;
  maxSlots:        number;
  filled:          number;
  /** Display-only seat count — see `seatTally`. Use this for any "x/y" the player sees. */
  seats:           SeatTally;
  decaySteps:      number;
  decayPct:        number;
  liveSec:         number;
  /** Text for the countdown chip: decay for an ordinary cohort, entry closing for the finale. */
  countdownLabel:  string;
  youIn:           boolean;
  seriesLabel:     string;
  takeable:        boolean;
  disabledReason:  string | null;
  doneLabel:       string | null;
  insufficientGold?: boolean;  // true when the player lacks the casino entry minimum
}

function decayWindowMs(m: GMMission): number {
  return m.type === 'casino' ? 36 * 3600_000 : 24 * 3600_000;
}

export function currentMaxSlots(m: GMMission, now: number): number {
  // ⚠️ The finale has NO SEAT CAP and does not decay — it is time-limited instead
  // (`finaleClosesAt`), and the deadline CLOSES THE CAP rather than deploying the
  // table. While entry is open the cap is Infinity (rather than a large number) so
  // every `filled >= max` gate is false by construction and a stray decay step can
  // never close it. The instant entry closes it becomes the seated count, which is
  // what makes the table read as FULL — and that one change is what lights up the
  // ordinary machinery for the finale's closing phase:
  //
  //   · `enlistInMission` refuses a late entrant on its existing `filled >= max`
  //     gate, so the server enforces the deadline without a guard of its own;
  //   · `shouldDeploy` becomes reachable, and deploys only once every seat has
  //     locked in (its casino arm demands `allSeatsPlayed`);
  //   · `outstandingConfigsBlockRoom` turns the host's config roster from an amber
  //     heads-up into a red block, at exactly the moment chasing those players
  //     starts to matter;
  //   · `missionPendingAction` reaches its forming `configs` / `deploy` arms.
  //
  // A seated count of 0 is safe at every one of those: `filled >= max` refuses a
  // late entrant into an empty closed finale, while the `filled === 0` guards in
  // `shouldDeploy` and the two triage helpers keep it from deploying or complaining.
  //
  // `baseMax` is still written on the mission (the field is required) and is never
  // read for a finale; `seatTally` has its own branch because Infinity does not render.
  if (isFinale(m)) return finaleEntryClosed(m, now) ? filledCount(m) : Infinity;
  if (m.state === 'inprogress') return filledCount(m);
  if (m.firstJoinAt == null) return m.baseMax;
  const steps = Math.floor(Math.max(0, now - m.firstJoinAt) / decayWindowMs(m));
  return Math.max(1, m.baseMax - steps);
}

// Time until the next seat closes (decay lowers max-slots by one), or null when
// decay hasn't started (no first join yet) or the floor of 1 seat is reached.
// Keeps the decay-window constant in one place for any UI that shows a countdown.
export function msToNextDecay(m: GMMission, now: number): number | null {
  // The finale never decays, so there is no next seat to close. Must be checked
  // explicitly: `currentMaxSlots` returns Infinity, which passes the `<= 1` test
  // below and would otherwise render a countdown to nothing.
  if (isFinale(m)) return null;
  if (m.firstJoinAt == null || m.state !== 'forming') return null;
  if (currentMaxSlots(m, now) <= 1) return null;
  const w = decayWindowMs(m);
  return w - (Math.max(0, now - m.firstJoinAt) % w);
}

export function filledCount(m: GMMission): number {
  return Object.keys(m.participants ?? {}).length;
}

/**
 * A mission that has dealt in but has no Archipelago room yet.
 *
 * Deploying a cohort and generating its room are two separate host actions and can
 * sit a day apart — the `linkedAt` clock exists precisely because "a table can sit
 * deployed for a while before it has a room". That gap is a real state players
 * occupy, not a blink, so it needs its own wording: anything that says *live*,
 * counts elapsed time, or shows progress must hold off until the room exists, or
 * the table reads as running while nobody can actually play it.
 *
 * Deliberately keyed on `m.state`, NOT `GMMissionCard.status` — a full-but-forming
 * cohort already reports `status: 'inprogress'` (see `computeMissionCard`) and has
 * no business claiming its room is late.
 */
export function awaitingRoom(m: GMMission): boolean {
  return m.state === 'inprogress' && !m.link;
}

// ── Seat tally (what the UI shows) ────────────────────────────────────────────
/**
 * Seats as the UI should DISPLAY them, which is not always `currentMaxSlots`.
 *
 * Decay lowers the cap but never evicts a seated player, and a casino cohort keeps
 * decaying while it waits for every seat to lock in (`shouldDeploy` also demands
 * `allSeatsPlayed`). So a full table can outlive its own cap and render the
 * nonsense "7/6". The shown max is floored at the fill count instead, and `over`
 * marks the tables where that floor kicked in so they can be flagged — the seats
 * are real, the cap is simply behind them.
 *
 * Gameplay math (deploy, takeable, pot split) must keep using `currentMaxSlots`;
 * this is presentation only.
 */
export interface SeatTally {
  filled: number;
  max:    number;   // never below `filled`
  over:   boolean;  // decay dropped the cap under the fill count
  label:  string;   // "5/6" · "7/7*"
  title:  string;   // tooltip explaining the label
}

export function seatTally(m: GMMission, now: number): SeatTally {
  const filled = filledCount(m);
  // The finale has no cap to show, so there is no "x of y" to render and no `over`
  // state to flag — the pips and rails that index off `max` must draw exactly the
  // seats that exist. Everything reads the tally rather than `currentMaxSlots`
  // precisely so this one branch covers all of them.
  if (isFinale(m)) {
    return {
      filled,
      max:   filled,
      over:  false,
      label: `${filled} seated`,
      title: filled === 1
        ? `1 player has entered the finale. There is no seat limit — entry closes on the deadline.`
        : `${filled} players have entered the finale. There is no seat limit — entry closes on the deadline.`,
    };
  }
  const cap    = currentMaxSlots(m, now);
  const over   = filled > cap;
  const max    = Math.max(cap, filled);
  return {
    filled,
    max,
    over,
    label: `${filled}/${max}${over ? '*' : ''}`,
    title: over
      ? `This table has one or more seats that will decay if a player leaves the table.`
      : `${filled} of ${max} seats taken`,
  };
}

export function allSeatsPlayed(m: GMMission): boolean {
  const participants = Object.values(m.participants ?? {});
  if (participants.length === 0) return false;
  return participants.every(p => p.played === true);
}

export function shouldDeploy(m: GMMission, now: number): boolean {
  // The finale takes this ordinary path, and needs no branch of its own — which is
  // the point of closing the cap in `currentMaxSlots` rather than special-casing
  // the deploy. Before its deadline the cap is Infinity so this is false by
  // construction; after it, the two tests below read exactly the finale's rule:
  // entry has closed (`filled >= max`) AND every seat has locked in
  // (`allSeatsPlayed`). A seat that spun and never locked in therefore HOLDS THE
  // TABLE OPEN indefinitely — deliberately, so nobody loses a completed spin to a
  // timer. It is cleared by the player locking in or by the host ⊘ voiding the
  // seat, and `adminForceDeploy` is the override.
  if (m.state !== 'forming') return false;
  if (filledCount(m) === 0) return false;
  if (filledCount(m) < currentMaxSlots(m, now)) return false;
  if (m.type === 'casino' && !allSeatsPlayed(m)) return false;
  return true;
}

/**
 * Has the finale's entry window closed?
 *
 * This is NOT a deploy trigger — that was its first shape and the name said so,
 * which was wrong. Closing entry and deploying are two different moments with the
 * table's whole closing phase in between: entry shuts, the seats already spun
 * finish choosing their row and submitting their configs, and only when the last
 * of them has locked in does `shouldDeploy` fire. Deploying AT the deadline would
 * strand every player still mid-manifest, because `lockFinaleResult` requires a
 * `forming` table.
 *
 * Read by `currentMaxSlots` (where it closes the cap) and by the admin panel's
 * wording. It deliberately does NOT test `state`, so it answers the question it
 * is named for at any point in the table's life; callers that care add their own
 * state test, as `shouldDeploy` already does.
 *
 * A finale with no `finaleClosesAt` never closes, rather than closing at once — a
 * half-written mission should stall visibly instead of shutting its own doors.
 */
export function finaleEntryClosed(m: GMMission, now: number): boolean {
  return isFinale(m) && m.finaleClosesAt != null && now >= m.finaleClosesAt;
}

// ── Admin triage: what is this mission WAITING ON the host for? ───────────────
//
// The admin board is a work queue, not a catalogue. A cohort is either running
// itself — filling up, or being played — or it has stopped and is waiting on the
// host to do one specific thing. Everything below answers only that second
// question, so the board can float the stalled cohorts to the top.
//
// Deliberately NOT flagged: a forming cohort still taking seats, and a live one
// whose players are simply mid-playthrough. Both are healthy; surfacing them
// would bury the handful that actually need a person.

export type MissionPendingCode =
  | 'configs'    // forming, full, but one or more seats have no usable YAML
  | 'deploy'     // forming, full, everything in hand — deploy it (the tick will too)
  | 'generate'   // in progress with no room link — the AP room still has to be made
  | 'denied'     // live, and a seat is sitting on a denied config awaiting resubmit
  | 'complete';  // in progress, every slot terminal — settle it

export interface MissionPendingAction {
  code:  MissionPendingCode;
  icon:  string;
  /** Short pill text, e.g. "2 configs". */
  label: string;
  /** Tooltip: what the host actually has to do. */
  title: string;
}

/** Why a seat has no usable config behind it. */
export type MissingConfigReason =
  | 'denied'       // uploaded, then the host denied it — the file is gone
  | 'unsubmitted'; // never locked in, so nothing was ever uploaded

export interface SeatMissingConfig {
  playerId:    string;
  participant: GMParticipant;
  reason:      MissingConfigReason;
}

/**
 * The fields `seatOwesConfig` reads. A mission participant and a tile adventurer
 * both carry them, which is what lets the one predicate judge both — missions and
 * challenges answer "does this seat owe the host a config?" identically. (A tile
 * adventurer never sets `played`, which is casino-only; it reaches the answer
 * through `yamlAt`, like every non-casino seat.)
 */
export type ConfigSeat = Pick<GMParticipant, 'yamlDenied' | 'yamlAt' | 'played' | 'slots'>;

/**
 * Does this seat still owe the host a config?
 *
 * Two different holes count as the same one: a seat that has never locked in
 * (`played` is unset, so no YAML was ever uploaded) and a seat whose upload the
 * host DENIED — deny deletes the stored file but leaves `played` true, so a
 * denied seat looks locked-in and is exactly as unusable.
 *
 * The exception is a PURE CLAIMANT. Claiming adopts a live slot off a vacated
 * seat: no ante, no deal, no config — `claimMissionSlot` creates the participant
 * record with `played` left unset, and it stays unset forever. Testing `played`
 * alone would therefore accuse every claimant of never submitting. They are told
 * apart by their slots, which are all flagged `claimed`; a seat that both played
 * and claimed has its own un-claimed slots and is caught by `played` first.
 */
export function seatOwesConfig(p: ConfigSeat): boolean {
  if (p.yamlDenied === true) return true;
  // `yamlAt` is the TYPE-AGNOSTIC submitted-marker, stamped by the join path in
  // the same write as the join (map plan §0.5.9). It has to exist because the
  // host board renders from mission state alone — hitting Storage once per seat
  // to ask "did they attach one?" is not an option — and because `played` below
  // is casino-only: a Patrol or Into the Wilds seat never sets it, so testing
  // `played` alone would accuse every non-casino participant forever.
  if (p.yamlAt != null) return false;
  if (p.played === true) return false;
  const slots = p.slots ?? [];
  return !(slots.length > 0 && slots.every(s => s.claimed === true));
}

/**
 * Every seat the host is still waiting on, denials first — those are the ones a
 * player has to act on, and the host has already looked at them once.
 */
export function seatsAwaitingConfig(m: GMMission): SeatMissingConfig[] {
  // Every mission type collects a config from S2 on (map plan §0.5), so this is
  // no longer casino-only. A casino table still reaches it through `played`;
  // everything else through `yamlAt`.
  if (m.type === 'casino' && !Object.values(m.participants ?? {}).length) return [];
  return Object.entries(m.participants ?? {})
    .filter(([, p]) => seatOwesConfig(p))
    .map(([playerId, p]) => ({
      playerId, participant: p,
      reason: (p.yamlDenied === true ? 'denied' : 'unsubmitted') as MissingConfigReason,
    }))
    .sort((a, b) => (a.reason === b.reason ? 0 : a.reason === 'denied' ? -1 : 1));
}

export function seatsMissingConfig(m: GMMission): number {
  return seatsAwaitingConfig(m).length;
}

/** A challenge's `SeatMissingConfig` — the seat is an adventurer, keyed by its owner. */
export interface TileSeatMissingConfig {
  playerId:   string;
  adventurer: TileAdventurer;
  reason:     MissingConfigReason;
}

/**
 * `seatsAwaitingConfig` for a challenge: every adventurer whose owner still owes
 * the host a config, denials first. The same predicate, the same order.
 */
export function tileSeatsAwaitingConfig(tile: Tile): TileSeatMissingConfig[] {
  return Object.values(tile.adventurers ?? {})
    .filter(a => !!a && seatOwesConfig(a))
    .map(a => ({
      playerId: a.owner, adventurer: a,
      reason: (a.yamlDenied === true ? 'denied' : 'unsubmitted') as MissingConfigReason,
    }))
    .sort((a, b) => (a.reason === b.reason ? 0 : a.reason === 'denied' ? -1 : 1));
}

/**
 * `outstandingConfigsBlockRoom` for a challenge, with the same two arms. A
 * challenge FILLS rather than decaying, so "full" is every adventurer place taken
 * (`required`); and an in-progress challenge counts as blocked whatever else is
 * true, exactly as a live table does.
 */
export function tileConfigsBlockRoom(tile: Tile): boolean {
  if (tileSeatsAwaitingConfig(tile).length === 0) return false;
  if (tile.state === 'inprogress') return true;
  if (tile.state !== 'available') return false;
  const filled = Object.keys(tile.adventurers ?? {}).length;
  return tile.required > 0 && filled >= tile.required;
}

/**
 * Are the outstanding configs actually HOLDING UP the room, or just not in yet?
 *
 * The distinction is the host's, not the players'. On a table still taking seats
 * an unsubmitted config costs nothing — the room could not be generated today
 * regardless — so the list of who hasn't submitted is a heads-up, not a fault.
 * Once the table is full it inverts: those configs are the only thing left, and
 * every hour they are missing is an hour the room is late.
 *
 * A live table counts as blocked whatever its fill: the room is already out, so
 * a seat sitting on a denied config is worse than a late one, not better.
 */
export function outstandingConfigsBlockRoom(m: GMMission, now: number): boolean {
  if (seatsMissingConfig(m) === 0) return false;
  if (m.state === 'inprogress') return true;
  if (m.state !== 'forming') return false;
  const filled = filledCount(m);
  return filled > 0 && filled >= currentMaxSlots(m, now);
}

/**
 * Since when have the outstanding configs been holding the room up? — the epoch ms
 * the table became FULL, or null when `outstandingConfigsBlockRoom` is false.
 *
 * This is the clock the host chases on. Nothing is late while seats are open, so
 * how long a player has sat on an unsubmitted config says nothing; how long the
 * table has stood full waiting on them does. No fill moment is stored, so it is
 * derived: a table goes full when the last seat is taken OR when the cap comes down
 * to meet the seats already taken, whichever is LATER —
 *
 *   · the newest `joinedAt` on the roster (filled by a join; also correct after a
 *     stand-down and re-fill, since only the current roster counts);
 *   · the decay step at which the cap reached the seated count (filled by decay),
 *     or `finaleClosesAt` for the finale, whose cap closes at the deadline instead.
 *
 * On a live table it is additionally capped at `deployedAt`: a force-deployed
 * table was "full" from the moment it went live, and a claimant who joins later
 * (who never owes a config) must not push the clock forward.
 */
export function configsBlockedSince(m: GMMission, now: number): number | null {
  if (!outstandingConfigsBlockRoom(m, now)) return null;
  const parts = Object.values(m.participants ?? {});
  const filled = parts.length;
  const lastJoin = parts.reduce((t, p) => Math.max(t, p.joinedAt ?? 0), 0);
  let capMet = 0;
  if (isFinale(m)) {
    capMet = m.finaleClosesAt ?? 0;
  } else if (m.firstJoinAt != null && filled < m.baseMax) {
    capMet = m.firstJoinAt + (m.baseMax - filled) * decayWindowMs(m);
  }
  let since = Math.max(lastJoin, capMet);
  if (m.state === 'inprogress' && m.deployedAt != null) since = Math.min(since, m.deployedAt);
  return since > 0 ? Math.min(since, now) : null;
}

/**
 * Every seat has slots and all of them are terminal — the cohort is finished and
 * only the host's Complete press is left.
 *
 * Terminal here is Goaled/Done only, NOT the wider FREE_COMPLETED_STATUSES: a
 * slot at 100% has found everything of its own but may still owe items to other
 * players' worlds, so the room isn't done with it.
 */
// Goaled/Done ONLY — deliberately not FREE_COMPLETED_STATUSES / `slotsAllFree`,
// which count `100%`. A slot with every check but no goal still holds the world
// open; it frees its holder's CLAIM, which is a different question from whether
// the world can settle. Shared by both readiness checks so they cannot drift.
const goaled = (s: { status?: string }) => s.status === 'Done' || s.status === 'Goaled';

export function missionReadyToComplete(m: GMMission): boolean {
  const participants = Object.values(m.participants ?? {});
  if (participants.length === 0) return false;
  const seatsDone = participants.every(p => {
    const slots = p.slots ?? [];
    return slots.length > 0 && slots.every(goaled);
  });
  if (!seatsDone) return false;

  // An unanswered kick leaves a LIVE Archipelago slot that nobody is playing, so
  // the room is not finished even though every seated player is. Suggesting
  // settle here would quietly write off the slot (its reserved pot share is never
  // paid) on a table that might still be waiting for a claimant. The host can
  // still settle — this only withdraws the hint — and the card's OPEN SLOTS panel
  // is where they either wait for a claim or ⊘ release it into a void.
  // An already-goaled entry does not block: that Archipelago slot IS finished,
  // whatever became of the player who was kicked off it.
  return claimEntries(m).every(([, e]) => e.slots.length > 0 && e.slots.every(goaled));
}

/**
 * Slots goaled over every slot in the ROOM — the "X / Y goaled" meter on the
 * casino landing (Board view, the table peek, the live-table cards).
 *
 * The room is the seats AND the open (claimable) slots: a kicked player's slot is
 * still a live Archipelago slot that has to goal before the world can close, which
 * is exactly why missionReadyToComplete counts it. Leaving it out made a table read
 * "7 / 7" while it was still waiting on an unclaimed slot. Uses the same `goaled`
 * predicate as the ready-to-settle ✓, so the meter and the ✓ agree.
 */
export function roomGoalProgress(m: GMMission): { goaled: number; total: number } {
  let goaled_ = 0, total = 0;
  const count = (slots: readonly (AdvSlot | null | undefined)[]) => {
    for (const s of slots) {
      if (!s) continue;
      total++;
      if (goaled(s)) goaled_++;
    }
  };
  for (const p of Object.values(m.participants ?? {})) count(p.slots ?? []);
  for (const [, e] of claimEntries(m)) count(e.slots);
  return { goaled: goaled_, total };
}

/** What is still standing between a mission and settlement, itemised. */
export interface SettleBlockers {
  seats: number;   // participants whose slots are not all Goaled/Done
  open:  number;   // unclaimed claimable entries that are not all Goaled/Done
  total: number;
}

/**
 * The count behind the Complete confirmation dialog — the same rule as
 * `missionReadyToComplete`, itemised so the dialog can say WHAT is unfinished.
 *
 * It deliberately does NOT reuse `hasUnfinishedSlots`, which counts a `100%` seat
 * as finished because it reads `FREE_COMPLETED_STATUSES` — the set that releases a
 * player's CLAIM. That is the right question for claim capacity and the wrong one
 * here: a 100% seat has found everything of its own and may still owe items to
 * other worlds, so the room is not done with it. The two must stay separate.
 *
 * One divergence from `missionReadyToComplete`: an EMPTY cohort is "not ready"
 * (there is nothing to settle) but has no blockers, so completing it warns about
 * nothing — which is the long-standing behaviour and the sensible one.
 */
export function missionSettleBlockers(m: GMMission): SettleBlockers {
  const seats = Object.values(m.participants ?? {}).filter(p => {
    const slots = p.slots ?? [];
    return slots.length === 0 || !slots.every(goaled);
  }).length;

  const open = claimEntries(m)
    .filter(([, e]) => e.slots.length === 0 || !e.slots.every(goaled))
    .length;

  return { seats, open, total: seats + open };
}

/**
 * The tile twin of `missionReadyToComplete`, and the source of the ✓ badge on the
 * admin Challenges card.
 *
 * A tile has two slot kinds a mission does not, and BOTH were missing from the
 * inline predicate this replaced:
 *
 *  - `publicSlots` — open to anyone, never consumed, and just as much a part of
 *    the Archipelago room as an adventurer's. An ungoaled one means the room is
 *    not finished, whoever was or wasn't playing it.
 *  - `claimableSlots` — a vacated slot nobody took over. Same reasoning as the
 *    mission side: a live slot with no player, which settling would write off.
 *    (Tiles store these as bare `AdvSlot[]`, not the casino `ClaimableEntry`.)
 *
 * Advisory only, like the mission badge: the host can always press Complete.
 */
export function tileReadyToComplete(t: Tile): boolean {
  const advs = Object.values(t.adventurers ?? {});
  if (advs.length === 0) return false;

  const advsDone = advs.every(a => {
    const slots = normalizeSlots(a.slots as AdvSlot[] | undefined);
    return slots.length > 0 && slots.every(goaled);
  });
  if (!advsDone) return false;

  if (!normalizeSlots(t.publicSlots).every(goaled)) return false;

  return Object.values(t.claimableSlots ?? {})
    .every(raw => {
      const slots = normalizeSlots(raw);
      return slots.length > 0 && slots.every(goaled);
    });
}

/**
 * The one thing this mission needs from the host, or null when it needs nothing.
 *
 * At most one is reported, most-blocking first: a table with no room AND a denied
 * config needs the config before the room can be generated at all, so there is
 * only ever one next move to show.
 */
export function missionPendingAction(m: GMMission, now: number): MissionPendingAction | null {
  if (m.state === 'inprogress') {
    const denied = m.type === 'casino'
      ? Object.values(m.participants ?? {}).filter(p => p.yamlDenied === true).length
      : 0;
    // A denial outranks the missing room: regenerating without the resubmitted
    // config would just have to be done again.
    if (denied > 0) return {
      code: 'denied', icon: '⛔',
      label: `${denied} resubmit${denied === 1 ? '' : 's'}`,
      title: `${denied} seat${denied === 1 ? ' is' : 's are'} waiting to resubmit a denied config.`,
    };
    // Outstanding configs also outrank the missing room, and for the same reason:
    // a seat with no config cannot be in the room, so generating now would just
    // have to be done again. Casino-only, mirroring the `denied` arm above — a
    // non-casino seat is judged on `yamlAt`, which participants predating that
    // marker simply do not carry.
    //
    // ⚠️ This arm exists FOR THE FINALE, which is the first table that can reach
    // `inprogress` with a seat that never locked in: gmShouldDeploy demands
    // allSeatsPlayed, so an ordinary table cannot (only a force-deploy can). The
    // host's move is to chase the straggler or ⊘ void the seat — not to generate.
    const owed = m.type === 'casino' ? seatsMissingConfig(m) : 0;
    if (owed > 0) return {
      code: 'configs', icon: '⛔',
      label: `${owed} config${owed === 1 ? '' : 's'}`,
      title: `${owed} seat${owed === 1 ? ' is' : 's are'} live with no usable config — chase ${owed === 1 ? 'the player' : 'those players'} or void the seat${owed === 1 ? '' : 's'} before generating the room.`,
    };
    if (awaitingRoom(m)) return {
      code: 'generate', icon: '⚠',
      label: 'needs room',
      title: 'Deployed with no room URL — generate the Archipelago room and paste the link.',
    };
    if (missionReadyToComplete(m)) return {
      code: 'complete', icon: '✓',
      label: 'ready to settle',
      title: 'Every slot is Goaled/Done — ready to mark Complete.',
    };
    return null;
  }

  if (m.state !== 'forming') return null;
  const filled = filledCount(m);
  // Still taking seats: the cohort is doing its job and there is nothing to do.
  if (filled === 0 || filled < currentMaxSlots(m, now)) return null;

  // Casino-only, like both in-progress arms above. A non-casino seat is judged on
  // `yamlAt`, and nothing stamps it yet: non-casino configs still travel by Discord
  // until `enlistInMission` collects them (map plan §0.5.10). Unscoped, every full
  // Patrol would read "⛔ N configs" instead of "ready to deploy". Lift this scope,
  // and the two above, in the same change that makes enlist stamp `yamlAt`.
  const missing = m.type === 'casino' ? seatsMissingConfig(m) : 0;
  if (missing > 0) return {
    code: 'configs', icon: '⛔',
    label: `${missing} config${missing === 1 ? '' : 's'}`,
    title: `Table is full but ${missing} seat${missing === 1 ? ' has' : 's have'} no usable config — chase the player${missing === 1 ? '' : 's'} before it can deploy.`,
  };
  return {
    code: 'deploy', icon: '⚠',
    label: 'ready to deploy',
    title: 'Full and every config is in — it will auto-deploy shortly, so prepare a room.',
  };
}

/**
 * The instant the card's Elapsed clock counts from.
 *
 * The room link going up is when play can actually start, so it wins; before
 * that, fall back through deploy → first join → creation so a card at any state
 * always shows something. Shared with the admin sort so the order on screen is
 * the column the host is reading.
 */
export function missionClockOrigin(m: GMMission): number | null {
  return m.linkedAt ?? m.deployedAt ?? m.firstJoinAt ?? m.createdAt ?? null;
}

/**
 * Board order: anything waiting on the host first, then longest-waiting first.
 *
 * The secondary key is the card's own Elapsed clock rather than createdAt or
 * deployedAt, so the list reads top-to-bottom in the same order as the number
 * printed on each card — a cohort that sat deployed for a day before its room
 * went up is as fresh as its room, which is what the host is triaging on.
 */
export function compareMissionsForAdmin(a: GMMission, b: GMMission, now: number): number {
  const pa = missionPendingAction(a, now) ? 0 : 1;
  const pb = missionPendingAction(b, now) ? 0 : 1;
  if (pa !== pb) return pa - pb;
  return (missionClockOrigin(a) ?? 0) - (missionClockOrigin(b) ?? 0);
}

/**
 * Hold one card at a fixed position in an otherwise live-sorted list.
 *
 * The board sorts on data the host is in the middle of changing, and the worst
 * offender is the room link: pasting it clears the `generate` flag AND resets the
 * Elapsed clock to zero, so the card the host is working on drops from the top of
 * the column to the bottom in one frame — while they still have the tracker id,
 * the Cheese id and Sync to do on it. Freezing the sort wholesale would defeat the
 * triage order, so instead exactly one card is held where it already was and
 * everything else keeps sorting around it.
 *
 * `index` is the position the card occupied when it was pinned, i.e. where the
 * host last SAW it — deliberately not a re-derived key, because the whole point is
 * that its real key just moved. Clamped, so a shrinking list can't strand it, and
 * ignored entirely once the card is no longer in this list (settled, or deployed
 * into the other column) — a pin holds a position, it never resurrects a row.
 */
export function holdPinned<T extends { id: string }>(
  sorted: T[],
  pin: { id: string; index: number } | null,
): T[] {
  if (!pin || sorted.length === 0) return sorted;
  const from = sorted.findIndex(m => m.id === pin.id);
  if (from < 0) return sorted;
  const to = Math.min(Math.max(pin.index, 0), sorted.length - 1);
  if (from === to) return sorted;
  const next = sorted.slice();
  const [held] = next.splice(from, 1);
  next.splice(to, 0, held);
  return next;
}

// When an archived mission settled. `completedAt` is stamped by `archivedMission`
// at settle; rows archived before that field existed fall back to the deploy (then
// creation) clock, which is the closest thing they carry. Never returns 0, so a
// caller can sort on it without a null branch.
export function missionSettledAt(m: GMMission): number {
  return m.completedAt ?? m.deployedAt ?? m.createdAt;
}

export function missionDisplayLabel(m: GMMission): string {
  // The finale runs ONCE, so it has no cohort to number — "The Finale · Cohort I"
  // reads as a promise of a second one.
  if (isFinale(m)) return m.label;
  const roman = toRoman(m.series);
  return `${m.label} · Cohort ${roman}`;
}

export function computeMissionCard(
  m: GMMission,
  uid: string | null,
  // Pooled claims: how many un-finished mission claims the player currently holds,
  // and their capacity (missionClaimCapacity). A new mission is takeable only when
  // the player is already in it OR has a free claim. Replaces the old single
  // activeMissionId identity check.
  heldClaimCount: number,
  claimCapacity: number,
  basicTrainingDone: boolean,
  now: number,
  playerGold?: number,
  // A RESTRICTED player's claim is not released when their own slots finish — it
  // is held until the world resolves. Only the wording of the no-free-claim
  // reason changes; the gate itself is the same held-count check, since a
  // restricted player simply keeps holding.
  restricted = false,
): GMMissionCard {
  const def = MISSION_DEFS[m.type];
  const maxSlots = currentMaxSlots(m, now);
  const filled = filledCount(m);
  const youIn = uid != null && m.participants != null && uid in m.participants;

  let status: GMMissionStatus;
  if (m.state === 'inprogress') {
    status = 'inprogress';
  } else if (filled === 0 || m.firstJoinAt == null) {
    status = 'open';
  } else if (filled >= maxSlots) {
    // Casino missions require all seats to have played before deploying.
    // A full but not-yet-deployed casino cohort is still 'filling'.
    status = (m.type === 'casino' && !allSeatsPlayed(m)) ? 'filling' : 'inprogress';
  } else {
    status = 'filling';
  }

  const windowMs = decayWindowMs(m);
  const windowHours = windowMs / 3600_000;

  // The finale does not decay, so every decay-derived display value would be
  // nonsense. The card's countdown is reused for the one clock it DOES have —
  // entry closing — which is why `countdownLabel` exists: a chip reading
  // "SLOT DECAYS IN" over an entry deadline would be worse than no chip at all.
  const isFin = isFinale(m);
  const msToClose = isFin && m.finaleClosesAt != null
    ? Math.max(0, m.finaleClosesAt - now)
    : 0;

  const decaySteps = !isFin && m.state === 'forming' && m.firstJoinAt != null
    ? Math.floor(Math.max(0, now - m.firstJoinAt) / windowMs)
    : 0;

  const elapsedMs = m.firstJoinAt != null ? Math.max(0, now - m.firstJoinAt) : 0;
  const hoursIntoWindow = (elapsedMs % windowMs) / 3600_000;

  const decayPct = isFin
    // How far through the entry window we are needs the window's LENGTH, which is
    // only knowable from when the table was created — there is no fixed window.
    ? (m.finaleClosesAt != null && m.finaleClosesAt > m.createdAt
        ? Math.min(1, Math.max(0, (now - m.createdAt) / (m.finaleClosesAt - m.createdAt)))
        : 0)
    : status === 'filling' ? hoursIntoWindow / windowHours : (status === 'open' ? 0 : 1);
  const liveSec = isFin ? msToClose / 1000 : (windowHours - hoursIntoWindow) * 3600;
  const countdownLabel = isFin ? 'ENTRY CLOSES IN' : 'SLOT DECAYS IN';

  const roman = toRoman(m.series);
  const seriesLabel = `COHORT ${roman}`;

  let takeable = false;
  let disabledReason: string | null = null;
  let doneLabel: string | null = null;
  let insufficientGold = false;

  if (m.state === 'inprogress') {
    disabledReason = isFin
      ? 'Entry has closed and the finale room is being built.'
      : 'This cohort has already deployed. A fresh cohort is forming below.';
  } else if (isFin) {
    // ⚠️ HOISTED ABOVE THE CLAIM GATE, and that is the whole point of this branch.
    // The gate below would tell a player who already holds a table that they
    // cannot enter — which is precisely the restriction the finale exists without.
    // It costs no claim, has no seat cap and no entry fee, so none of the gates
    // after this one apply and the only thing that can bar a player is having
    // already played it.
    //
    // A RESTRICTED player reaches `takeable` here, deliberately: their claim is
    // held to world completion so they are usually at capacity, and the finale is
    // the celebration nobody is excluded from.
    if (youIn) {
      doneLabel = 'YOU ARE IN';
    } else if (uid != null && m.finalePlays?.[uid]?.played) {
      doneLabel = 'ALREADY PLAYED';
      disabledReason = 'You have already played the finale — it runs once, and once each.';
    } else if (finaleEntryClosed(m, now)) {
      // The table is still `forming` at this point and will be until its last
      // seat locks in — but it is closed to NEW players, so this is the one gate
      // that survives the hoist above. The server agrees without a guard of its
      // own: `currentMaxSlots` is now the seated count, so enlist's `filled >=
      // max` check refuses them too.
      disabledReason = 'Entry to the finale has closed.';
    } else {
      takeable = true;
    }
  } else if (def.special && basicTrainingDone && !youIn) {
    doneLabel = 'ALREADY COMPLETED';
    disabledReason = 'You have already completed Basic Training — it can be undertaken only once per guildmaster.';
  } else if (!youIn && heldClaimCount >= claimCapacity) {
    // Telling a restricted player to "finish your part" would be a lie — finishing
    // their own slots is exactly what no longer frees their claim.
    disabledReason = restricted
      ? (claimCapacity <= 1
          ? `You are already undertaking a mission. Your account is restricted, so that claim is held until the whole mission finishes — not just your part of it.`
          : `All your mission claims are in use. Your account is restricted, so a claim is only freed when its whole mission finishes — not just your part of it.`)
      : claimCapacity <= 1
        ? `You are already undertaking a mission. Finish your part of it to free your claim.`
        : `All your mission claims are in use — finish your part of a table to free one.`;
  } else if (m.type === 'casino' && filled >= maxSlots && !youIn) {
    disabledReason = 'All seats are taken — waiting for players to lock in at the card table.';
  } else if (m.type === 'casino' && m.casinoGame && playerGold != null && !youIn
             && playerGold < seatSpend(m.casinoGame, { playedOn: true })) {
    // The FULL cost to finish this table (Hold 'Em counts its play-on), so a seat is
    // never taken that can't be completed.
    disabledReason = `You need ${seatSpend(m.casinoGame, { playedOn: true })}g to see this table through.`;
    insufficientGold = true;
  } else if (youIn) {
    doneLabel = 'YOU ARE ENLISTED';
  } else {
    takeable = true;
  }

  return {
    key:           m.id,
    mission:       m,
    def,
    status,
    maxSlots,
    filled,
    seats:         seatTally(m, now),
    decaySteps,
    decayPct,
    liveSec,
    countdownLabel,
    youIn,
    seriesLabel,
    takeable,
    disabledReason,
    doneLabel,
    ...(insufficientGold ? { insufficientGold: true } : {}),
  };
}

export function freshMission(
  type: GMMissionType,
  series: number,
  now: number,
): Omit<GMMission, 'id'> {
  const def = MISSION_DEFS[type];
  return {
    type,
    series,
    label:        def.label,
    state:        'forming',
    baseMax:      def.baseMax,
    xp:           def.xp,
    gp:           def.gp,
    ...(def.traits        ? { traits:          { ...def.traits }      } : {}),
    release:      def.release as TriState,
    collect:      def.collect as TriState,
    hint:         def.hint,
    firstJoinAt:  null,
    createdAt:    now,
    participants: {},
    // casino-only optional fields
    ...(def.variableReward ? { variableReward: true                   } : {}),
    ...(def.tableUrl       ? { tableUrl:       def.tableUrl           } : {}),
    ...(def.entryCosts     ? { entryCosts:     [...def.entryCosts]    } : {}),
    ...(def.potSeed != null ? { pot:           def.potSeed            } : {}),
    ...(type === 'casino'  ? { casinoStats:    { ...CASINO_START_STATS } } : {}),
  };
}

// ── Casino multi-table model (canonical) ─────────────────────────────────────
// A casino season runs several single-game tables at once (see CASINO_OPEN_TABLES).
// Each table is a mission of type 'casino' pinned to one `casinoGame`. Mirror any
// change in functions/src/index.ts (gm* variants).

// The house-cut note shown on a table card, derived from the game's cost model.
export function casinoEntryCosts(game: CasinoGame): { label: string; gold: number }[] {
  // The finale's costs do not fit the ante/reroll/play-on shape: all three are 0,
  // and its only charge is a re-entry after folding. Listing "Ante 0g · Reroll 0g"
  // would be technically true and completely useless.
  if (game === FINALE_GAME) {
    return [
      { label: 'Entry',            gold: 0 },
      { label: 'Rebuy after fold', gold: FINALE_REBUY_GOLD },
    ];
  }
  const g = CASINO_GAMES[game];
  const costs: { label: string; gold: number }[] = [{ label: 'Ante', gold: g.ante }];
  if (g.reroll) costs.push({ label: 'Reroll',  gold: g.rerollCost });
  if (g.playOn) costs.push({ label: 'Play-on', gold: g.playOn });
  return costs;
}

// Pick the game type for the next table to open: at random among the type(s)
// with the FEWEST currently-forming tables. A type that hits zero is the sole
// minimum and is guaranteed next, so no game can be starved (which would make
// the all-four-games Coat unearnable). Only `forming` tables count.
export function pickNextCasinoGame(
  missions: Record<string, GMMission> | undefined,
  rng: () => number = Math.random,
): CasinoGame {
  // Keyed off the ROTATION, not off `CasinoGame`, so a game that is not in the
  // rotation — the finale — can neither be counted here nor be returned as the
  // next table to open. Built from CASINO_GAME_ORDER so the two can never drift.
  const counts = new Map<CasinoGame, number>(CASINO_GAME_ORDER.map(g => [g, 0]));
  for (const m of Object.values(missions ?? {})) {
    if (m.type !== 'casino' || m.state !== 'forming' || !m.casinoGame) continue;
    const seen = counts.get(m.casinoGame);
    if (seen !== undefined) counts.set(m.casinoGame, seen + 1);
  }
  const min = Math.min(...CASINO_GAME_ORDER.map(g => counts.get(g) ?? 0));
  const candidates = CASINO_GAME_ORDER.filter(g => (counts.get(g) ?? 0) === min);
  return candidates[Math.min(candidates.length - 1, Math.floor(rng() * candidates.length))];
}

// Build a fresh casino table pinned to one game, with seats / odds / pot rolled
// at creation (rollTableSetup). Release/Collect are 'special' — rolled against
// the odds table at deploy. `series` is the per-game cohort number.
export function freshCasinoTable(
  game: CasinoGame,
  series: number,
  now: number,
  rng: () => number = Math.random,
): Omit<GMMission, 'id'> {
  const setup = rollTableSetup(rng);
  return {
    type:           'casino',
    casinoGame:     game,
    series,
    label:          CASINO_GAMES[game].label,
    state:          'forming',
    baseMax:        setup.seats,
    xp:             setup.stats.xp,
    gp:             0,
    release:        'special',
    collect:        'special',
    hint:           setup.stats.hint,
    firstJoinAt:    null,
    createdAt:      now,
    participants:   {},
    variableReward: true,
    tableUrl:       '/casino/table',
    entryCosts:     casinoEntryCosts(game),
    pot:            setup.pot,
    casinoStats:    setup.stats,
    // Frozen copies of the same roll: gambits mutate casinoStats and antes grow the
    // pot, so the opening odds AND opening pot are banked or they're unrecoverable
    // (the drift display and the pot audit both diff against these).
    casinoOpenStats: { ...setup.stats },
    casinoOpenPot:   setup.pot,
  };
}

// ── The finale's table ────────────────────────────────────────────────────────

/**
 * `baseMax` for a finale. The field is required on `GMMission` and is never read
 * through `currentMaxSlots` (which returns Infinity), but several seat-pip loops
 * read `m.baseMax` DIRECTLY — `SeatPips`, the map card's `Pips`, and the table's
 * empty-seat filler.
 *
 * ⚠️ Zero rather than a large number, and that is the whole point: `for (i = 0;
 * i < baseMax; i++)` then draws nothing and every one of those loops degenerates
 * to "show exactly the seats that exist", which IS the finale's display rule. A
 * big sentinel would have each of them render a wall of fake empty seats. The two
 * "N decayed" readouts are guarded by `> 0`, so they stay hidden too.
 */
export const FINALE_BASE_MAX = 0;

/**
 * The mission corpus the season's CARD STATISTICS are measured over — committed
 * cards from tables that have actually run.
 *
 * ⚠️ **Shared on purpose.** The admin Stats tab renders the card-popularity table
 * (and the finale's star column) from this set, and the Finale panel freezes its
 * star snapshot from the same call. If the two derived their corpus separately,
 * the host could review one table and open the finale on another — so the
 * guarantee that *what you read is what gets frozen* is structural, not a
 * coincidence of two matching expressions.
 *
 * Forming tables are excluded even when their seats have locked cards: a table that
 * has not run is still hypothetical, and a card committed at one may yet be
 * re-picked (`resubmitCasinoYaml`). Complete missions are deduped across
 * `missionsHistory` and any live node an admin parked at `complete`.
 */
export function cardStatsCorpus(
  missions:  Record<string, GMMission> | undefined,
  history:   Record<string, GMMission> | undefined,
): GMMission[] {
  const live = Object.values(missions ?? {});
  const done = new Map<string, GMMission>();
  for (const m of Object.values(history ?? {})) done.set(m.id, m);
  for (const m of live) if (m.state === 'complete') done.set(m.id, m);
  return [...live.filter(m => m.state === 'inprogress'), ...done.values()];
}

/**
 * The season's finale, if the host has opened it. There is only ever one — it runs
 * once, as the closer — so this looks across live missions AND history: a settled
 * finale must still be found, or the host would be offered a second one.
 */
export function findFinale(
  ...sources: (Record<string, GMMission> | undefined)[]
): GMMission | null {
  for (const src of sources) {
    for (const m of Object.values(src ?? {})) if (isFinale(m)) return m;
  }
  return null;
}

/** The host's choices when opening the finale. */
export interface FinaleSetup {
  /** When entry closes and the table deploys (ms epoch). */
  closesAt: number;
  /** Hand-picked, not rolled — see D1. */
  release:  boolean;
  collect:  boolean;
  /** Hint cost, as a percentage. */
  hint:     number;
  /** The frozen star snapshot (`finaleStarTiers`), as reviewed on the Stats tab. */
  stars:    Record<string, FinaleStars>;
}

/**
 * The finale table itself. Unlike `freshCasinoTable` nothing here is rolled — the
 * host picks the odds, and the stars come from a snapshot they have already read.
 */
export function freshFinaleTable(setup: FinaleSetup, now: number): Omit<GMMission, 'id'> {
  // Release and Collect are stored as CHANCES in `casinoStats` and rolled to on/off
  // at deploy. The host has already decided, so the chances are pinned to 100/0,
  // which makes `rollCasinoOdds` deterministic — `Math.random() * 100 < 100` is
  // always true and `< 0` never is. So the host's pick survives even if that roll
  // runs, and the deploy-time skip is a tidiness measure rather than the guarantee.
  const stats = {
    release: setup.release ? 100 : 0,
    collect: setup.collect ? 100 : 0,
    hint:    setup.hint,
    xp:      CASINO_XP_FLOOR,
  };
  return {
    type:           'casino',
    casinoGame:     FINALE_GAME,
    series:         1,                       // it runs once; there is no cohort II
    label:          CASINO_GAMES[FINALE_GAME].label,
    state:          'forming',
    baseMax:        FINALE_BASE_MAX,
    xp:             stats.xp,
    gp:             0,
    // Final values, not 'special' — the player deciding whether to enter can see
    // exactly what the room will be, which is the point of letting the host choose.
    release:        setup.release ? 'on' : 'off',
    collect:        setup.collect ? 'on' : 'off',
    hint:           setup.hint,
    firstJoinAt:    null,
    createdAt:      now,
    participants:   {},
    variableReward: true,
    tableUrl:       '/casino/table',
    entryCosts:     casinoEntryCosts(FINALE_GAME),
    // ⚠️ NO POT, and it must never grow. A zero pot keeps the entire weighted-pot
    // pipeline dormant at settle (`casinoPotShares` returns 0 for everyone when
    // `pot <= 0`), which is what lets the finale reuse `completeMission` unforked.
    // Adding to it — by routing the rebuy through `potContribution`, say — switches
    // that machinery back on and it really would be split.
    pot:             0,
    casinoStats:     stats,
    casinoOpenStats: { ...stats },
    casinoOpenPot:   0,
    finaleStars:     setup.stars,
    finaleClosesAt:  setup.closesAt,
    finalePlays:     {},
  };
}

// ── Pot shares ────────────────────────────────────────────────────────────────
//
// A casino pot is measured in SEAT UNITS: one unit per seat that locked a hand at
// deploy (`casinoShareUnits`). A seat that keeps its whole hand is worth one unit;
// removing cards from a seat carves fractions off it, and where those fractions go
// is the entire difference between a void and a kick.
//
//   VOID  — the slot is killed outright. Its fraction is RELEASED: it rejoins the
//           split by shrinking the denominator, so every survivor's share grows.
//           Tracked cumulatively on the mission as `casinoVoidedShare`.
//   KICK  — the slot survives as a claimable slot. Its fraction is RESERVED: it
//           stays in the denominator, and is paid only to a player who claims it.
//           Unclaimed at settle, it is simply never paid — the pot underpays
//           rather than rewarding the seats that happened to stay.
//
// So: denominator D = casinoShareUnits − casinoVoidedShare, unit U = pot / D, and
// a recipient is paid `weight × U`. Total paid ≤ pot, with the shortfall being
// exactly the unclaimed kick reserve.

/** Pot weight a participant holds from slots they CLAIMED (each carries its own fraction). */
export function claimedWeight(p: GMParticipant): number {
  return (p.slots ?? [])
    .filter(s => s && s.claimed)
    .reduce((sum, s) => sum + (s.claimedFraction ?? 0), 0);
}

/** How much of one seat unit a participant is owed: their own surviving cards plus anything they claimed. */
export function seatPotWeight(p: GMParticipant): number {
  const slots  = (p.slots ?? []).filter(Boolean);
  const owned  = slots.filter(s => !s.claimed).length;
  // `lockedCount` is stamped at lock; pre-change tables fall back to their current
  // owned count, which reads as a full unit — the same share they'd have had before.
  const denom  = p.lockedCount && p.lockedCount > 0 ? p.lockedCount : owned;
  const ownW   = denom > 0 ? owned / denom : 0;
  return ownW + claimedWeight(p);
}

/** Seats that take a cut at settle: anyone who locked a hand, plus pure claimants. */
export function potRecipients(m: GMMission): GMParticipant[] {
  return Object.values(m.participants ?? {})
    .filter(p => p.played || claimedWeight(p) > 0);
}

/**
 * The denominator: seat units banked at deploy, less everything voids have
 * released. Falls back to the recipient count for tables that deployed before
 * `casinoShareUnits` existed, which reproduces the old even split exactly.
 */
export function casinoShareDenominator(m: GMMission): number {
  const banked = m.casinoShareUnits ?? potRecipients(m).filter(p => p.played).length;
  return Math.max(0, banked - (m.casinoVoidedShare ?? 0));
}

/**
 * Split a casino pot across weighted recipients. Each is floored, then the
 * rounding leftover goes to one recipient chosen at random so the paid portion
 * never leaks a gold — but the leftover is bounded by what the weights actually
 * earn, so an unclaimed kick reserve stays unpaid instead of being handed out.
 */
export function casinoPotShares(
  pot: number,
  weights: Map<string, number>,
  denominator: number,
  rng: () => number = Math.random,
): Map<string, number> {
  const shares = new Map<string, number>();
  const ids    = [...weights.keys()];
  if (pot <= 0 || denominator <= 0) {
    for (const id of ids) shares.set(id, 0);
    return shares;
  }

  // The whole pot is only on the table when the weights account for every unit;
  // any reserved-but-unclaimed weight simply never becomes gold.
  const paidWeight = ids.reduce((sum, id) => sum + Math.max(0, weights.get(id) ?? 0), 0);
  // Guard against minting. Weights should never outrun the denominator, but a
  // legacy table or a data repair can leave them inconsistent — and dividing by
  // the smaller number would pay out more gold than the pot holds. Falling back to
  // the weight total distributes the pot proportionally instead, which is wrong by
  // at most a rounding step and can never create gold.
  const divisor = Math.max(denominator, paidWeight);
  const payable = Math.min(pot, Math.round((pot * paidWeight) / divisor));

  let handed = 0;
  for (const id of ids) {
    const w = Math.max(0, weights.get(id) ?? 0);
    const g = Math.floor((pot * w) / divisor);
    shares.set(id, g);
    handed += g;
  }

  const leftover = payable - handed;
  if (leftover > 0 && ids.length > 0) {
    const idx = Math.min(ids.length - 1, Math.floor(rng() * ids.length));
    shares.set(ids[idx], (shares.get(ids[idx]) ?? 0) + leftover);
  }
  return shares;
}

// Merc weights ride in the same split under their own keys, so a merc who ALSO
// holds a seat at the table gets two separately-floored shares and the ledger can
// tell them apart. A NUL-delimited prefix can never collide with a playerId.
const MERC_KEY = ' merc ';

/**
 * The weights → shares pipeline for a whole table, as settlement uses it, split
 * into what each SEAT takes and what each MERC takes.
 *
 * A merced slot moves the merc's share (60%) of its pot weight from its owner
 * to the merc (see casinoMercCuts). Weight is only moved, never created, so the denominator is
 * untouched and the pot can't overpay.
 */
export function casinoTableSettlement(
  m: GMMission,
  rng: () => number = Math.random,
): { seat: Map<string, number>; merc: Map<string, number> } {
  const weights = new Map<string, number>();
  for (const p of potRecipients(m)) {
    const cuts = casinoMercCuts(p, 0);
    weights.set(p.playerId, Math.max(0, seatPotWeight(p) - mercTotals(cuts).weight));
    for (const [mid, c] of cuts) {
      weights.set(MERC_KEY + mid, (weights.get(MERC_KEY + mid) ?? 0) + c.weight);
    }
  }
  const shares = casinoPotShares(m.pot ?? 0, weights, casinoShareDenominator(m), rng);
  const seat = new Map<string, number>();
  const merc = new Map<string, number>();
  for (const [key, g] of shares) {
    if (key.startsWith(MERC_KEY)) merc.set(key.slice(MERC_KEY.length), g);
    else seat.set(key, g);
  }
  return { seat, merc };
}

/** Pot gold per player for a whole table — seat share and merc share summed. */
export function casinoTableShares(m: GMMission, rng: () => number = Math.random): Map<string, number> {
  const { seat, merc } = casinoTableSettlement(m, rng);
  const total = new Map(seat);
  for (const [id, g] of merc) total.set(id, (total.get(id) ?? 0) + g);
  return total;
}

/**
 * The pre-settlement ESTIMATE of one seat's cut — a floor split of the current
 * pot across the seats expected to take a share. Display only: it assumes a
 * full one-unit seat (no voids, no claims) and the pot is still growing as
 * later seats ante in, so it is a floor, not a promise. `casinoTableShares` is
 * the real math. Shared so the pot chip and the play readout can't drift.
 */
export function estimatedSeatShare(pot: number, seats: number): number {
  return pot > 0 && seats > 0 ? Math.floor(pot / seats) : 0;
}

// What a seat actually paid at this table, read back off the audit log rather
// than re-derived from `seatSpend`: the log is the only record that captures the
// optional spends (reroll, Hold 'Em play-on) *and* gambit gold — including a
// penalty gambit's payout, which arrives as a negative `amount` and correctly
// reduces the total. Used for the settle ledger's Entries column.
export function casinoSeatPaid(m: GMMission, uid: string): number {
  let paid = 0;
  for (const e of Object.values(m.casinoLog ?? {})) {
    if (e.uid === uid) paid += e.amount ?? 0;
  }
  return paid;
}

export function fmtClock(totalSec: number): string {
  const s  = Math.max(0, Math.floor(totalSec));
  const h  = Math.floor(s / 3600);
  const m  = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(ss)}`;
}

// Day-aware duration for long-running clocks (elapsed / deployed-ago / since-
// report). Renders `d HH:mm` once past 24h (e.g. "2d 14:03") and drops the day
// segment below it, reading as plain "HH:mm". Seconds are omitted — these clocks
// span hours to days, unlike the short countdowns that stay on fmtClock.
export function fmtDayClock(totalSec: number): string {
  const s   = Math.max(0, Math.floor(totalSec));
  const d   = Math.floor(s / 86400);
  const h   = Math.floor((s % 86400) / 3600);
  const m   = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return d > 0 ? `${d}d ${pad(h)}:${pad(m)}` : `${pad(h)}:${pad(m)}`;
}

/**
 * Compact FORWARD duration — "1d 4h", "5h 20m", "40m" — for a countdown to
 * something that has not happened yet (the next decay step, the finale's entry
 * deadline). Distinct from `fmtDayClock`, which renders a clock that has been
 * RUNNING: this one rounds to the coarsest useful unit, because nobody reads
 * seconds off a deadline two days out.
 *
 * Lives here rather than in a shell so the casino landing and its phase panel can
 * both read one copy — the panel is imported BY the landing, so a helper exported
 * from the landing would be a cycle.
 */
export function fmtDur(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(total / 1440), h = Math.floor((total % 1440) / 60), min = total % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${min}m`;
  return `${min}m`;
}

// ── Game titles the host has already had to source ────────────────────────────
//
// The host installs an APworld for every game a config asks for, so when
// verifying a table's uploads the useful question is "have I had to source this
// one before?". A mission counts as having sourced its games once its room
// actually exists — an in-progress table WITH a link, or a finished one. A
// forming table contributes nothing: nothing has been generated, seats can still
// be voided, and its games are still hypothetical.
//
// Titles are folded exactly as StatsPage folds them — case- and whitespace-
// insensitive, and nothing fuzzier. On a casino seat `slot.game` is lifted
// verbatim from the config's `game:` field by parseApYaml, and AP itself demands
// an exact APworld-name match, so two titles differing by more than case or
// spacing are two different games.

export const foldGameTitle = (raw: string) => raw.trim().replace(/\s+/g, ' ');
export const gameTitleKey  = (raw: string) => foldGameTitle(raw).toLowerCase();

/** Has this mission reached the point where its games had to be downloaded? */
export function hasSourcedGames(m: GMMission): boolean {
  return m.state === 'complete' || (m.state === 'inprogress' && !awaitingRoom(m));
}

/**
 * When a mission's APworlds were downloaded. Generating the room IS the download,
 * so `linkedAt` is the true answer and the rest is fallback for records that
 * predate it. `firstJoinAt` is deliberately not in the chain — a player joining a
 * forming table downloads nothing — leaving `createdAt` as the floor.
 *
 * A null here resolves to the earliest list era, i.e. "assume old, re-check it".
 */
export function sourcedAt(m: GMMission): number | null {
  return m.linkedAt ?? m.deployedAt ?? m.createdAt ?? null;
}

/**
 * Every game a sourced mission other than `excludeId` has asked for, mapped to
 * the NEWEST list era it was downloaded under (an index into `AP_LISTS`). Pass the
 * union of `missions` and `missionsHistory`: `archivedMission` stamps
 * `state: 'complete'`, so both nodes filter identically.
 *
 * The era matters because Drago's list is republished — a game downloaded two
 * sheets ago may have been updated since, so "we have it" is not the same answer
 * as "we have the current build of it". Keeping the newest era per game means one
 * re-download under the current sheet clears the game for every later config.
 *
 * Claimable slots are counted alongside seated ones: a claimable slot was carved
 * off a live seat on a table that already has a room, so its game is downloaded
 * whether or not anybody has taken it over.
 */
export type SourcedGames = Map<string, number>;   // folded title → AP_LISTS index

export function sourcedGameLists(
  missions: Iterable<GMMission>,
  excludeId?: string,
  /**
   * The season's challenges, keyed by coord. A challenge room is a download like
   * any table's — and in S2 the commoner kind — so a game fetched for one must
   * not read NEW on the next, whichever of the two the next one is. `excludeId`
   * covers both: a coord can never collide with a mission push key.
   */
  tiles?: Record<string, Tile>,
): SourcedGames {
  const seen: SourcedGames = new Map();
  const add = (slots: AdvSlot[], era: number) => {
    for (const s of slots) {
      const key = gameTitleKey(s.game ?? '');
      if (!key) continue;
      seen.set(key, Math.max(seen.get(key) ?? -1, era));
    }
  };
  for (const m of missions) {
    if (m.id === excludeId || !hasSourcedGames(m)) continue;
    const era = apListIndexAt(sourcedAt(m));
    for (const p of Object.values(m.participants ?? {})) add(normalizeSlots(p.slots), era);
    for (const [, entry] of claimEntries(m)) add(entry.slots, era);
  }
  for (const [coord, t] of Object.entries(tiles ?? {})) {
    if (!t || coord === excludeId || !tileHasSourcedGames(t)) continue;
    // `linkedAt` is the only date a tile carries for its room; absent resolves to
    // the earliest era — "assume old, re-check it", the same fallback as above.
    const era = apListIndexAt(t.linkedAt ?? null);
    for (const a of Object.values(t.adventurers ?? {})) add(normalizeSlots(a?.slots), era);
    add(normalizeSlots(t.publicSlots), era);
    for (const entry of Object.values(t.claimableSlots ?? {})) add(normalizeSlots(entry), era);
  }
  return seen;
}

/** `hasSourcedGames` for a challenge: its room exists (a link), or it has settled. */
export function tileHasSourcedGames(t: Tile): boolean {
  return t.state === 'complete' || (t.state === 'inprogress' && !!t.link);
}

/** A game in an uploaded config that the host still has work to do on. */
export interface GameToFetch {
  /** Display title, suffixed "(?)" when it's one option of a weighted `game:`. */
  title: string;
  /**
   * The newest list era this game was downloaded under, or null if it has never
   * been downloaded at all. Non-null means "we have it, but off an older sheet —
   * check that sheet's updated column", null means a first-time fetch.
   */
  seenOn: ApList | null;
}

export interface YamlGameNovelty {
  /** Never downloaded for any other room — a first-time fetch. Badge: NEW. */
  brandNew: GameToFetch[];
  /** Downloaded, but only under an older list — re-check it. Badge: OLD. */
  outdated: GameToFetch[];
}

/**
 * Sort one uploaded config's games against what has already been downloaded.
 * A game last fetched under the CURRENT list is in neither bucket: it has already
 * been checked against the sheet in force, so there is nothing to flag.
 *
 * A weighted `game:` block can't be pinned to one world, so its viable candidates
 * are judged individually: if any needs attention the roll may still land on it,
 * and the title is marked "(?)" to say it's a maybe rather than a certainty. A
 * weighted block with no viable option resolves to no candidates and is ignored —
 * that file is broken in a way `parseApYaml` already reports.
 */
export function gameNoveltyInYaml(text: string, sourced: SourcedGames): YamlGameNovelty {
  const out: YamlGameNovelty = { brandNew: [], outdated: [] };
  const done = new Set<string>();   // dedupe titles repeated across worlds
  for (const s of parseApYaml(text).slots) {
    for (const t of s.randomized ? (s.candidates ?? []) : [s.game]) {
      const key = gameTitleKey(t);
      if (!key || done.has(key)) continue;
      done.add(key);
      const era = sourced.get(key);
      if (era != null && isCurrentApList(era)) continue;   // already fetched this list
      const title = foldGameTitle(t) + (s.randomized ? ' (?)' : '');
      if (era == null) out.brandNew.push({ title, seenOn: null });
      else             out.outdated.push({ title, seenOn: AP_LISTS[era] });
    }
  }
  return out;
}

// Thin wrappers over the shared slot-completion core (slotHelpers.ts). Missions
// count a slotless participant as unfinished (no hand locked yet); tiles skip a
// slotless adventurer. Kept as named exports so existing imports/tests are stable.
export function hasUnfinishedSlots(participants: Record<string, GMParticipant>): number {
  return countUnfinishedSets(Object.values(participants), true);
}

export function hasUnfinishedTileSlots(adv: { slots?: AdvSlot[] }[]): number {
  return countUnfinishedSets(adv, false);
}
