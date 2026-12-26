import { ref, set, update, get, onValue, remove, push, increment } from 'firebase/database';
import { httpsCallable } from 'firebase/functions';
import { db, firebaseReady, functions } from './config';
import { sRef, sPath, getCurrentSeason } from './season';
import type { GameState, Tile, TileState, Player, Adventurer, AdvClass, OrbConfig, TileAdventurer, OrbAcquisition, Shop, AdvSlot, ActivityEntry, ActivityType, PlayerWarning, AdvStatusNote, SlotStatus, TriState, GMMission, GMParticipant, ClaimableEntry, KickRecord, KmkStatus, CasinoGame, OfficialReport, DiscordBan, GoldTopUpEntry, MercPayout } from '../types';
import { buildDefaultTileData, initializeGrid, randomAdvClass, randomAdvName } from '../lib/tileGen';
import { ALL_ORBS, CASINO_OPEN_TABLES, DEFAULT_S2_SHOP_ITEM_IDS } from '../lib/constants';
import { activeBoard } from '../lib/board';
import { emptyTraitRoll, type TraitTargetRoll } from '../lib/traits';
import { CASINO_GAME_ORDER, COAT_TABLE_TYPES, COAT_TYPES_REQUIRED } from '../lib/casinoData';
import { normalizeSlots } from '../lib/slotHelpers';
import { finaleStarsToWire } from '../lib/finaleStars';
import { freshMission, freshCasinoTable, freshFinaleTable, findFinale, pickNextCasinoGame, casinoTableSettlement, claimedWeight, casinoSeatPaid, missionDisplayLabel, missionSettleBlockers, type FinaleSetup, type SettleBlockers } from '../lib/missionLogic';
import { calcLevel, checkAndGrantAdventurers, adventurerCountForLevel } from '../lib/gameLogic';
import { hasUnexcusedProblem, type SlotProgressSamples } from '../lib/statusReport';
import { casinoMercCuts, flatMercCuts, mercTotals, mergeMercCuts, type MercCuts } from '../lib/mercLogic';

function assertDb() {
  if (!db || !firebaseReady) throw new Error('Firebase is not configured. Fill in .env with your Firebase project values.');
}

// ── Default values ────────────────────────────────────────────────────────────
function defaultOrbConfig(): OrbConfig {
  const effects: Record<string, string> = {};
  ALL_ORBS.forEach(o => {
    effects[o.id] = `The ${o.label} curse weakens your party while the ${o.label} Orb is absent.`;
  });

  // S2: all nine orbs come from elites — three on the surface, six inside the
  // dungeons (Phase 3). No shop orbs, no edge-tile orbs, and the Tower's floor
  // gate replaces bossMinOrbs (see TOWER_FLOOR_ORBS).
  if (activeBoard().id === 's2') {
    return {
      eliteDrops:     ALL_ORBS.map((_, i) => i),   // [0..8]
      bossNegEffects: effects,
    };
  }

  return {
    eliteDrops:    [0, 1, 2, 3, 4],
    shopOrbs:      [5, 6],
    battleOrb:     7,
    puzzleOrb:     8,
    bossMinOrbs:   5,
    bossNegEffects: effects,
  };
}

// ── Season creation ───────────────────────────────────────────────────────────
//
// `initializeGameIfNeeded()` is GONE. It used to run on every client auth and
// made the FIRST authenticated user the admin, via a DB rule that let anyone
// write game/meta while !initialized. Both the function and that rule loophole
// are removed: a season is now created explicitly by admin (see the migration
// script), never by a client, and admin identity lives at config/adminId.
//
// See docs/season-architecture-plan.md → "Admin identity".

// Seed mission cohorts for each type that has no active (forming/inprogress) cohort.
// Safe to call on any existing season mid-flight — only creates what is missing.
//
// Bootstraps a season's initial mission cohorts. Behavior is season-driven:
//   · casino shell → opens up to casinoOpenTables single-game tables, each
//     pinned to a game via the least-represented spawn policy.
//   · map shell    → the legacy basic + patrol cohorts.
// No-op while the season is closing or archived (wind-down). Idempotent: only
// fills up to the target, so re-running never over-seeds. See
// docs/casino-season-1_5-plan.md → "Table model".
export interface SeedResult {
  shell:   'map' | 'casino';
  /** How many cohorts/tables were actually opened — 0 when there was nothing to do. */
  created: number;
}

export async function seedInitialMissions(): Promise<SeedResult> {
  assertDb();
  const d = db!;
  const seasonId = getCurrentSeason();

  const [listSnap, draftSnap] = await Promise.all([
    get(ref(d, `config/seasonList/${seasonId}`)),
    get(ref(d, `config/draftSeasons/${seasonId}`)),
  ]);
  const listed = listSnap.exists()  ? (listSnap.val()  as { shell?: string; status?: string; casinoOpenTables?: number }) : null;
  const draft  = draftSnap.exists() ? (draftSnap.val() as { shell?: string; casinoOpenTables?: number }) : null;
  const shell  = (listed?.shell ?? draft?.shell ?? 'map') as 'map' | 'casino';
  const status = listed?.status ?? (draft ? 'draft' : 'archived');
  if (status === 'closing' || status === 'archived') return { shell, created: 0 };  // winding down

  const snap     = await get(sRef(d, 'missions'));
  const existing = snap.exists() ? (snap.val() as Record<string, GMMission>) : {};
  const active   = Object.values(existing);
  const now      = Date.now();
  const updates: Record<string, unknown> = {};

  // S2 is a MAP season that ALSO runs casino tables — they live in the Casino
  // district (§1.9), not a casino shell — so table seeding is no longer
  // shell-only. `!hasTowns` is the districts predicate the rest of the app uses
  // (App.tsx, ShopsPage): a board with no town tiles is one whose missions and shop
  // hang off the Capital Ward, and the Casino is one of its four doors.
  const wantsTables = shell === 'casino' || !activeBoard().hasTowns;

  let created = 0;

  if (wantsTables) {
    const target  = listed?.casinoOpenTables ?? draft?.casinoOpenTables ?? CASINO_OPEN_TABLES;
    const forming = active.filter(m => m.type === 'casino' && m.state === 'forming').length;
    if (forming < target) {
      // Continue per-game cohort numbering from the persisted counters.
      // Partial, not a cast: `CasinoGame` includes the finale, which has no cohort
      // counter and is never returned by `pickNextCasinoGame`. Only rotation keys
      // are ever read or written below.
      const series: Partial<Record<CasinoGame, number>> =
        { five_card_draw: 0, seven_card_stud: 0, holdem: 0, blackjack: 0 };
      const seriesSnap = await get(sRef(d, 'casinoSeries'));
      if (seriesSnap.exists()) Object.assign(series, seriesSnap.val());

      const working: Record<string, GMMission> = { ...existing };
      for (let i = forming; i < target; i++) {
        const game = pickNextCasinoGame(working);          // least-represented, sees tables added so far
        series[game] = (series[game] ?? 0) + 1;
        const r = push(sRef(d, 'missions'));
        const table = { ...freshCasinoTable(game, series[game], now), id: r.key! } as GMMission;
        updates[sPath(`missions/${r.key}`)] = table;
        working[r.key!] = table;
      }
      for (const g of CASINO_GAME_ORDER) updates[sPath(`casinoSeries/${g}`)] = series[g] ?? 0;
      created += target - forming;
    }
  }

  // Nothing to write is nothing to send: before §1.11 each of these cases returned
  // early, so keep them from firing an empty multi-path update on what is a live
  // admin button.
  const flush = async () => { if (Object.keys(updates).length > 0) await update(ref(d), updates); };

  // A casino SHELL has no challenges and no guildmaster board, so it stops here.
  // A map season continues into the basic/patrol bootstrap below. (Into the Wilds joins
  // it in Phase 2.)
  if (shell === 'casino') {
    await flush();
    return { shell, created };
  }

  // Map shell — legacy single-cohort bootstrap for basic + patrol.
  const hasBasic  = active.some(m => m.type === 'basic'  && m.state !== 'complete');
  const hasPatrol = active.some(m => m.type === 'patrol' && m.state !== 'complete');
  if (hasBasic && hasPatrol) {
    await flush();
    return { shell, created };
  }

  if (!hasBasic) {
    const r = push(sRef(d, 'missions'));
    updates[sPath(`missions/${r.key}`)] = { ...freshMission('basic',  1, now), id: r.key };
    created++;
  }
  if (!hasPatrol) {
    const r = push(sRef(d, 'missions'));
    updates[sPath(`missions/${r.key}`)] = { ...freshMission('patrol', 1, now), id: r.key };
    created++;
  }

  await flush();
  return { shell, created };
}

// ── Subscribe to full game state ──────────────────────────────────────────────

// Firebase omits empty nodes entirely, so a season's collections come back
// ABSENT rather than as `{}` — an archived season whose missions have all
// completed carries no `missions` node, and a casino season has no `tiles` /
// `orbState` / `shops` at all. GameState declares them non-optional and
// consumers iterate them directly (`Object.values(gameState.missions)`), so
// normalise here rather than guarding at every call site.
function normalizeGameState(raw: GameState): GameState {
  return {
    ...raw,
    tiles:    raw.tiles    ?? {},
    players:  raw.players  ?? {},
    missions: raw.missions ?? {},
    missionsHistory: raw.missionsHistory ?? {},
    orbState: raw.orbState ?? {},
    shops:    raw.shops    ?? {},
    goldTopUpLog: raw.goldTopUpLog ?? {},
  };
}

export function subscribeToGame(
  callback: (state: GameState | null) => void,
): () => void {
  assertDb();
  const d = db!;
  return onValue(sRef(d), snap => {
    callback(snap.exists() ? normalizeGameState(snap.val() as GameState) : null);
  });
}

// ── Tile mutations ────────────────────────────────────────────────────────────
// Every roll field a tile carries while `inprogress`. THE CLEARING INVARIANT:
// setTileState nulls all of them on any transition, so a stale roll can never
// survive a state bounce. Adding a fourth roll field means adding it HERE and
// nowhere else — the legacy S1 singulars are included so an archived-shaped
// tile also gets cleaned if it is ever transitioned.
const TILE_ROLL_FIELDS = [
  'stunnedAdvIds', 'tauntedAdvIds', 'thiefAdvIds',
  'stunnedAdvId',  'tauntedAdvId',
] as const;

