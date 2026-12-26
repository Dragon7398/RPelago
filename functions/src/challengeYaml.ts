import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getDatabase } from 'firebase-admin/database';
import { sp, resolveWriteSeason, requireAdmin } from './seasonPaths';
import { yamlPath, yamlDir } from './yamlPaths';
import { readYamlFiles, deleteYamlObject, yamlDenyUpdates, yamlDenyClears } from './yamlStore';
import { cleanSlots, assertSlotsValid, assertYamlAttached } from './challengeJoin';
import { mergeResubmittedSlots, RESUBMIT_REFUSAL_TEXT, type ResubmitSlot } from './resubmitSlots';
import type { TraitEntryLike } from './traits';

// ── The host's config workflow for CHALLENGES (map plan §0.5.4) ───────────────
//
// The challenge half of what the casino already has — download, deny, resubmit —
// and deliberately the same shape, so a host reviewing a tile and a host reviewing
// a table do the same thing:
//
//   adminGetChallengeYamls  ↔  adminGetCasinoYamls
//   adminDenyChallengeYaml  ↔  adminDenyCasinoYaml
//   resubmitChallengeYaml   ↔  resubmitCasinoYaml (minus the card re-pick, which
//                              is casino-only — a challenge redeclares its slots)
//
// The Storage reads, the delete and the deny/clear flags are SHARED with the
// casino callables through yamlStore.ts. What differs is only where the record
// lives: a casino seat is `missions/{id}/participants/{uid}`, a challenge seat is
// `tiles/{coord}/adventurers/{advId}` — one per player, found by `owner`.
//
// One real divergence, from §0.5.8: a kick RETAINS the departed player's config
// (it describes a world that may still be in play), so a challenge's file list
// can include players no longer on the tile. The casino deletes on kick, so its
// list never does. The admin panel marks those rows rather than hiding them.

interface TileSeat {
  advId:             string;
  owner:             string;
  ownerName?:        string;
  slots?:            ResubmitSlot[] | Record<string, ResubmitSlot>;
  /** Set when a bifurcated tile splits; stamped onto every resubmitted slot. */
  room?:             1 | 2;
  yamlAt?:           number;
  yamlDenied?:       boolean;
}

interface TileRecord {
  state:        string;
  name?:        string;
  traits?:      Record<string, TraitEntryLike>;
  adventurers?: Record<string, TileSeat>;
}

/** RTDB may hand a numeric-keyed list back as an object; keep index alignment. */
function slotList(slots: TileSeat['slots']): ResubmitSlot[] {
  if (!slots) return [];
  return Array.isArray(slots) ? slots : Object.values(slots);
}

/** The player's adventurer on this tile. Joins allow one per player per tile. */
function seatOf(tile: TileRecord, uid: string): TileSeat | null {
  return Object.values(tile.adventurers ?? {}).find(a => a?.owner === uid) ?? null;
}

/**
 * A pure claimant adopted a live slot and never submitted a config, so there is
 * nothing of theirs to deny or replace. Mirrors the claimant arm of
 * `seatOwesConfig` (src/lib/missionLogic.ts).
 */
function isPureClaimant(seat: TileSeat): boolean {
  const slots = slotList(seat.slots);
  return slots.length > 0 && slots.every(s => s?.claimed === true);
}

/**
 * Does this seat still owe the host a config? Mirrors `seatOwesConfig`:
 * denied → owes; submitted marker present → doesn't; pure claimant → doesn't.
 */
function seatOwesConfig(seat: TileSeat): boolean {
  if (seat.yamlDenied === true) return true;
  if (seat.yamlAt != null) return false;
  return !isPureClaimant(seat);
}

async function loadTile(seasonId: string, coord: string): Promise<TileRecord> {
  const snap = await getDatabase().ref(sp(seasonId, `tiles/${coord}`)).get();
  if (!snap.exists()) throw new HttpsError('not-found', 'Challenge not found.');
  return snap.val() as TileRecord;
}

/** Live means the config still matters: joining, or running without a settle. */
function isLive(tile: TileRecord): boolean {
  return tile.state === 'available' || tile.state === 'inprogress';
}

// ── Admin: download ───────────────────────────────────────────────────────────

/**
 * Every config uploaded for one challenge, for the host to verify and generate
 * the room from. Works on any tile state, a settled one included — the files
 * outlive the challenge, as the casino's outlive the table.
 */
