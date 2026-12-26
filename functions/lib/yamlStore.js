"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.yamlBucket = yamlBucket;
exports.readYamlFiles = readYamlFiles;
exports.deleteYamlObject = deleteYamlObject;
exports.yamlDenyUpdates = yamlDenyUpdates;
exports.yamlDenyClears = yamlDenyClears;
const storage_1 = require("firebase-admin/storage");
// ── Player configs in Storage, as the HOST sees them ──────────────────────────
//
// The one implementation of "read a world's configs" and "deny a config", shared
// by the casino callables (legacy `casino/{season}/{mission}/` path) and the S2
// challenge ones (`yaml/{season}/challenge/{coord}/`). Missions and challenges are
// meant to behave the same way, so the parts they share live here once rather
// than as two copies that drift.
//
// Storage rules are owner-only (they cannot read the RTDB adminId), so every host
// read and every delete of someone else's file goes through the Admin SDK here.
/** The Storage bucket, resolved from the Functions runtime config. */
function yamlBucket() {
    try {
        const cfg = JSON.parse(process.env.FIREBASE_CONFIG ?? '{}');
        return cfg.storageBucket ? (0, storage_1.getStorage)().bucket(cfg.storageBucket) : (0, storage_1.getStorage)().bucket();
    }
    catch {
        return (0, storage_1.getStorage)().bucket();
    }
}
/**
 * Every `{uid}.yaml` directly under `prefix` (which must end in `/`), sorted by
 * player name. `nameOf` labels each file; it is given the uid from the object
 * name, because a file can outlive its owner's seat (a kicked challenge player's
 * config is RETAINED — map plan §0.5.8).
 */
async function readYamlFiles(prefix, nameOf) {
    const [files] = await yamlBucket().getFiles({ prefix });
    const out = [];
    for (const f of files) {
        const rest = f.name.slice(prefix.length);
        // Direct children only. A tile coord prefix (`…/G1/`) can never match an
        // interior coord (`…/G1:2_3/`) — the `/` is part of the prefix — but nothing
        // nested belongs in the list either way.
        if (!rest.endsWith('.yaml') || rest.includes('/'))
            continue;
        const uid = rest.replace(/\.yaml$/, '');
        const [buf] = await f.download();
        out.push({ uid, playerName: nameOf(uid), text: buf.toString('utf8') });
    }
    out.sort((a, b) => a.playerName.localeCompare(b.playerName));
    return out;
}
/** Delete one stored config. Absent is not an error — there is nothing to remove. */
async function deleteYamlObject(path) {
    await yamlBucket().file(path).delete({ ignoreNotFound: true });
}
/**
 * The record half of a deny: the three flags, written onto the seat (a mission
 * participant) or the adventurer (a tile) at `seatPath`, which must already be
 * season-resolved. The caller deletes the file first, so the host can never
 * build a room from a config they rejected.
 *
 * `yamlAt` is deliberately left alone: `seatOwesConfig` tests the denied flag
 * first, and the resubmit stamps a fresh `yamlAt` as it clears these three.
 */
function yamlDenyUpdates(seatPath, reason, now) {
    const reasonTxt = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    return {
        [`${seatPath}/yamlDenied`]: true,
        [`${seatPath}/yamlDeniedReason`]: reasonTxt || null,
        [`${seatPath}/yamlDeniedAt`]: now,
    };
}
/** The inverse, written by a resubmit in the same update as its new `yamlAt`. */
function yamlDenyClears(seatPath) {
    return {
        [`${seatPath}/yamlDenied`]: null,
        [`${seatPath}/yamlDeniedReason`]: null,
        [`${seatPath}/yamlDeniedAt`]: null,
    };
}
//# sourceMappingURL=yamlStore.js.map