function clearedRollFields(): Record<string, null> {
  return Object.fromEntries(TILE_ROLL_FIELDS.map(f => [f, null]));
}

export async function setTileState(coord: string, state: TileState): Promise<void> {
  await update(sRef(db!, `tiles/${coord}`), { state, ...clearedRollFields() });
}

export async function setTileInProgress(
  coord: string,
  roll: TraitTargetRoll,
  roomAssignments?: Record<string, 1 | 2>,
  extraUpdates?: Record<string, unknown>,
): Promise<void> {
  const updates: Record<string, unknown> = { [sPath(`tiles/${coord}/state`)]: 'inprogress' };
  // Clear first, then write only the non-empty rolls, so a previous roll (or a
  // legacy singular) is wiped even when this trait now targets nobody.
  for (const [f, v] of Object.entries(clearedRollFields())) {
    updates[sPath(`tiles/${coord}/${f}`)] = v;
  }
  for (const [f, ids] of Object.entries(roll)) {
    if (ids.length) updates[sPath(`tiles/${coord}/${f}`)] = ids;
  }
  if (roomAssignments) {
    for (const [advId, room] of Object.entries(roomAssignments)) {
      updates[sPath(`tiles/${coord}/adventurers/${advId}/room`)] = room;
    }
  }
  if (extraUpdates) Object.assign(updates, extraUpdates);
  await update(ref(db!), updates);
}

export async function updateTileAdmin(coord: string, updates: Partial<Tile>): Promise<void> {
  const out: Record<string, unknown> = { ...updates, adminOverride: true };
  // Mirror adminSetMissionLink: `linkedAt` is the Elapsed clock's origin. Stamp it
  // the first time a link goes up and clear it when the link is removed, so a
  // re-added link starts a fresh clock. Only touch it when `link` is being edited.
  if ('link' in updates) {
    if (!updates.link) {
      out.linkedAt = null;
    } else {
      const prev = await get(sRef(db!, `tiles/${coord}/linkedAt`));
      if (!prev.exists()) out.linkedAt = Date.now();
    }
  }
  await update(sRef(db!, `tiles/${coord}`), out);
}

export async function resetTileStats(coord: string, stats: Partial<Tile>): Promise<void> {
  assertDb();
  await update(sRef(db!, `tiles/${coord}`), { ...stats, adminOverride: false });
}

export async function setTilesAvailability(
  stateUpdates: Record<string, TileState>,
  inProgressCoord?: string,
  roll?: TraitTargetRoll,
  roomAssignments?: Record<string, 1 | 2>,
  extraUpdates?: Record<string, unknown>,
): Promise<void> {
  assertDb();
  const updates: Record<string, unknown> = {};
  for (const [c, s] of Object.entries(stateUpdates)) {
    updates[sPath(`tiles/${c}/state`)] = s;
  }
  if (inProgressCoord != null) {
    for (const [f, v] of Object.entries(clearedRollFields())) {
      updates[sPath(`tiles/${inProgressCoord}/${f}`)] = v;
    }
    for (const [f, ids] of Object.entries(roll ?? emptyTraitRoll())) {
      if (ids.length) updates[sPath(`tiles/${inProgressCoord}/${f}`)] = ids;
    }
    if (roomAssignments) {
      for (const [advId, room] of Object.entries(roomAssignments)) {
        updates[sPath(`tiles/${inProgressCoord}/adventurers/${advId}/room`)] = room;
      }
    }
  }
  if (extraUpdates) Object.assign(updates, extraUpdates);
  await update(ref(db!), updates);
}

/**
 * Join an available challenge. Goes through the `joinChallenge` CALLABLE, not a
 * direct RTDB write: the config requirement is unenforceable from a database
 * rule, which cannot see a Storage object (map plan §0.5.2). The server
 * re-validates everything — tile state, adventurer ownership, capacity, the
 * Horde floor — and stamps the `yamlAt` submitted-marker.
 */
export async function assignAdventurer(
  coord: string,
  advId: string,
  slots: { name: string; game: string; details?: string }[],
): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'joinChallenge')({
    coord, advId, slots, seasonId: getCurrentSeason(),
  });
}

export async function removeAdventurer(coord: string, advId: string, ownerId: string): Promise<void> {
  await update(ref(db!), {
    [sPath(`tiles/${coord}/adventurers/${advId}`)]:                    null,
    [sPath(`players/${ownerId}/adventurers/${advId}/busy`)]:    false,
    [sPath(`players/${ownerId}/adventurers/${advId}/busyTile`)]: null,
  });
}

export async function completeTile(
  coord: string,
  updatedPlayers: Record<string, Player>,
  revealCoords: { coord: string; newState: TileState }[],
  orbAcquisitions: Record<string, OrbAcquisition> = {},
  tileName?: string,
  awardedAmounts?: Record<string, { xp: number; gold: number }>,
): Promise<void> {
  const updates: Record<string, unknown> = {};
  updates[sPath(`tiles/${coord}/state`)] = 'complete';

  for (const { coord: nc, newState } of revealCoords) {
    updates[sPath(`tiles/${nc}/state`)] = newState;
  }
  for (const [playerId, player] of Object.entries(updatedPlayers)) {
    updates[sPath(`players/${playerId}`)] = player;
  }
  for (const [orbId, acquisition] of Object.entries(orbAcquisitions)) {
    updates[sPath(`orbState/${orbId}`)] = acquisition;
  }

  if (awardedAmounts) {
    const now = Date.now();
    const name = tileName || coord;
    for (const [playerId, amounts] of Object.entries(awardedAmounts)) {
      const entryKey = push(sRef(db!, `players/${playerId}/completedChallenges`)).key!;
      const entry = {
        coord,
        name,
        xpAwarded:   amounts.xp,
        goldAwarded: amounts.gold,
        completedAt: now,
      };
      // Merge into the existing player write rather than adding a separate child
      // path — Firebase RTDB rejects update() calls where one path is a prefix
      // of another (key-path conflict).
      const playerWrite = updates[sPath(`players/${playerId}`)] as Record<string, unknown>;
      if (playerWrite) {
        const existing = (playerWrite.completedChallenges ?? {}) as Record<string, unknown>;
        playerWrite.completedChallenges = { ...existing, [entryKey]: entry };
      } else {
        updates[sPath(`players/${playerId}/completedChallenges/${entryKey}`)] = entry;
      }
    }
  }

  await update(ref(db!), updates);

  for (const orbId of Object.keys(orbAcquisitions)) {
    const orb  = ALL_ORBS.find(o => o.id === orbId);
    const name = tileName || coord;
    await logActivity('orb_collected', `${orb?.label ?? orbId} Orb gathered from ${name}.`, orb?.icon ?? '🔮');
  }
}

// Writes CompletedChallenge records for a tile that completed before history
// tracking was added. Uses base tile XP/Gold — feat bonuses at time of
// completion are unknown and not applied.
export async function backfillChallengeHistory(coord: string): Promise<number> {
  assertDb();
  const [tileSnap, playersSnap] = await Promise.all([
    get(sRef(db!, `tiles/${coord}`)),
    get(sRef(db!, 'players')),
  ]);
  if (!tileSnap.exists()) throw new Error(`Tile ${coord} not found.`);

  const tile    = tileSnap.val() as Tile;
  const players = (playersSnap.val() ?? {}) as Record<string, Player>;
  const now     = Date.now();
  const name    = tile.name || coord;

  const ownerIds = [...new Set(
    Object.values(tile.adventurers ?? {}).map(a => a.owner),
  )];
  if (ownerIds.length === 0) return 0;

  const updates: Record<string, unknown> = {};
  for (const ownerId of ownerIds) {
    if (!players[ownerId]) continue;
    const entryKey = push(sRef(db!, `players/${ownerId}/completedChallenges`)).key!;
    updates[sPath(`players/${ownerId}/completedChallenges/${entryKey}`)] = {
      coord,
      name,
      xpAwarded:   tile.xp   ?? 0,
      goldAwarded: tile.gold  ?? 0,
      completedAt: now,
    };
  }

  await update(ref(db!), updates);
  return ownerIds.length;
}

// ── Player queries ────────────────────────────────────────────────────────────
export async function playerExists(playerId: string): Promise<boolean> {
  assertDb();
  const snap = await get(sRef(db!, `players/${playerId}`));
  return snap.exists();
}

// ── Player mutations ──────────────────────────────────────────────────────────


export async function updateAdventurer(
  playerId: string,
  advId: string,
  updates: { firstName: string; lastName: string },
): Promise<void> {
  assertDb();
  const fullName = `${updates.firstName} ${updates.lastName}`;
  const dbUpdates: Record<string, unknown> = {
    [sPath(`players/${playerId}/adventurers/${advId}/firstName`)]: updates.firstName,
    [sPath(`players/${playerId}/adventurers/${advId}/lastName`)]:  updates.lastName,
  };

  // Scan all tiles so the name is updated wherever this adventurer appears,
  // not just the current busyTile (which can be stale after reassignment).
  const tilesSnap = await get(sRef(db!, 'tiles'));
  if (tilesSnap.exists()) {
    const tiles = tilesSnap.val() as Record<string, { adventurers?: Record<string, unknown> }>;
    for (const coord of Object.keys(tiles)) {
      if (tiles[coord].adventurers?.[advId] !== undefined) {
        dbUpdates[sPath(`tiles/${coord}/adventurers/${advId}/name`)] = fullName;
      }
    }
  }

  await update(ref(db!), dbUpdates);
}

// ── Orb mutations ─────────────────────────────────────────────────────────────
export async function collectOrb(orbId: string, acquisition: OrbAcquisition): Promise<void> {
  await set(sRef(db!, `orbState/${orbId}`), acquisition);
}

export async function updateOrbConfig(updates: Partial<OrbConfig>): Promise<void> {
  await update(sRef(db!, 'orbConfig'), updates);
}

export async function resetOrbs(): Promise<void> {
  await set(sRef(db!, 'orbState'), {});
}

// ── Shop ──────────────────────────────────────────────────────────────────────
// ── S2: the single global shop (§1.8) ────────────────────────────────────────
// Writes the whole stock list, not a patch: it is one array, and a merge-shaped
// write of an array in RTDB is how you end up with a sparse object.
export async function setGlobalShopItems(itemIds: readonly string[]): Promise<void> {
  assertDb();
  await set(sRef(db!, 'shop/itemIds'), [...itemIds]);
}

