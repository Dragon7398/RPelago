"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resubmitChallengeYaml = exports.adminDenyChallengeYaml = exports.adminGetChallengeYamls = void 0;
const https_1 = require("firebase-functions/v2/https");
const database_1 = require("firebase-admin/database");
const seasonPaths_1 = require("./seasonPaths");
const yamlPaths_1 = require("./yamlPaths");
const yamlStore_1 = require("./yamlStore");
const challengeJoin_1 = require("./challengeJoin");
const resubmitSlots_1 = require("./resubmitSlots");
/** RTDB may hand a numeric-keyed list back as an object; keep index alignment. */
function slotList(slots) {
    if (!slots)
        return [];
    return Array.isArray(slots) ? slots : Object.values(slots);
}
/** The player's adventurer on this tile. Joins allow one per player per tile. */
function seatOf(tile, uid) {
    return Object.values(tile.adventurers ?? {}).find(a => a?.owner === uid) ?? null;
}
/**
 * A pure claimant adopted a live slot and never submitted a config, so there is
 * nothing of theirs to deny or replace. Mirrors the claimant arm of
 * `seatOwesConfig` (src/lib/missionLogic.ts).
 */
function isPureClaimant(seat) {
    const slots = slotList(seat.slots);
    return slots.length > 0 && slots.every(s => s?.claimed === true);
}
/**
 * Does this seat still owe the host a config? Mirrors `seatOwesConfig`:
 * denied → owes; submitted marker present → doesn't; pure claimant → doesn't.
 */
function seatOwesConfig(seat) {
    if (seat.yamlDenied === true)
        return true;
    if (seat.yamlAt != null)
        return false;
    return !isPureClaimant(seat);
}
async function loadTile(seasonId, coord) {
    const snap = await (0, database_1.getDatabase)().ref((0, seasonPaths_1.sp)(seasonId, `tiles/${coord}`)).get();
    if (!snap.exists())
        throw new https_1.HttpsError('not-found', 'Challenge not found.');
    return snap.val();
}
/** Live means the config still matters: joining, or running without a settle. */
function isLive(tile) {
    return tile.state === 'available' || tile.state === 'inprogress';
}
// ── Admin: download ───────────────────────────────────────────────────────────
/**
 * Every config uploaded for one challenge, for the host to verify and generate
 * the room from. Works on any tile state, a settled one included — the files
 * outlive the challenge, as the casino's outlive the table.
 */
