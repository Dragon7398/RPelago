import type { AdvSlot, CasinoGame, ClaimableEntry, GMMission, SlotStatus, TileAdventurer } from '../types';
import { FREE_COMPLETED_STATUSES } from './constants';
import { isFinale } from './casinoData';

export function normalizeSlots(raw: AdvSlot[] | Record<string, AdvSlot> | undefined): AdvSlot[] {
  if (!raw) return [];
  // Firebase may return a dense array or an object with numeric keys
  return Array.isArray(raw) ? raw : Object.values(raw);
}

// ── Claimable entries ─────────────────────────────────────────────────────────
// Mission claimable slots exist in two shapes: the legacy/non-casino bare
// AdvSlot[] and the casino ClaimableEntry, which additionally carries the card
// (its gold value lives nowhere else once the seat is gone) and the pot fraction
// the slot is worth. Everything that reads them goes through this, so a table
// kicked before the shape change still renders and still claims.
export function normalizeClaimEntry(raw: AdvSlot[] | ClaimableEntry | undefined): ClaimableEntry {
  if (!raw) return { slots: [] };
  if (Array.isArray(raw)) return { slots: normalizeSlots(raw) };
  return {
    ...raw,
    slots: normalizeSlots(raw.slots as AdvSlot[] | Record<string, AdvSlot> | undefined),
  };
}

/** A mission's claimable slots as [key, entry] pairs, in a single normalized shape. */
export function claimEntries(m: GMMission): [string, ClaimableEntry][] {
  return Object.entries(m.claimableSlots ?? {}).map(([k, v]) => [k, normalizeClaimEntry(v)]);
}

/** How many open spots a table is advertising — drives the landing/board badges. */
export function claimableCount(m: GMMission): number {
  return Object.keys(m.claimableSlots ?? {}).length;
}

export function slotsFromEntry(entry: TileAdventurer): AdvSlot[] {
  return normalizeSlots(entry.slots as AdvSlot[] | Record<string, AdvSlot> | undefined);
}

/**
 * Nothing left for the host to chase: every check found AND goaled. Drives what a
 * locked admin slot list hides. Deliberately narrower than both the settle rule
 * (`goaled` in missionLogic) and the claim-release set below: a Goaled slot may
 * still owe checks, and a 100% slot still owes its goal.
 */
export function isSlotDone(slot: { status?: SlotStatus }): boolean {
  return slot.status === 'Done';
}

/**
 * Key for one Archipelago slot name under `roomTelemetry/…/{ts}/{key}`.
 *
 * RTDB forbids `.` `#` `$` `[` `]` `/` in a key and `encodeURIComponent` escapes
 * every one of those EXCEPT the dot — the gap that cost a season's worth of
 * profile writes (see `gameKey` in functions/src/profileKeys.ts). Slot names come
 * straight off the tracker, so "Dr. Mario" is a real possibility.
 *
 * Encode-only, never decoded: to read a slot's history the caller re-encodes the
 * `slot.name` it already holds, so only the forward direction has to agree with
 * the server. A name whose key matches nothing simply has no history — which is
 * the correct answer for an unresolved `{NUMBER}` slot, whose stored name is not
 * the one the room generated.
 *
 * ⚠️ MIRRORED in `apSlotKey` in functions/src/profileKeys.ts (the only writer).
 * A change to one is a change to both.
 */
export function apSlotKey(name: string): string {
  return encodeURIComponent(name).replace(/\./g, '%2E');
}

// ── Slot-completion core (shared by Challenges and Missions) ────────────────────
// A slot is "free" once its status is terminal (100%/Goaled/Done). Both the tile
// adventurer-release and the mission claim-reclaim key off this single predicate.

/**
 * True when a claimant's slots are all free — i.e. the claim (adventurer on a
 * tile, or guildmaster on a mission) can be released early. Empty/absent slots
 * are NOT free (nothing has been played yet), matching the tile/mission counters.
 */
export function slotsAllFree(slots?: { status?: SlotStatus }[]): boolean {
  const list = slots ?? [];
  if (list.length === 0) return false;
  return list.every(s => s.status != null && FREE_COMPLETED_STATUSES.has(s.status));
}

/**
 * Count claimants (tile adventurers or mission participants) that still have at
 * least one unfinished slot. A claimant with no slots counts as unfinished only
 * when `emptyCountsUnfinished` is set — missions treat a slotless participant as
 * unfinished (they haven't locked a hand), tiles skip them.
 */
export function countUnfinishedSets(
  sets: { slots?: AdvSlot[] }[],
  emptyCountsUnfinished: boolean,
): number {
  let count = 0;
  for (const s of sets) {
    const slots = normalizeSlots(s.slots as AdvSlot[] | Record<string, AdvSlot> | undefined);
    if (slots.length === 0) {
      if (emptyCountsUnfinished) count++;
      continue;
    }
    if (!slotsAllFree(slots)) count++;
  }
  return count;
}

// ── Who may claim an open slot ────────────────────────────────────────────────
//
// Two players are barred from taking a kicked slot, on every world type:
//   kicked     — they were kicked off THIS world; it's the game they abandoned.
//   restricted — a claim is extra capacity, and restriction exists precisely to
//                stop that player getting overextended again.
// Enforced server-side for missions (`claimMissionSlot`) and by the database rules
// for tiles (a tile claim is a client write). This is what the UI reads to say why.
//
// THE FINALE LIFTS THE RESTRICTED BAR, and only that one. It is the celebration
// nobody is excluded from, and a player willing to finish an abandoned 5★ card is
// doing the room a favour — restriction exists to stop a player overextending, and
// the finale is free, consumes no claim and runs to the end of the season, so there
// is no extension to curb. The one-per-player cap still applies to them like
// everyone else (`claimMissionSlot`'s `claimedWeight(seat) > 0`).
//
// ⚠️ The KICKED bar still stands on a finale. A player who abandoned a card may not
// claim that card back, which is a different question from capacity, so the
// carve-out sits BELOW the kicked check and not above it.

export type ClaimRefusal = 'kicked' | 'restricted';

export const CLAIM_REFUSAL_TEXT: Readonly<Record<ClaimRefusal, string>> = {
  kicked:     'You were removed from this world, so you can’t claim its open slots.',
  restricted: 'Your account is restricted, so you can’t claim open slots right now.',
};

export function claimRefusal(
  world: { kickedPlayers?: Record<string, unknown>; casinoGame?: CasinoGame } | null | undefined,
  player: { id?: string; restricted?: boolean | null } | null | undefined,
): ClaimRefusal | null {
  if (!player?.id) return null;
  if (world?.kickedPlayers?.[player.id]) return 'kicked';
  // Order matters: see the ⚠️ above. A tile has no `casinoGame`, so `isFinale`
  // is false for every tile without needing a world-type test here.
  if (isFinale(world))                   return null;
  if (player.restricted === true)        return 'restricted';
  return null;
}