// S1 only — per-town shops, kept for archived seasons.
export async function updateShop(shopId: string, updates: Partial<Shop>): Promise<void> {
  await update(sRef(db!, `shops/${shopId}`), updates);
}

export async function consumePlayerItem(playerId: string, itemId: string, newQty: number): Promise<void> {
  if (newQty <= 0) {
    await remove(sRef(db!, `players/${playerId}/inventory/${itemId}`));
  } else {
    await set(sRef(db!, `players/${playerId}/inventory/${itemId}`), newQty);
  }
}

// ── Admin: adventurer slots ───────────────────────────────────────────────────
export async function setAdventurerSlots(
  coord: string,
  advId: string,
  slots: AdvSlot[],
  freeAdventurer?: { ownerId: string },
): Promise<void> {
  const slotsPath = sPath(`tiles/${coord}/adventurers/${advId}/slots`);
  if (freeAdventurer) {
    const advBase = sPath(`players/${freeAdventurer.ownerId}/adventurers/${advId}`);
    const updates: Record<string, unknown> = {
      [slotsPath]: slots.length > 0 ? slots : null,
      [`${advBase}/busy`]: false,
      [`${advBase}/busyTile`]: null,
    };
    await update(ref(db!), updates);
  } else if (slots.length === 0) {
    await remove(ref(db!, slotsPath));
  } else {
    await set(ref(db!, slotsPath), slots);
  }
}

// ── Admin: kick adventurer ────────────────────────────────────────────────────
export async function adminKickAdventurer(
  coord: string,
  advId: string,
  ownerId: string,
  convertToClaimableSlot: boolean,
  autoWarning?: string,
): Promise<void> {
  assertDb();

  let slotsToAdd: AdvSlot[] = [];
  let ownerName: string | undefined;
  if (convertToClaimableSlot) {
    const taSnap = await get(sRef(db!, `tiles/${coord}/adventurers/${advId}`));
    const ta = taSnap.exists() ? (taSnap.val() as TileAdventurer) : null;
    ownerName = ta?.ownerName;
    const rawSlots = normalizeSlots(ta?.slots as AdvSlot[] | Record<string, AdvSlot> | undefined);
    slotsToAdd = rawSlots.length > 0
      ? rawSlots.map(s => ({ name: s.name, game: s.game, ...(s.details   ? { details:   s.details   } : {}), ...(s.room      ? { room:      s.room      } : {}), ...(s.bonusXP   ? { bonusXP:   s.bonusXP   } : {}), ...(s.bonusGold ? { bonusGold: s.bonusGold } : {}) }))
      : [{ name: '', game: '' }];
  }

  const updates: Record<string, unknown> = {
    [sPath(`tiles/${coord}/adventurers/${advId}`)]:            null,
    // A kick is the HARD consequence; status incidents are the soft nag counter
    // that would otherwise fire again at completion for the same abandonment
    // (decision 36). Cleared in the same atomic update as the removal.
    [sPath(`tiles/${coord}/statusIncidents/${ownerId}`)]:      null,
    [sPath(`players/${ownerId}/adventurers/${advId}/busy`)]:    false,
    [sPath(`players/${ownerId}/adventurers/${advId}/busyTile`)]: null,
  };

  if (convertToClaimableSlot) {
    const newSlotRef = push(sRef(db!, `tiles/${coord}/claimableSlots`));
    updates[sPath(`tiles/${coord}/claimableSlots/${newSlotRef.key}`)] = slotsToAdd;
    // Reopening their slots is what makes this an abandonment: the player may not
    // claim them back, nor merc on this tile (see KickRecord).
    updates[sPath(`tiles/${coord}/kickedPlayers/${ownerId}`)] = {
      at: Date.now(), ...(ownerName ? { name: ownerName } : {}),
    } satisfies KickRecord;
  }

  if (autoWarning) {
    const warnRef = push(sRef(db!, `players/${ownerId}/warnings`));
    const warning: PlayerWarning = { timestamp: Date.now(), message: autoWarning, auto: true };
    updates[sPath(`players/${ownerId}/warnings/${warnRef.key}`)] = warning;
  }

  await update(ref(db!), updates);
}

// ── Player: adventurer status note ───────────────────────────────────────────
export async function setAdventurerStatusNote(
  coord: string,
  advId: string,
  text: string | null,
): Promise<void> {
  assertDb();
  const path = sPath(`tiles/${coord}/adventurers/${advId}/statusNote`);
  if (!text) {
    await remove(ref(db!, path));
  } else {
    const note: AdvStatusNote = { text, timestamp: Date.now() };
    await set(ref(db!, path), note);
  }
}

// ── Admin: player warnings ────────────────────────────────────────────────────
export async function addPlayerWarning(playerId: string, message: string): Promise<void> {
  assertDb();
  const warning: PlayerWarning = { timestamp: Date.now(), message };
  await push(sRef(db!, `players/${playerId}/warnings`), warning);
}

export async function deletePlayerWarning(playerId: string, warnKey: string): Promise<void> {
  await remove(sRef(db!, `players/${playerId}/warnings/${warnKey}`));
}

export async function clearPlayerWarnings(playerId: string): Promise<void> {
  await remove(sRef(db!, `players/${playerId}/warnings`));
}

// ── Admin: manual gold grant ─────────────────────────────────────────────────
// Hand-adjust a balance: comp a player for a bug that cost them gold, or fund
// alpha testing. Admin-only by rule (`players/$playerId` validates that xp/gold
// only move for `config/adminId`), so this stays a client write like the rest of
// the admin player actions — no callable to deploy ahead of the frontend.
//
// Two things make it safe to do from the client:
//   • The balance moves via `increment`, NOT read-then-set, so it cannot clobber
//     a casino ante the player commits in the same instant.
//   • The audit entry goes into `goldTopUpLog` in the SAME atomic update. Manual
//     gold is outside money entering the economy — precisely what the season
//     money-in audit exists to total — so the grant and its ledger line either
//     both land or neither does.
//
// A negative `amount` is a clawback, clamped so it can't drive the balance below
// zero (the DB rule would reject the write outright, which just looks broken).
// Returns the expected new balance.
export async function adminGrantGold(
  playerId: string,
  amount: number,
  reason?: string,
): Promise<number> {
  assertDb();
  const snap = await get(sRef(db!, `players/${playerId}`));
  const player = snap.val() as Player | null;
  if (!player) throw new Error('That player has no record in this season.');

  const current = player.gold ?? 0;
  const delta   = amount < 0 ? Math.max(amount, -current) : amount;
  if (delta === 0) return current;

  const logKey = push(sRef(db!, 'goldTopUpLog')).key!;
  const entry: GoldTopUpEntry = {
    ts:   Date.now(),
    uid:  playerId,
    playerName: player.displayName ?? playerId,
    granted: delta,
    // Best-effort: the balance we read, plus the delta. The `increment` above is
    // the authoritative arithmetic, so a spend landing in the same instant can
    // leave this a hair stale — it's an audit note, not a source of truth.
    resultingBalance: current + delta,
    kind: 'manual',
    ...(reason ? { reason } : {}),
  };
  await update(ref(db!), {
    [sPath(`players/${playerId}/gold`)]:    increment(delta),
    [sPath(`goldTopUpLog/${logKey}`)]:      entry,
  });
  return current + delta;
}

// ── Player: claim a claimable slot ───────────────────────────────────────────
/**
 * Claim a vacated slot on an in-progress challenge. A CALLABLE now — it consumes
 * the entry under the Admin SDK, which retires the Firebase pre-write evaluation
 * trick the old rule depended on (the slot still existing in `data` during the
 * atomic update that deleted it).
 *
 * Takes NO config: a claimable slot only ever exists on a world whose
 * Archipelago room is already generated, so the claimant adopts a LIVE slot and
 * inherits its declaration rather than submitting one (map plan §0.5.8).
 */
export async function claimClaimableSlot(
  coord: string,
  slotKey: string,
  advId: string,
): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'claimChallengeSlot')({
    coord, slotKey, advId, seasonId: getCurrentSeason(),
  });
}

// ── Tile traits (orb effects — does not set adminOverride) ───────────────────
export async function updateTileTraits(
  coord: string,
  traits: Record<string, { value: number }> | null,
): Promise<void> {
  await update(ref(db!), { [sPath(`tiles/${coord}/traits`)]: traits });
}

// ── Admin: claimable slot bonus ───────────────────────────────────────────────
export async function setClaimableSlotBonus(
  coord: string,
  slotKey: string,
  slotArr: AdvSlot[],
): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/claimableSlots/${slotKey}`), slotArr);
}

// ── Admin: slot lock ─────────────────────────────────────────────────────────
export async function setTileSlotLock(coord: string, locked: boolean): Promise<void> {
  assertDb();
  if (locked) {
    await set(sRef(db!, `tiles/${coord}/slotsLocked`), true);
  } else {
    await remove(sRef(db!, `tiles/${coord}/slotsLocked`));
  }
}

export async function setMissionSlotLock(missionId: string, locked: boolean): Promise<void> {
  assertDb();
  if (locked) {
    await set(sRef(db!, `missions/${missionId}/slotsLocked`), true);
  } else {
    await remove(sRef(db!, `missions/${missionId}/slotsLocked`));
  }
}

// ── Admin: Archipelago tracker ────────────────────────────────────────────────

export async function setTileTracker(coord: string, tracker: string | null): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/tracker`), tracker);
}

export async function setTileTracker2(coord: string, tracker: string | null): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/tracker2`), tracker);
}

export async function setTileCheese(coord: string, cheese: string | null): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/cheese`), cheese);
}

export async function setTileCheese2(coord: string, cheese: string | null): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/cheese2`), cheese);
}

export async function setMissionTracker(missionId: string, tracker: string | null): Promise<void> {
  assertDb();
  await set(sRef(db!, `missions/${missionId}/tracker`), tracker);
}

export async function setMissionCheese(missionId: string, cheese: string | null): Promise<void> {
  assertDb();
  await set(sRef(db!, `missions/${missionId}/cheese`), cheese);
}

export async function fetchCheesetrackerId(apTrackerId: string): Promise<string> {
  assertFunctions();
  const result = await httpsCallable<{ trackerId: string }, { tracker_id: string }>(
    functions!, 'fetchCheesetracker',
  )({ trackerId: apTrackerId });
  return result.data.tracker_id;
}

export interface CheeseGame {
  name: string;
  game: string;
  tracker_status: string;
  checks_done: number;
  checks_total: number;
  // ISO timestamps (or null). last_activity: STRONG — last server-verified activity
  // from the AP server. last_checked: WEAK — the player's last manual self-report.
  last_activity?: string | null;
  last_checked?: string | null;
}

export async function fetchCheeseDetails(cheeseId: string): Promise<CheeseGame[]> {
  assertFunctions();
  const result = await httpsCallable<{ cheeseId: string }, { games: CheeseGame[] }>(
    functions!, 'fetchCheeseDetails',
  )({ cheeseId });
  return result.data.games;
}

export async function adminUpdateAdvSlotStatus(coord: string, advId: string, slotIndex: number, status: SlotStatus): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/adventurers/${advId}/slots/${slotIndex}/status`), status);
}

