// ── Re-declaring a challenge's slots on a config resubmit ─────────────────────
//
// Pure, so tests/lib can pin it without a Firebase runtime. Used by
// `resubmitChallengeYaml` (challengeYaml.ts).
//
// A resubmit replaces the player's whole declaration — a host deny often means
// "that game can't be in this room", so the player must be free to change which
// games they bring, not just re-attach a file. That makes the old slots and the
// new ones two lists with no stable identity between them, so they are paired BY
// INDEX, and two things decide what survives:
//
//   · A slot that comes back UNCHANGED (same name, same game, same position) is
//     kept wholesale — status, timers, notes and all. Its `details` is replaced
//     only if the resubmit SENDS one: the player's form has no details field, so an
//     absent value means "not mentioned", never "erase what the host typed".
//     A settings-only resubmit therefore loses nothing, which is the casino's
//     config-only path exactly (it re-stamps game/name onto the existing slots).
//   · A slot that CHANGED is a new game, so its status, timers and notes no longer
//     describe anything and are dropped — the casino's card re-pick does the same.
//     What it does keep is what the HOST or the merc system put there, which is
//     about the position rather than the game: a hired merc, and any admin
//     `bonusXP` / `bonusGold`.
//
// `room` belongs to the SEAT, not to either: on a bifurcated tile every slot of an
// adventurer carries their room, because a kick copies slots (not the seat) into
// `claimableSlots`, and an unstamped slot reads as Room 1. So it is stamped on every
// slot here, added ones included, as `adminSetAdventurerSlots` does.
//
// Mercs make two shapes refusable rather than silently lossy, mirroring the rules
// that pin a merc against its owner (database.rules.json) and `mercHireBlockers`:
//   · `dropsMerc` — the new list is too short to keep a merced position. An owner
//     who could shed their merc could hire help early and boot it before settle.
//   · `allMerced` — every slot would end up merced, which `allSlots` forbids.
// The host can always rearrange either by hand, so the refusal tells the player
// to ask rather than doing something irreversible on their behalf.

export interface ResubmitSlot {
  name:     string;
  game:     string;
  details?: string;
  [k: string]: unknown;
}

export type ResubmitRefusal = 'claimed' | 'dropsMerc' | 'allMerced';

export type ResubmitMerge =
  | { ok: true; slots: ResubmitSlot[] }
  | { ok: false; refusal: ResubmitRefusal };

/** Fields that belong to the POSITION, not the game, and so survive a changed slot. */
const POSITION_FIELDS = ['merc', 'bonusXP', 'bonusGold'] as const;

export function mergeResubmittedSlots(
  prev: ResubmitSlot[],
  next: ReadonlyArray<{ name: string; game: string; details?: string }>,
  /** The adventurer's room on a bifurcated tile; absent before the split and elsewhere. */
  room?: 1 | 2,
): ResubmitMerge {
  // A claimed slot is a live world adopted off someone else's seat. Its owner never
  // submitted a config for it and cannot redeclare it — there is no config to
  // replace. (A tile adventurer is either wholly claimed or wholly joined, but the
  // test is per slot so a mixed record can never slip through.)
  if (prev.some(s => s?.claimed === true)) return { ok: false, refusal: 'claimed' };

  if (prev.some((s, i) => s?.merc != null && i >= next.length)) {
    return { ok: false, refusal: 'dropsMerc' };
  }

  const inRoom = room ? { room } : {};
  const slots = next.map((n, i): ResubmitSlot => {
    const old = prev[i];
    if (old && old.name === n.name && old.game === n.game) {
      return { ...old, ...(n.details ? { details: n.details } : {}), ...inRoom };
    }
    const fresh: ResubmitSlot = { name: n.name, game: n.game, ...(n.details ? { details: n.details } : {}), ...inRoom };
    if (old) for (const k of POSITION_FIELDS) if (old[k] != null) fresh[k] = old[k];
    return fresh;
  });

  if (slots.length > 0 && slots.every(s => s.merc != null)) return { ok: false, refusal: 'allMerced' };
  return { ok: true, slots };
}

/** Player-facing wording for each refusal. */
export const RESUBMIT_REFUSAL_TEXT: Record<ResubmitRefusal, string> = {
  claimed:   'You took this slot over from another player, so there is no config of yours to replace.',
  dropsMerc: 'That would remove a slot someone is mercing for you. Keep at least as many games, or ask the host to rearrange them.',
  allMerced: 'Every one of your games would be mercing out. Keep one for yourself, or ask the host to rearrange them.',
};