exports.adminGetChallengeYamls = (0, https_1.onCall)(async (request) => {
    if (!request.auth)
        throw new https_1.HttpsError('unauthenticated', 'Not signed in.');
    await (0, seasonPaths_1.requireAdmin)(request.auth.uid);
    const { coord, seasonId: reqSeason } = request.data;
    if (!coord)
        throw new https_1.HttpsError('invalid-argument', 'Missing coord.');
    const db = (0, database_1.getDatabase)();
    const { seasonId } = await (0, seasonPaths_1.resolveWriteSeason)(request.auth.uid, reqSeason, db);
    const tile = await loadTile(seasonId, coord);
    // Seated players are named from the tile. A retained file can belong to someone
    // who has LEFT (kicked, or removed before the room went up), so fall back to the
    // season's player record rather than printing a bare uid.
    const names = {};
    for (const a of Object.values(tile.adventurers ?? {})) {
        if (a?.owner && a.ownerName)
            names[a.owner] = a.ownerName;
    }
    const yamls = await (0, yamlStore_1.readYamlFiles)((0, yamlPaths_1.yamlDir)(seasonId, 'challenge', coord), uid => names[uid] ?? uid);
    const missing = yamls.filter(y => !names[y.uid]).map(y => y.uid);
    if (missing.length > 0) {
        const snaps = await Promise.all(missing.map(uid => db.ref((0, seasonPaths_1.sp)(seasonId, `players/${uid}/displayName`)).get()));
        snaps.forEach((s, i) => {
            const name = s.val();
            const y = yamls.find(f => f.uid === missing[i]);
            if (y && name)
                y.playerName = name;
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
exports.adminDenyChallengeYaml = (0, https_1.onCall)(async (request) => {
    if (!request.auth)
        throw new https_1.HttpsError('unauthenticated', 'Not signed in.');
    await (0, seasonPaths_1.requireAdmin)(request.auth.uid);
    const { coord, playerId, reason, seasonId: reqSeason } = request.data;
    if (!coord || !playerId)
        throw new https_1.HttpsError('invalid-argument', 'Missing parameters.');
    const db = (0, database_1.getDatabase)();
    const { seasonId } = await (0, seasonPaths_1.resolveWriteSeason)(request.auth.uid, reqSeason, db);
    const tile = await loadTile(seasonId, coord);
    if (!isLive(tile))
        throw new https_1.HttpsError('failed-precondition', 'This challenge is not open or running.');
    const seat = seatOf(tile, playerId);
    if (!seat)
        throw new https_1.HttpsError('not-found', 'That player is not on this challenge.');
    if (isPureClaimant(seat)) {
        throw new https_1.HttpsError('failed-precondition', 'That player took over an open slot and never submitted a config.');
    }
    await (0, yamlStore_1.deleteYamlObject)((0, yamlPaths_1.yamlPath)(seasonId, 'challenge', coord, playerId));
    await db.ref().update((0, yamlStore_1.yamlDenyUpdates)((0, seasonPaths_1.sp)(seasonId, `tiles/${coord}/adventurers/${seat.advId}`), reason, Date.now()));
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
exports.resubmitChallengeYaml = (0, https_1.onCall)(async (request) => {
    if (!request.auth)
        throw new https_1.HttpsError('unauthenticated', 'Not signed in.');
    const uid = request.auth.uid;
    const { coord, slots: rawSlots, seasonId: reqSeason } = request.data;
    if (!coord)
        throw new https_1.HttpsError('invalid-argument', 'Missing coord.');
    const db = (0, database_1.getDatabase)();
    const { seasonId } = await (0, seasonPaths_1.resolveWriteSeason)(uid, reqSeason, db);
    // `disabled` blocks this the way it blocks joining. `restricted` does not.
    const disabledSnap = await db.ref((0, seasonPaths_1.sp)(seasonId, `players/${uid}/disabled`)).get();
    if (disabledSnap.val() === true)
        throw new https_1.HttpsError('permission-denied', 'Account restricted.');
    const tile = await loadTile(seasonId, coord);
    const seat = seatOf(tile, uid);
    if (!seat)
        throw new https_1.HttpsError('permission-denied', 'You are not on this challenge.');
    if (tile.state === 'inprogress') {
        if (!seatOwesConfig(seat)) {
            throw new https_1.HttpsError('failed-precondition', 'This challenge is under way — only a denied config can be resubmitted.');
        }
    }
    else if (tile.state !== 'available') {
        throw new https_1.HttpsError('failed-precondition', 'This challenge is no longer taking configs.');
    }
    const next = (0, challengeJoin_1.cleanSlots)(rawSlots);
    (0, challengeJoin_1.assertSlotsValid)(next, tile.traits);
    const merged = (0, resubmitSlots_1.mergeResubmittedSlots)(slotList(seat.slots), next, seat.room);
    if (!merged.ok)
        throw new https_1.HttpsError('failed-precondition', resubmitSlots_1.RESUBMIT_REFUSAL_TEXT[merged.refusal]);
    await (0, challengeJoin_1.assertYamlAttached)(seasonId, coord, uid);
    const base = (0, seasonPaths_1.sp)(seasonId, `tiles/${coord}/adventurers/${seat.advId}`);
    await db.ref().update({
        [`${base}/slots`]: merged.slots,
        [`${base}/yamlAt`]: Date.now(),
        ...(0, yamlStore_1.yamlDenyClears)(base),
    });
    return { ok: true };
});
//# sourceMappingURL=challengeYaml.js.map