export async function adminUpdatePublicSlotStatus(coord: string, slotIndex: number, status: SlotStatus): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/publicSlots/${slotIndex}/status`), status);
}

// Adopts the slot name Archipelago actually generated for a `{NUMBER}` slot (see
// resolveNumberedSlotName) — the stored token would never match the room again.
export async function adminUpdateAdvSlotName(coord: string, advId: string, slotIndex: number, name: string): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/adventurers/${advId}/slots/${slotIndex}/name`), name);
}

export async function adminUpdatePublicSlotName(coord: string, slotIndex: number, name: string): Promise<void> {
  assertDb();
  await set(sRef(db!, `tiles/${coord}/publicSlots/${slotIndex}/name`), name);
}

// Cheesetracker activity timestamps (ms epoch, or null to clear). See AdvSlot —
// lastActivity = STRONG server-verified activity, lastChecked = WEAK manual self-report.
export async function adminUpdateAdvSlotActivity(
  coord: string, advId: string, slotIndex: number,
  lastChecked: number | null, lastActivity: number | null,
): Promise<void> {
  assertDb();
  await update(sRef(db!, `tiles/${coord}/adventurers/${advId}/slots/${slotIndex}`), { lastChecked, lastActivity });
}

export async function adminUpdatePublicSlotActivity(
  coord: string, slotIndex: number,
  lastChecked: number | null, lastActivity: number | null,
): Promise<void> {
  assertDb();
  await update(sRef(db!, `tiles/${coord}/publicSlots/${slotIndex}`), { lastChecked, lastActivity });
}

export async function freeAdventurer(ownerId: string, advId: string): Promise<void> {
  assertDb();
  await update(ref(db!), {
    [sPath(`players/${ownerId}/adventurers/${advId}/busy`)]:     false,
    [sPath(`players/${ownerId}/adventurers/${advId}/busyTile`)]: null,
  });
}

// Release a player's held claim on a mission (pooled-claims analogue of
// freeAdventurer). Called when a status sync marks all of a participant's slots
// on that mission terminal — the participant record stays (they still settle),
// only the claim returns to the pool so the player can take another mission.
export async function freeMissionClaim(playerId: string, missionId: string): Promise<void> {
  assertDb();
  await set(sRef(db!, `players/${playerId}/activeMissions/${missionId}`), null);
}

// ── Admin: public slots ───────────────────────────────────────────────────────
export async function setPublicSlots(coord: string, slots: AdvSlot[]): Promise<void> {
  const path = sPath(`tiles/${coord}/publicSlots`);
  if (slots.length === 0) {
    await remove(ref(db!, path));
  } else {
    await set(ref(db!, path), slots);
  }
}

// `selectFeat` was here. REMOVED WITH THE PICKER (map plan §1.10): it had exactly
// one caller, and the `feats/$slot` player `.write` it depended on came out of
// database.rules.json at the same time — so what remained was a context method that
// could only fail silently for anyone but the admin. Stored feats are display-only
// now; see ADVISOR_LEVELS in gameLogic.ts for what replaces the level-up reward.

// ── Player name color ─────────────────────────────────────────────────────────
export async function setPlayerNameColor(playerId: string, colorId: string | null): Promise<void> {
  if (!colorId || colorId === 'default') {
    await remove(sRef(db!, `players/${playerId}/nameColor`));
  } else {
    await set(sRef(db!, `players/${playerId}/nameColor`), colorId);
  }
}

// ── Player disable / enable ───────────────────────────────────────────────────
// Goes through a Cloud Function so it can be a real kill-switch: it sets the
// per-season game flag AND disables the Firebase Auth account (+ revokes refresh
// tokens). The Auth part is what stops direct Storage uploads — Storage rules can't
// read the RTDB flag, so a client-only write would leave uploads wide open.
export async function setPlayerDisabled(playerId: string, disabled: boolean): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminSetPlayerDisabled')({ playerId, disabled, seasonId: getCurrentSeason() });
}

// ── Player restrict / unrestrict ──────────────────────────────────────────────
// The middle status between active and disabled. A restricted player plays as
// normal; the only difference is that their claims are NOT released early (see
// `releasesClaimsEarly` in gameLogic.ts), so a mission claim / tile adventurer is
// tied up until that world resolves.
//
// Unlike disable this stays a CLIENT write, like the other admin player actions
// (adminGrantGold): it has no Auth or Storage dimension to enforce — nothing a
// player's own token can do is gated on it — and the `players/$playerId` rule
// already restricts the write to `config/adminId`. Enforcement lives entirely in
// the claim-release sites, including the server's `tickSlotStatuses`.
export async function setPlayerRestricted(playerId: string, restricted: boolean): Promise<void> {
  assertDb();
  // Absent, not `false` — the flag reads as a tri-state with `disabled`, and an
  // explicit false would leave a dead key on every player who was ever restricted.
  await set(sRef(db!, `players/${playerId}/restricted`), restricted ? true : null);
}

export async function isPlayerDisabled(playerId: string): Promise<boolean> {
  assertDb();
  const snap = await get(sRef(db!, `players/${playerId}/disabled`));
  return snap.val() === true;
}

// ── Discord ban list ──────────────────────────────────────────────────────────
// Pre-emptive counterpart to disable: `exchangeDiscordCode` checks this before
// minting an Auth account, so a banned Discord ID can never become a player.
// GLOBAL, not season-scoped (plain `ref`, not `sRef`) — like config/adminId.
// The node is admin-read-only and client-write-denied by rules; both mutations
// go through Cloud Functions.

/** `discordId` may be a bare snowflake or the `discord_…` uid — server normalizes. */
export async function banDiscordId(discordId: string, reason?: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminBanDiscordId')({ discordId, reason: reason ?? null });
}

export async function unbanDiscordId(discordId: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminUnbanDiscordId')({ discordId });
}

/** Admin-only read — rules reject this for everyone else. */
export function subscribeToDiscordBans(
  callback: (bans: Record<string, DiscordBan>) => void,
): () => void {
  assertDb();
  return onValue(ref(db!, 'config/bannedDiscordIds'), snap => {
    callback((snap.val() as Record<string, DiscordBan>) ?? {});
  }, () => callback({}));
}

// ── Activity log ──────────────────────────────────────────────────────────────
export async function logActivity(type: ActivityType, message: string, icon: string): Promise<void> {
  if (!db || !firebaseReady) return;
  await push(sRef(db, 'activityLog'), { timestamp: Date.now(), type, message, icon });
}

export function subscribeToActivityLog(
  callback: (entries: ActivityEntry[]) => void,
): () => void {
  assertDb();
  return onValue(sRef(db!, 'activityLog'), snap => {
    if (!snap.exists()) { callback([]); return; }
    const raw = snap.val() as Record<string, Omit<ActivityEntry, 'id'>>;
    const entries = Object.entries(raw)
      .map(([id, e]) => ({ ...e, id }))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 25);
    callback(entries);
  });
}

// ── Admin: set admin ID ───────────────────────────────────────────────────────
// Admin is GLOBAL now (config/adminId), not per-season — a season that doesn't
// exist yet can't own an admin.
export async function setAdminId(playerId: string): Promise<void> {
  assertDb();
  await set(ref(db!, 'config/adminId'), playerId);
}

// ── Map reset: new seed + free adventurers, preserve players ──────────────────
export async function mapReset(): Promise<void> {
  assertDb();
  const d = db!;
  const snap = await get(sRef(d));
  const current = snap.exists() ? (snap.val() as GameState) : null;

  const seed = Math.floor(Math.random() * 0x7FFFFFFF);
  initializeGrid(seed);

  const updates: Record<string, unknown> = {};

  const orbConfig = current?.orbConfig ?? defaultOrbConfig();

  // Fresh tile layout with new shop assignments for this seed
  updates[sPath('tiles')] = buildDefaultTileData(seed);

  // Clear orb state and activity log
  updates[sPath('orbState')] = null;
  updates[sPath('activityLog')] = null;

  // Preserve orb config and shops (admin may have customized both); update meta
  updates[sPath('orbConfig')] = orbConfig;
  // shops is intentionally NOT reset — admin customizations are preserved
  // Same rule for S2's single shop (§1.8): seed it when the season has none yet,
  // never overwrite a stocked one. Gated on the board having no shop TILES, since
  // that is what makes the global shop the only one.
  if (!activeBoard().hasShopTiles && current?.shop == null) {
    updates[sPath('shop')] = { itemIds: [...DEFAULT_S2_SHOP_ITEM_IDS] };
  }
  // adminId is no longer here; it lives at the global config/adminId.
  updates[sPath('meta')] = { initialized: true, seed };

  // Free all adventurers, preserve player stats
  for (const [playerId, player] of Object.entries(current?.players ?? {})) {
    const freedAdvs: Record<string, Adventurer> = {};
    for (const [advId, adv] of Object.entries(player.adventurers ?? {})) {
      freedAdvs[advId] = { ...adv, busy: false, busyTile: null };
    }
    updates[sPath(`players/${playerId}`)] = { ...player, adventurers: freedAdvs };
  }

  await update(ref(d), updates);
}