export const adminGetChallengeYamls = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { coord, seasonId: reqSeason } = request.data as { coord?: string; seasonId?: string };
  if (!coord) throw new HttpsError('invalid-argument', 'Missing coord.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const tile = await loadTile(seasonId, coord);

  // Seated players are named from the tile. A retained file can belong to someone
  // who has LEFT (kicked, or removed before the room went up), so fall back to the
  // season's player record rather than printing a bare uid.
  const names: Record<string, string> = {};
  for (const a of Object.values(tile.adventurers ?? {})) {
    if (a?.owner && a.ownerName) names[a.owner] = a.ownerName;
  }
  const yamls = await readYamlFiles(yamlDir(seasonId, 'challenge', coord), uid => names[uid] ?? uid);

  const missing = yamls.filter(y => !names[y.uid]).map(y => y.uid);
  if (missing.length > 0) {
    const snaps = await Promise.all(
      missing.map(uid => db.ref(sp(seasonId, `players/${uid}/displayName`)).get()),
    );
    snaps.forEach((s, i) => {
      const name = s.val() as string | null;
      const y = yamls.find(f => f.uid === missing[i]);
      if (y && name) y.playerName = name;
    });
    yamls.sort((a, b) => a.playerName.localeCompare(b.playerName));
  }

  return { yamls };
});

// ── Admin: deny ───────────────────────────────────────────────────────────────

/**
 * Deny one player's config on a challenge. Deletes the stored file, so the host
 * cannot build the room from a config they rejected, and flags the player's
 * adventurer so they are prompted to resubmit. Works while the challenge is
 * filling OR in progress (the room may not be generated yet), exactly like the
 * casino deny; refused once it has settled.
 */
export const adminDenyChallengeYaml = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { coord, playerId, reason, seasonId: reqSeason } = request.data as {
    coord?: string; playerId?: string; reason?: string; seasonId?: string;
  };
  if (!coord || !playerId) throw new HttpsError('invalid-argument', 'Missing parameters.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const tile = await loadTile(seasonId, coord);
  if (!isLive(tile)) throw new HttpsError('failed-precondition', 'This challenge is not open or running.');

  const seat = seatOf(tile, playerId);
  if (!seat) throw new HttpsError('not-found', 'That player is not on this challenge.');
  if (isPureClaimant(seat)) {
    throw new HttpsError('failed-precondition', 'That player took over an open slot and never submitted a config.');
  }

  await deleteYamlObject(yamlPath(seasonId, 'challenge', coord, playerId));
  await db.ref().update(
    yamlDenyUpdates(sp(seasonId, `tiles/${coord}/adventurers/${seat.advId}`), reason, Date.now()),
  );
  return { ok: true };
});

// ── Player: resubmit ──────────────────────────────────────────────────────────

/**
 * Replace the caller's config — and their declared slots — on a challenge.
 *
 * When, mirroring `resubmitCasinoYaml`:
 *   · while the challenge is AVAILABLE, freely (a self-tweak before the room exists);
 *   · once IN PROGRESS, only if the seat owes a config — the host denied it, or it
 *     was never submitted (an admin-placed adventurer).
 *
 * The client uploads first; this verifies the object exists, validates the new
 * declaration exactly as `joinChallenge` does (1–5 slots, the Horde floor), then
 * writes the slots, a fresh `yamlAt` and the cleared deny flags in one update.
 */
export const resubmitChallengeYaml = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { coord, slots: rawSlots, seasonId: reqSeason } = request.data as {
    coord?: string; slots?: unknown; seasonId?: string;
  };
  if (!coord) throw new HttpsError('invalid-argument', 'Missing coord.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);

  // `disabled` blocks this the way it blocks joining. `restricted` does not.
  const disabledSnap = await db.ref(sp(seasonId, `players/${uid}/disabled`)).get();
  if (disabledSnap.val() === true) throw new HttpsError('permission-denied', 'Account restricted.');

  const tile = await loadTile(seasonId, coord);
  const seat = seatOf(tile, uid);
  if (!seat) throw new HttpsError('permission-denied', 'You are not on this challenge.');

  if (tile.state === 'inprogress') {
    if (!seatOwesConfig(seat)) {
      throw new HttpsError(
        'failed-precondition',
        'This challenge is under way — only a denied config can be resubmitted.',
      );
    }
  } else if (tile.state !== 'available') {
    throw new HttpsError('failed-precondition', 'This challenge is no longer taking configs.');
  }

  const next = cleanSlots(rawSlots);
  assertSlotsValid(next, tile.traits);

  const merged = mergeResubmittedSlots(slotList(seat.slots), next, seat.room);
  if (!merged.ok) throw new HttpsError('failed-precondition', RESUBMIT_REFUSAL_TEXT[merged.refusal]);

  await assertYamlAttached(seasonId, coord, uid);

  const base = sp(seasonId, `tiles/${coord}/adventurers/${seat.advId}`);
  await db.ref().update({
    [`${base}/slots`]:  merged.slots,
    [`${base}/yamlAt`]: Date.now(),
    ...yamlDenyClears(base),
  });
  return { ok: true };
});