// ── Player reset: archive XP, wipe stats, trim to 1 adventurer ───────────────
export async function playerReset(playerId: string): Promise<void> {
  assertDb();
  const snap = await get(sRef(db!, `players/${playerId}`));
  if (!snap.exists()) return;
  const player = snap.val() as Player;

  const xpHistory = [...(player.xpHistory ?? []), player.xp];

  // Keep only the first adventurer, freed from any tile
  const firstEntry = Object.entries(player.adventurers ?? {})[0];
  const keptAdvs: Record<string, Adventurer> = {};
  if (firstEntry) {
    const [advId, adv] = firstEntry;
    keptAdvs[advId] = { ...adv, busy: false, busyTile: null };
  }

  const updates: Record<string, unknown> = {};

  // Mirror kick behavior: remove tile entries, create claimable slots for in-progress tiles
  for (const [advId, adv] of Object.entries(player.adventurers ?? {})) {
    if (!adv.busy || !adv.busyTile) continue;
    const coord = adv.busyTile;

    const tileSnap = await get(sRef(db!, `tiles/${coord}`));
    if (!tileSnap.exists()) continue;
    const tile = tileSnap.val() as Tile;

    updates[sPath(`tiles/${coord}/adventurers/${advId}`)] = null;
    // Same soft-counter rule as a kick (decision 36): the reset is the hard
    // consequence, so the nag counter must not fire again at completion.
    updates[sPath(`tiles/${coord}/statusIncidents/${playerId}`)] = null;

    if (tile.state === 'inprogress') {
      const rawSlots = normalizeSlots(
        tile.adventurers?.[advId]?.slots as AdvSlot[] | Record<string, AdvSlot> | undefined,
      );
      const slotsToAdd: AdvSlot[] = rawSlots.length > 0
        ? rawSlots.map(s => ({
            name: s.name, game: s.game,
            ...(s.details   ? { details:   s.details   } : {}),
            ...(s.room      ? { room:      s.room      } : {}),
            ...(s.bonusXP   ? { bonusXP:   s.bonusXP   } : {}),
            ...(s.bonusGold ? { bonusGold: s.bonusGold } : {}),
          }))
        : [{ name: '', game: '' }];
      const newSlotRef = push(sRef(db!, `tiles/${coord}/claimableSlots`));
      updates[sPath(`tiles/${coord}/claimableSlots/${newSlotRef.key}`)] = slotsToAdd;
      updates[sPath(`tiles/${coord}/kickedPlayers/${playerId}`)] =
        { at: Date.now(), name: player.displayName } satisfies KickRecord;
    }
  }

  // Handle held mission claims — decision E. Pooled claims: a player may hold
  // several missions at once, so mirror the kick behavior for each.
  const heldMissionIds = Object.keys(player.activeMissions ?? {});
  for (const missionId of heldMissionIds) {
    const missionSnap = await get(sRef(db!, `missions/${missionId}`));
    if (!missionSnap.exists()) continue;
    const mission = missionSnap.val() as GMMission;

    // Remove from participants
    updates[sPath(`missions/${missionId}/participants/${playerId}`)] = null;
    updates[sPath(`missions/${missionId}/statusIncidents/${playerId}`)] = null;

    if (mission.state === 'forming') {
      // Check if this was the last participant; if so, reset firstJoinAt
      const remaining = Object.keys(mission.participants ?? {}).filter(id => id !== playerId);
      if (remaining.length === 0) {
        updates[sPath(`missions/${missionId}/firstJoinAt`)] = null;
      }
    } else if (mission.state === 'inprogress') {
      // Full kick: create claimable slot(s) + warning
      const participant = mission.participants?.[playerId];
      updates[sPath(`missions/${missionId}/kickedPlayers/${playerId}`)] =
        { at: Date.now(), name: player.displayName } satisfies KickRecord;
      if (mission.type === 'casino') {
        // Mirrors adminKickMissionParticipant: a casino seat reopens one card at a
        // time, each entry carrying its card (the only record of its gold value)
        // and its 1/lockedCount slice of the pot. Bundling them would force one
        // replacement to take the whole hand.
        const slots = (participant?.slots ?? []).filter(Boolean);
        const cards = (participant?.lockedCards ?? []).filter(Boolean);
        const owned = slots.filter(s => !s.claimed).length;
        const denom = participant?.lockedCount && participant.lockedCount > 0
          ? participant.lockedCount : owned;
        slots.forEach((slot, i) => {
          const fraction = slot.claimed
            ? (slot.claimedFraction ?? 0)
            : (denom > 0 ? 1 / denom : 0);
          const clean: AdvSlot = { ...slot };
          delete clean.claimed;
          delete clean.claimedFraction;
          delete clean.claimedFrom;
          delete clean.merc;   // hired by the player being reset; a claimant picks their own
          const claimRef = push(sRef(db!, `missions/${missionId}/claimableSlots`));
          updates[sPath(`missions/${missionId}/claimableSlots/${claimRef.key}`)] = {
            slots: [clean],
            ...(cards[i] ? { card: cards[i] } : {}),
            potFraction:    fraction,
            fromPlayerId:   playerId,
            fromPlayerName: participant?.playerName ?? '',
            createdAt:      Date.now(),
          } satisfies ClaimableEntry;
        });
      } else {
        const slotsToAdd: AdvSlot[] = participant?.slots?.length
          ? participant.slots.map(s => ({
              name: s.name, game: s.game,
              ...(s.bonusXP   ? { bonusXP:   s.bonusXP   } : {}),
              ...(s.bonusGold ? { bonusGold: s.bonusGold } : {}),
            }))
          : [{ name: '', game: '' }];
        const claimRef = push(sRef(db!, `missions/${missionId}/claimableSlots`));
        updates[sPath(`missions/${missionId}/claimableSlots/${claimRef.key}`)] = slotsToAdd;
      }

      const warnRef = push(sRef(db!, `players/${playerId}/warnings`));
      updates[sPath(`players/${playerId}/warnings/${warnRef.key}`)] = {
        timestamp: Date.now(),
        message: `Removed from ${mission.label} · Cohort ${mission.series} during player reset.`,
        auto: true,
      };
    }
  }

  updates[sPath(`players/${playerId}`)] = {
    ...player,
    xp:               0,
    gold:             0,
    inventory:        {},
    adventurers:      keptAdvs,
    xpHistory,
    feats:            {},
    activeMissions:   null,
    activeMission:    null,  // clear any legacy scalar too
    basicTrainingDone: false,
  };

  await update(ref(db!), updates);
}

// ── Mission wrappers (all writes go through Cloud Functions / admin SDK) ───────

function assertFunctions() {
  if (!functions || !firebaseReady) throw new Error('Firebase is not configured.');
}

// Callables take an optional seasonId; passing the current season (which may be
// a draft under alpha preview) keeps writes on the season the client is viewing.
// The server defaults to the active season when it's omitted.
// Give the signed-in player a record in the CURRENT season if they don't have
// one. A record is otherwise only minted at Discord sign-in, for whatever season
// was active then — so a restored session, a season cutover, or an admin/alpha
// previewing a draft would land in a season with no record and no gold.
// Idempotent and safe to call on every load / season switch.
export async function ensureSeasonPlayer(): Promise<{ created: boolean }> {
  assertFunctions();
  const res = await httpsCallable(functions!, 'ensureSeasonPlayer')({ seasonId: getCurrentSeason() });
  return res.data as { created: boolean };
}

export async function enlistInMission(missionId: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'enlistInMission')({ missionId, seasonId: getCurrentSeason() });
}

export async function standDownFromMission(missionId: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'standDownFromMission')({ missionId, seasonId: getCurrentSeason() });
}

export async function setMissionParticipantStatusNote(missionId: string, note: string | null): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'setMissionParticipantStatusNote')({ missionId, note, seasonId: getCurrentSeason() });
}

// Per-SLOT note (the seat-wide one above is a different thing). The server stamps
// `lastReported` in the same update; passing null clears the text but keeps that
// timestamp.
// `ownerId` is only passed by a MERC writing on the owner's slot; the server
// checks they are that slot's merc.
export async function setSlotStatusNote(missionId: string, slotIndex: number, note: string | null, ownerId?: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'setSlotStatusNote')({
    missionId, slotIndex, note, seasonId: getCurrentSeason(), ...(ownerId ? { ownerId } : {}),
  });
}

// ── Mercenaries ──────────────────────────────────────────────────────────────
// Which slot a merc is hired onto. Tile slots are addressed through the
// adventurer (whose owner the server reads off the tile); mission slots through
// the owner's seat. `slotIndex` is the index into `normalizeSlots(slots)`.
export type MercTarget =
  | { kind: 'mission'; missionId: string; ownerId: string; slotIndex: number }
  | { kind: 'tile';    coord: string;     advId: string;   slotIndex: number };

// Hire by Discord handle (the server resolves it), or pass null to remove. The
// server enforces the rules: the owner or admin may hire onto an empty slot; only
// the admin may replace or remove a merc.
// `confirm` is the admin hiring past the limits (mercHireBlockers); a player can't.
export async function setSlotMerc(target: MercTarget, handle: string | null, confirm = false): Promise<{ mercName?: string }> {
  assertFunctions();
  const res = await httpsCallable(functions!, 'setSlotMerc')({
    ...target, handle, seasonId: getCurrentSeason(), ...(confirm ? { confirm: true } : {}),
  });
  return (res.data ?? {}) as { mercName?: string };
}

// ── Official status reports ──────────────────────────────────────────────────

const worldBase = (kind: 'mission' | 'tile', id: string) =>
  kind === 'mission' ? `missions/${id}` : `tiles/${id}`;

/**
 * Per-slot check history for ONE world, for the Report tab's room peek.
 *
 * A one-shot read, not a subscription, and the path is TOP-LEVEL rather than
 * under `seasons/` — `subscribeToGame` streams that whole node to every player,
 * and this tree exists to serve a single admin page looking at one world at a
 * time. Admin-only by rule; a non-admin read rejects rather than returning {}.
 *
 * Returns `{}` when nothing has been sampled yet (a room younger than the first
 * tick, or one whose slots are all Done and no longer polled).
 */
export async function fetchRoomTelemetry(
  kind: 'mission' | 'tile', id: string, room: 1 | 2 = 1,
): Promise<SlotProgressSamples> {
  assertDb();
  const base = kind === 'mission'
    ? `roomTelemetry/${getCurrentSeason()}/missions/${id}`
    : `roomTelemetry/${getCurrentSeason()}/tiles/${id}/${room}`;
  const snap = await get(ref(db!, base));
  return snap.exists() ? (snap.val() as SlotProgressSamples) : {};
}

// Persist an official report and apply its side effects in one atomic update:
//   • +1 statusIncident for every UNEXCUSED player in a Problem world
//   • reset lastReportAt (= report.ts) on every Problem world that pinged someone
//   • store the report, then prune to the newest 10
// An excused player was cleared by the admin on evidence the trackers can't see,
// so they are charged nothing; a world where everyone was excused sent no ping at
// all and keeps its old timer, staying visible instead of going "Recently Reported".
export async function runOfficialStatusReport(report: OfficialReport): Promise<void> {
  assertDb();
  const updates: Record<string, unknown> = {};

  for (const w of report.problems) {
    if (!hasUnexcusedProblem(w)) continue;
    updates[sPath(`${worldBase(w.kind, w.id)}/lastReportAt`)] = report.ts;
    for (const p of w.players) {
      if (p.excused) continue;
      updates[sPath(`${worldBase(w.kind, w.id)}/statusIncidents/${p.playerId}`)] = increment(1);
    }
  }

  const key = push(sRef(db!, 'statusReports')).key!;
  updates[sPath(`statusReports/${key}`)] = report;
  await update(ref(db!), updates);

  await pruneStatusReports();
}

async function pruneStatusReports(): Promise<void> {
  const snap = await get(sRef(db!, 'statusReports'));
  if (!snap.exists()) return;
  const entries = Object.entries(snap.val() as Record<string, OfficialReport>)
    .sort((a, b) => b[1].ts - a[1].ts);
  const excess = entries.slice(10);
  if (!excess.length) return;
  const del: Record<string, unknown> = {};
  for (const [k] of excess) del[sPath(`statusReports/${k}`)] = null;
  await update(ref(db!), del);
}

// Mark a warning world handled on a stored report. Resets that world's timer to the
// report's ts — but never MOVES it backward (a newer report may already have reset it).
export async function markStatusWarningHandled(
  reportId: string, warnIndex: number, world: { kind: 'mission' | 'tile'; id: string }, reportTs: number,
): Promise<void> {
  assertDb();
  const updates: Record<string, unknown> = {
    [sPath(`statusReports/${reportId}/warnings/${warnIndex}/handled`)]:   true,
    [sPath(`statusReports/${reportId}/warnings/${warnIndex}/handledAt`)]: Date.now(),
  };
  const cur = await get(sRef(db!, `${worldBase(world.kind, world.id)}/lastReportAt`));
  const curVal = cur.exists() ? (cur.val() as number) : 0;
  if (reportTs > curVal) updates[sPath(`${worldBase(world.kind, world.id)}/lastReportAt`)] = reportTs;
  await update(ref(db!), updates);
}

// Excuse a player's problems on a stored report, after the fact — they explained
// themselves somewhere the trackers can't see (typically Discord). Marks the
// snapshot row (which drops them from the Problems copy block) and refunds the
// incident this report charged them on that world.
//
// The refund is read-then-write, NOT increment(-1): a player excused before the
// run was never charged, and a blind decrement would push their count negative
// and hide a later real incident from the ≥5 auto-warning.
export async function excuseStatusProblem(
  reportId: string, worldIndex: number, playerIndex: number,
  world: { kind: 'mission' | 'tile'; id: string }, playerId: string,
  reason: string, by?: string,
): Promise<void> {
  assertDb();
  const row = `statusReports/${reportId}/problems/${worldIndex}/players/${playerIndex}`;
  const updates: Record<string, unknown> = {
    [sPath(`${row}/excused`)]:   true,
    [sPath(`${row}/excusedAt`)]: Date.now(),
  };
  if (reason.trim()) updates[sPath(`${row}/excusedReason`)] = reason.trim();
  if (by)            updates[sPath(`${row}/excusedBy`)]     = by;

  const incPath = `${worldBase(world.kind, world.id)}/statusIncidents/${playerId}`;
  const cur = await get(sRef(db!, incPath));
  const n = cur.exists() ? Number(cur.val()) || 0 : 0;
  if (n > 0) updates[sPath(incPath)] = n - 1 > 0 ? n - 1 : null;

  await update(ref(db!), updates);
}

export async function adminSetParticipantSlots(missionId: string, playerId: string, slots: AdvSlot[]): Promise<void> {
  assertDb();
  await set(sRef(db!, `missions/${missionId}/participants/${playerId}/slots`), slots);
}

export async function adminUpdateParticipantSlotStatus(missionId: string, playerId: string, slotIndex: number, status: SlotStatus): Promise<void> {
  assertDb();
  await set(sRef(db!, `missions/${missionId}/participants/${playerId}/slots/${slotIndex}/status`), status);
}

// Adopts the slot name Archipelago actually generated for a `{NUMBER}` slot — the
// mission twin of adminUpdateAdvSlotName.
export async function adminUpdateParticipantSlotName(missionId: string, playerId: string, slotIndex: number, name: string): Promise<void> {
  assertDb();
  await set(sRef(db!, `missions/${missionId}/participants/${playerId}/slots/${slotIndex}/name`), name);
}

// Stamps a slot's Cheesetracker activity timestamps (ms epoch, or null to clear —
// the tracker had no value). Written for every synced slot, independent of status.
export async function adminUpdateParticipantSlotActivity(
  missionId: string, playerId: string, slotIndex: number,
  lastChecked: number | null, lastActivity: number | null,
): Promise<void> {
  assertDb();
  await update(sRef(db!, `missions/${missionId}/participants/${playerId}/slots/${slotIndex}`), {
    lastChecked, lastActivity,
  });
}

/**
 * Open the season's Finale table.
 *
 * A **client write**, like the other admin mission actions — `seedInitialMissions`
 * creates casino tables the same way, and `seasons/$seasonId` already grants
 * `.write` to `config/adminId`, so no callable (and no functions deploy ahead of
 * the frontend) is involved.
 *
 * The star snapshot is computed in the ADMIN'S BROWSER and passed in rather than
 * derived server-side. That is deliberate: `finaleStarTiers` sits on top of
 * `cardStats`, and mirroring both into `functions/` to run a one-shot computation
 * would double a large piece of pure logic for no benefit. More to the point, the
 * host reviews that exact table on the Stats tab before opening the finale — so
 * passing the reviewed snapshot means what they read is literally what gets
 * frozen, which recomputing could not guarantee.
 *
 * Refuses a second finale: it runs ONCE, and `findFinale` looks through history
 * too, so a settled one still blocks.
 */
export async function createFinaleTable(setup: FinaleSetup): Promise<string> {
  assertDb();
  const [live, past] = await Promise.all([
    get(sRef(db!, 'missions')),
    get(sRef(db!, 'missionsHistory')),
  ]);
  const existing = findFinale(
    live.val() as Record<string, GMMission> | undefined,
    past.val() as Record<string, GMMission> | undefined,
  );
  if (existing) throw new Error('This season already has a Finale table — it runs only once.');

  if (!(setup.closesAt > Date.now())) throw new Error('The closing time must be in the future.');
  if (Object.keys(setup.stars).length === 0) throw new Error('No star snapshot — nothing to price the cards with.');

  const r  = push(sRef(db!, 'missions'));
  const id = r.key!;
  await update(ref(db!), {
    // ⚠️ `finaleStars` is keyed by CARD NAME, and a third of the deck carries a `/`
    // — which RTDB rejects as a key, failing this whole update. The snapshot the
    // host reviewed stays raw (that is what `FinaleSetup.stars` is); it is keyed
    // for storage HERE, at the only place it is written. Read it back through
    // `starsFor`, never by indexing with a card name.
    [sPath(`missions/${id}`)]: {
      ...freshFinaleTable(setup, Date.now()),
      finaleStars: finaleStarsToWire(setup.stars),
      id,
    },
  });
  return id;
}

export async function adminSetMissionLink(missionId: string, link: string): Promise<void> {
  assertDb();
  // `linkedAt` is the Elapsed clock's origin. Stamp it the first time a link goes
  // up (later edits to the same room must not reset it) and clear it when the link
  // is removed, so re-adding a link starts a fresh clock.
  const updates: Record<string, unknown> = { link: link || null };
  if (!link) {
    updates.linkedAt = null;
  } else {
    const prev = await get(sRef(db!, `missions/${missionId}/linkedAt`));
    if (!prev.exists()) updates.linkedAt = Date.now();
  }
  await update(sRef(db!, `missions/${missionId}`), updates);
}

export async function adminSetMissionRoomSettings(missionId: string, release: TriState, collect: TriState, hint: number): Promise<void> {
  assertDb();
  await update(sRef(db!, `missions/${missionId}`), { release, collect, hint });
}

export async function adminKickMissionParticipant(missionId: string, playerId: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminKickMissionParticipant')({ missionId, playerId, seasonId: getCurrentSeason() });
}

/** One player's uploaded config, as the host's download callables return it. */
export interface PlayerYaml { uid: string; playerName: string; text: string }

// Admin: fetch a casino mission's uploaded Slot-Fill YAMLs (via the Admin SDK,
// which bypasses the owner-only Storage rules). For host verification / AP room
// generation. Works for live or settled missions.
export async function adminGetCasinoYamls(missionId: string): Promise<PlayerYaml[]> {
  assertFunctions();
  const res = await httpsCallable<{ missionId: string; seasonId: string }, { yamls: PlayerYaml[] }>(
    functions!, 'adminGetCasinoYamls',
  )({ missionId, seasonId: getCurrentSeason() });
  return res.data.yamls;
}

// Admin: deny a casino seat's uploaded config — invalidates the stored YAML and
// flags the seat so the player is prompted to resubmit (forming or in-progress).
export async function adminDenyCasinoYaml(missionId: string, playerId: string, reason?: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminDenyCasinoYaml')({ missionId, playerId, reason: reason ?? null, seasonId: getCurrentSeason() });
}

// ── The same three for CHALLENGES (map plan §0.5.4) ───────────────────────────
// Mirrors the casino pair above, through callables that share their Storage half
// (functions/src/yamlStore.ts). A challenge's list can include a player no longer
// on the tile: a kick RETAINS the config (§0.5.8), where the casino deletes it.

/** Admin: every config uploaded for one challenge, for the host to verify and generate from. */
export async function adminGetChallengeYamls(coord: string): Promise<PlayerYaml[]> {
  assertFunctions();
  const res = await httpsCallable<{ coord: string; seasonId: string }, { yamls: PlayerYaml[] }>(
    functions!, 'adminGetChallengeYamls',
  )({ coord, seasonId: getCurrentSeason() });
  return res.data.yamls;
}

/** Admin: deny one player's challenge config — deletes the file and flags them to resubmit. */
export async function adminDenyChallengeYaml(coord: string, playerId: string, reason?: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminDenyChallengeYaml')({ coord, playerId, reason: reason ?? null, seasonId: getCurrentSeason() });
}

/**
 * Player: replace your config and redeclare your slots on a challenge — freely
 * while it is filling, and once it is under way only after a deny. Upload the
 * file FIRST (`uploadYaml`): the server verifies the object exists, as the join does.
 */
export async function resubmitChallengeYaml(
  coord: string,
  slots: { name: string; game: string; details?: string }[],
): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'resubmitChallengeYaml')({ coord, slots, seasonId: getCurrentSeason() });
}

// Admin: strike one committed card + its slot from a casino seat. Goes through a
// callable rather than `adminSetParticipantSlots` because a casino seat is three
// fields that must move together — slots, the index-aligned lockedCards, and the
// stored goldSwing that settlement pays. Editing slots alone leaves the seat
// over-paying and mis-maps games to cards on the player's next resubmit.
/**
 * Remove ONE committed card from a casino seat. `mode` decides where the removed
 * slot's share of the pot goes, which is the whole difference between the two:
 *
 *   'void' — the slot is dead, nobody can take it over, and its pot weight is
 *            released back to the table (every remaining seat's share goes up).
 *            No warning: the card was unplayable, not abandoned.
 *   'kick' — the Archipelago slot survives and reopens as a claimable slot with
 *            its card and pot fraction attached, reserved for whoever takes it.
 *            Punitive, so it also writes a PlayerWarning.
 */
export async function adminRemoveCasinoSlot(
  missionId: string, playerId: string, slotIndex: number, mode: 'void' | 'kick' = 'void',
): Promise<{ goldSwing: number; remaining: number }> {
  assertFunctions();
  const res = await httpsCallable<object, { ok: boolean; goldSwing: number; remaining: number }>(
    functions!, 'adminRemoveCasinoSlot',
  )({ missionId, playerId, slotIndex, mode, seasonId: getCurrentSeason() });
  return { goldSwing: res.data.goldSwing, remaining: res.data.remaining };
}

/**
 * Remove a WHOLE casino seat without reopening any of it — the no-fault twin of
 * kicking the player. Every card dies, all of the seat's pot weight returns to the
 * table, and no warning is recorded. Use `adminKickMissionParticipant` instead when
 * the slots are still playable and should go to replacements.
 */
export async function adminVoidCasinoSeat(
  missionId: string, playerId: string,
): Promise<{ released: number }> {
  assertFunctions();
  const res = await httpsCallable<object, { ok: boolean; released: number }>(
    functions!, 'adminVoidCasinoSeat',
  )({ missionId, playerId, seasonId: getCurrentSeason() });
  return { released: res.data.released };
}

/**
 * Withdraw an unclaimed claimable slot. The reserved pot weight it was holding is
 * released back to the table, so this converts a kick nobody took up into a void
 * rather than leaving that share permanently unpaid.
 */
export async function adminReleaseClaimableSlot(missionId: string, slotKey: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminReleaseClaimableSlot')({
    missionId, slotKey, seasonId: getCurrentSeason(),
  });
}

export async function claimMissionSlot(missionId: string, slotKey: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'claimMissionSlot')({ missionId, slotKey, seasonId: getCurrentSeason() });
}

export async function adminForceDeploy(missionId: string): Promise<void> {
  assertFunctions();
  await httpsCallable(functions!, 'adminForceDeploy')({ missionId, seasonId: getCurrentSeason() });
}

// What a profile audit rebuilt. `handsPlayed` is the casino counter — the
// season's shell decides which of it / `missions` is the meaningful one.
export interface ProfileSyncResult {
  tileCount:    number;
  missionCount: number;
  handsPlayed:  number;
  gameCount:    number;
}

// Toast text for an audit. Lists only the counters that actually have a value,
// so a casino season reads "3 hands, 9 games" rather than padding the line with
// the tiles/missions it structurally never has.
export function profileSyncSummary(r: ProfileSyncResult): string {
  const parts: string[] = [];
  const add = (n: number, one: string, many: string) => {
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(r.tileCount,    'tile',    'tiles');
  add(r.missionCount, 'mission', 'missions');
  add(r.handsPlayed,  'hand',    'hands');
  add(r.gameCount,    'game',    'games');
  return parts.length > 0 ? parts.join(', ') : 'nothing to record';
}

export async function syncPlayerProfile(
  targetUid?: string,
): Promise<ProfileSyncResult> {
  assertFunctions();
  const fn = httpsCallable<{ targetUid?: string; seasonId?: string }, ProfileSyncResult>(
    functions!, 'syncPlayerProfile',
  );
  const result = await fn({ targetUid, seasonId: getCurrentSeason() });
  return result.data;
}

// The archived copy a mission settles into. For casino tables it stamps each
// seat's `potShare` and `net`, which the Settled ledger reads back: the pot split
// awards its remainder to a randomly chosen seat, so nothing downstream can
// re-derive who got it. Non-casino missions archive unchanged apart from the
// settle stamp. `completedAt` is the only record of WHEN a table settled — the
// deploy clock can be days earlier — and it is what the casino profile's history
// dates each row by.
function archivedMission(
  mission: GMMission,
  potShares: Map<string, number>,
  now: number,
  mercOut: Map<string, number> = new Map(),
  mercPayouts: Record<string, MercPayout> = {},
): GMMission {
  const settled: GMMission = { ...mission, state: 'complete', completedAt: now };
  if (Object.keys(mercPayouts).length) settled.mercPayouts = mercPayouts;
  // Room-pace samples are live telemetry for the status report, not part of the
  // settled record — a fortnight of them per table would sit in history forever
  // answering a question nobody asks of a finished room.
  delete settled.roomProgress;
  if (mission.type !== 'casino') return settled;

  const participants: Record<string, GMParticipant> = {};
  for (const [pid, p] of Object.entries(mission.participants ?? {})) {
    const potShare = potShares.get(pid) ?? 0;
    const given    = mercOut.get(pid) ?? 0;
    participants[pid] = {
      ...p,
      potShare,
      ...(given ? { mercOut: given } : {}),
      net: (p.goldSwing ?? 0) - given + potShare - casinoSeatPaid(mission, pid),
    };
  }
  return { ...settled, participants };
}

// Completes a mission: awards XP/GP (with feat bonuses), writes CompletedChallenge
// records, archives to missionsHistory, and clears participants' held claims.
// Returns { warned, blockers } without acting when gating applies and confirmed
// is not true — caller shows the confirmation dialog then re-calls. The gate is
// `missionSettleBlockers`, the same Goaled/Done rule as the board's "ready to
// settle" hint, so the dialog and the badge can never disagree.
export async function completeMission(
  mission: GMMission,
  players: Record<string, Player>,
  // The active season's shell decides whether XP is a live reward. A casino-only
  // season (S1.5) is gold-only — XP is inert, so no mission awards it. A map
  // season (S2) awards XP for every mission, casino ones included. Keyed on the
  // shell (not on the player's `xp` field) so it stays correct even if casino
  // records later carry a uniform `xp: 0`, per the season-architecture plan.
  shell: 'map' | 'casino',
  confirmed?: boolean,
): Promise<{ warned?: boolean; blockers?: SettleBlockers }> {
  assertDb();

  const blockers = missionSettleBlockers(mission);
  if (blockers.total > 0 && !confirmed) {
    return { warned: true, blockers };
  }

  const ownerIds = Object.keys(mission.participants ?? {});
  const now      = Date.now();
  const label    = missionDisplayLabel(mission);
  const updates: Record<string, unknown> = {};

  // For casino missions, pre-compute each recipient's weighted pot share. Weights
  // are in seat units (see casinoTableSettlement): a full hand is one unit, voids
  // release their fraction back to the table, kicks reserve theirs for a claimant,
  // and a merced slot moves the merc's share of its weight to the merc. Gold comes from goldSwing
  // (card values) + that share; no feat multiplier on gambling winnings.
  let potShares = new Map<string, number>();
  let mercPot   = new Map<string, number>();
  if (mission.type === 'casino') {
    ({ seat: potShares, merc: mercPot } = casinoTableSettlement(mission));
  }

  // Every player write below is an ABSOLUTE value, and one player can be owed from
  // several directions at once — their own seat, plus a slot they merc on someone
  // else's. So awards are accumulated first and written once per player.
  const awards = new Map<string, { xp: number; gold: number }>();
  const credit = (pid: string, xp: number, gold: number) => {
    const a = awards.get(pid) ?? { xp: 0, gold: 0 };
    a.xp += xp; a.gold += gold;
    awards.set(pid, a);
  };
  const mercIn: MercCuts = new Map();
  const mercOut          = new Map<string, number>();

  for (const [pid, participant] of Object.entries(mission.participants ?? {})) {
    const player = players[pid];
    if (!player) continue;

    const isCasino = mission.type === 'casino';

    // The claim may already have been reclaimed early (slots done); clearing the
    // specific key is idempotent either way.
    updates[sPath(`players/${pid}/activeMissions/${mission.id}`)] = null;

    // A folded / never-played casino seat wins nothing — just free its claim.
    // Someone who only ever CLAIMED a vacated slot has no `played` flag of their
    // own but is still owed the slot's card value and its fraction of the pot, so
    // they must not be swept up by this.
    if (isCasino && !participant.played && claimedWeight(participant) <= 0) continue;

    // Feat bonuses (mentor/treasurer) — same calculation as tile rewards. They
    // apply to a mission's fixed XP/GP reward, NOT to casino winnings (card
    // values + pot are never feat-multiplied).
    const otherIds = ownerIds.filter(id => id !== pid);
    const isMentor    = Object.values(player.feats ?? {}).includes('mentor');
    const isTreasurer = Object.values(player.feats ?? {}).includes('treasurer');
    const otherMentors    = otherIds.filter(id => Object.values(players[id]?.feats ?? {}).includes('mentor')).length;
    const otherTreasurers = otherIds.filter(id => Object.values(players[id]?.feats ?? {}).includes('treasurer')).length;
    const xpMultiplier   = 1 + otherMentors    * 0.05 + (isMentor    ? otherIds.length * 0.01 : 0);
    const goldMultiplier = 1 + otherTreasurers * 0.10 + (isTreasurer ? otherIds.length * 0.03 : 0);

    // Gold source differs by mission kind; XP is the (possibly gambit-raised)
    // mission floor for both. For casino, gold = card values + pot share.
    let earnedXP:   number;
    let earnedGold: number;
    let cuts:       MercCuts;
    if (isCasino) {
      earnedXP   = Math.round((mission.xp ?? 0) * xpMultiplier);
      earnedGold = (participant.goldSwing ?? 0) + (potShares.get(pid) ?? 0);
      // The pot share above already excludes the merced weight; this takes the
      // merc's cut of each merced card (and of an even share of the XP).
      cuts = casinoMercCuts(participant, earnedXP);
    } else {
      earnedXP   = Math.round(mission.xp * xpMultiplier);
      earnedGold = Math.round(mission.gp * goldMultiplier);
      cuts = flatMercCuts(earnedXP, earnedGold, participant.slots ?? [], pid);
      for (const slot of participant.slots ?? []) {
        earnedXP   += slot?.bonusXP   ?? 0;
        earnedGold += slot?.bonusGold ?? 0;
      }
    }
    const out = mercTotals(cuts);
    credit(pid, earnedXP - out.xp, earnedGold - out.gold);
    if (out.gold > 0) mercOut.set(pid, out.gold);
    mergeMercCuts(mercIn, cuts);

    // Casino Coat earn path: mark this game type completed; grant the Coat once the
    // player has completed a table of at least COAT_TYPES_REQUIRED of the five
    // types (the four rotation games plus the finale). Works in either season —
    // the tracking is the same.
    //
    // ⚠️ `COAT_TABLE_TYPES`, never `CASINO_GAME_ORDER`: the latter is the respawn
    // rotation and excludes the finale by design.
    //
    // Gated on `played`: the Coat is earned by SITTING a table of each game, and a
    // pure claimant never played the game at all — they took over an abandoned slot
    // without anteing, being dealt to, or locking a hand. Crediting them would let
    // four claims buy the Coat without ever playing a hand. (Mercs never reach this
    // loop at all — they are not participants.)
    if (isCasino && mission.casinoGame && participant.played) {
      updates[sPath(`players/${pid}/casinoGamesCompleted/${mission.casinoGame}`)] = true;
      const completed  = { ...(player.casinoGamesCompleted ?? {}), [mission.casinoGame]: true };
      const typesDone = COAT_TABLE_TYPES.filter(g => completed[g]).length;
      const hasCoat   = (player.inventory?.['coat_of_many_colors'] ?? 0) > 0;
      if (typesDone >= COAT_TYPES_REQUIRED && !hasCoat) {
        updates[sPath(`players/${pid}/inventory/coat_of_many_colors`)] = 1;
      }
    }

    if (mission.type === 'basic') {
      updates[sPath(`players/${pid}/basicTrainingDone`)] = true;
    }
  }

  // Mercs: their cut of each slot they helped on, plus (casino) the pot weight that
  // rode on those halves. A merc owns no seat and holds no claim, so there is no
  // claim to free and no Coat or Basic Training credit — just the payout.
  const mercPayouts: Record<string, MercPayout> = {};
  for (const [mid, c] of mercIn) {
    if (!players[mid]) continue;
    const gold = c.gold + (mercPot.get(mid) ?? 0);
    const xp   = shell !== 'casino' ? c.xp : 0;
    credit(mid, xp, gold);
    mercPayouts[mid] = { playerName: players[mid].displayName ?? c.playerName, xp, gold, slots: c.slots };
  }

  for (const [pid, award] of awards) {
    const player = players[pid];
    if (!player) continue;

    updates[sPath(`players/${pid}/gold`)] = (player.gold ?? 0) + award.gold;

    // XP, level-grants and completion history are only written in a season that
    // awards XP (map). A casino-only season (S1.5) is gold-only — XP is inert
    // (gambit XP is paid as gold) and its players carry no adventurers, so this
    // whole block is skipped. In a MAP season (S2), casino participants DO earn
    // XP from their gambit-raised floor and can level up, like any other mission.
    if (shell !== 'casino') {
      const baseXp        = player.xp ?? 0;
      const prevLevel     = calcLevel(baseXp);
      const newXp         = baseXp + award.xp;
      const newLevel      = calcLevel(newXp);
      const updatedPlayer = checkAndGrantAdventurers(player, prevLevel, newLevel);

      updates[sPath(`players/${pid}/xp`)]         = newXp;
      updates[sPath(`players/${pid}/adventurers`)] = updatedPlayer.adventurers;

      const entryKey = push(sRef(db!, `players/${pid}/completedChallenges`)).key!;
      updates[sPath(`players/${pid}/completedChallenges/${entryKey}`)] = {
        coord:       'D3',
        name:        pid in (mission.participants ?? {}) ? label : `${label} (merc)`,
        xpAwarded:   award.xp,
        goldAwarded: award.gold,
        completedAt: now,
      };
    }
  }

  updates[sPath(`missionsHistory/${mission.id}`)] = archivedMission(mission, potShares, now, mercOut, mercPayouts);
  updates[sPath(`missions/${mission.id}`)]         = null;

  await update(ref(db!), updates);
  await logActivity('mission_complete', `${label} has completed.`, '⚜');

  return {};
}

// ── Keymaster's Keep ──────────────────────────────────────────────────────────

export async function kmkImportList(
  name: string,
  rows: { area: string; trial: string; desc: string }[],
): Promise<string> {
  assertDb();
  const d = db!;
  const listId = push(ref(d, 'kmkEvents')).key!;

  // Group rows by area in first-appearance order
  const areaMap = new Map<string, { trial: string; desc: string }[]>();
  for (const row of rows) {
    if (!areaMap.has(row.area)) areaMap.set(row.area, []);
    areaMap.get(row.area)!.push({ trial: row.trial, desc: row.desc });
  }

  const areas: Record<string, unknown> = {};
  let areaOrder = 0;
  for (const [areaName, taskRows] of areaMap) {
    const areaId = push(ref(d, `kmkEvents/${listId}/areas`)).key!;
    const tasks: Record<string, unknown> = {};
    let taskOrder = 0;
    for (const row of taskRows) {
      const taskId = push(ref(d, `kmkEvents/${listId}/areas/${areaId}/tasks`)).key!;
      tasks[taskId] = { trial: row.trial, desc: row.desc, order: taskOrder++, status: 'Incomplete' };
    }
    areas[areaId] = { name: areaName, order: areaOrder++, locked: true, tasks };
  }

  await set(ref(d, `kmkEvents/${listId}`), { name, createdAt: Date.now(), active: false, areas });
  return listId;
}

// Show/hide a list on the player Trial Board.
//
// KMK is GLOBAL — not season-scoped — and its events may be unrelated to any
// RPelago season. Lists come and go and SEVERAL may be active at once, so
// activation is a flag on each list rather than a single pointer. (This replaces
// the old game/meta/kmkActiveListId.)
export async function kmkSetListActive(listId: string, active: boolean): Promise<void> {
  assertDb();
  await set(ref(db!, `kmkEvents/${listId}/active`), active);
}

export async function kmkSetAreaLocked(listId: string, areaId: string, locked: boolean): Promise<void> {
  assertDb();
  await set(ref(db!, `kmkEvents/${listId}/areas/${areaId}/locked`), locked);
}

// Admin status override. Setting 'Incomplete' is a penalty-free kick: player fields are cleared.
export async function kmkAdminSetTaskStatus(
  listId: string,
  areaId: string,
  taskId: string,
  status: KmkStatus,
): Promise<void> {
  assertDb();
  const updates: Record<string, unknown> = { status };
  if (status === 'Incomplete') {
    updates.playerId  = null;
    updates.playerName = null;
    updates.claimedAt  = null;
  }
  await update(ref(db!, `kmkEvents/${listId}/areas/${areaId}/tasks/${taskId}`), updates);
}

// Admin override for the player name shown on a claimed task.
export async function kmkAdminEditTaskPlayer(
  listId: string,
  areaId: string,
  taskId: string,
  playerId: string,
  playerName: string,
): Promise<void> {
  assertDb();
  await update(ref(db!, `kmkEvents/${listId}/areas/${areaId}/tasks/${taskId}`), { playerId, playerName });
}

// Deletes an event list. Caller is responsible for ensuring it is not the active list.
export async function kmkDeleteList(listId: string): Promise<void> {
  assertDb();
  await remove(ref(db!, `kmkEvents/${listId}`));
}

// Claim a trial via Cloud Function (Incomplete → Pending). Rejects disabled players and locked areas.
export async function kmkClaimTrial(listId: string, areaId: string, taskId: string): Promise<void> {
  if (!functions) throw new Error('Firebase is not configured.');
  const fn = httpsCallable(functions, 'kmkClaimTrial');
  await fn({ listId, areaId, taskId });
}

// Player self-service: Pending → Verifying (submit for admin review).
export async function kmkMarkDone(listId: string, areaId: string, taskId: string): Promise<void> {
  assertDb();
  await update(ref(db!, `kmkEvents/${listId}/areas/${areaId}/tasks/${taskId}`), { status: 'Verifying' });
}

// Player self-service: Verifying → Pending (pull back submission).
export async function kmkResume(listId: string, areaId: string, taskId: string): Promise<void> {
  assertDb();
  await update(ref(db!, `kmkEvents/${listId}/areas/${areaId}/tasks/${taskId}`), { status: 'Pending' });
}

// Player self-service: Pending | Verifying → Incomplete (return trial to pool).
export async function kmkAbandon(listId: string, areaId: string, taskId: string): Promise<void> {
  assertDb();
  await update(ref(db!, `kmkEvents/${listId}/areas/${areaId}/tasks/${taskId}`), {
    status: 'Incomplete',
    playerId: null,
    playerName: null,
    claimedAt: null,
  });
}

// Checks how many adventurers a player should have at their current level and
// grants any that are missing. Returns the number of adventurers granted.
export async function grantMissingAdventurers(playerId: string, player: Player): Promise<number> {
  assertDb();
  const level         = calcLevel(player.xp);
  const expectedCount = adventurerCountForLevel(level);
  const currentCount  = Object.keys(player.adventurers ?? {}).length;
  const toAdd         = expectedCount - currentCount;
  if (toAdd <= 0) return 0;

  const updates: Record<string, unknown> = {};
  const existing = { ...player.adventurers };
  for (let i = 0; i < toAdd; i++) {
    const usedClasses = Object.values(existing).map(a => a.cls);
    const cls = randomAdvClass(usedClasses) as AdvClass;
    const { firstName, lastName } = randomAdvName();
    const id = `${playerId}-adv-${Date.now()}-${i}`;
    existing[id] = { id, firstName, lastName, cls, busy: false, busyTile: null };
    updates[sPath(`players/${playerId}/adventurers/${id}`)] = existing[id];
  }

  await update(ref(db!), updates);
  return toAdd;
}
