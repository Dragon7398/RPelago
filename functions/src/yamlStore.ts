import { getStorage } from 'firebase-admin/storage';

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
export function yamlBucket() {
  try {
    const cfg = JSON.parse(process.env.FIREBASE_CONFIG ?? '{}') as { storageBucket?: string };
    return cfg.storageBucket ? getStorage().bucket(cfg.storageBucket) : getStorage().bucket();
  } catch {
    return getStorage().bucket();
  }
}

/** One player's uploaded config, as returned to the host. */
export interface PlayerYaml {
  uid:        string;
  playerName: string;
  text:       string;
}

/**
 * Every `{uid}.yaml` directly under `prefix` (which must end in `/`), sorted by
 * player name. `nameOf` labels each file; it is given the uid from the object
 * name, because a file can outlive its owner's seat (a kicked challenge player's
 * config is RETAINED — map plan §0.5.8).
 */
export async function readYamlFiles(prefix: string, nameOf: (uid: string) => string): Promise<PlayerYaml[]> {
  const [files] = await yamlBucket().getFiles({ prefix });
  const out: PlayerYaml[] = [];
  for (const f of files) {
    const rest = f.name.slice(prefix.length);
    // Direct children only. A tile coord prefix (`…/G1/`) can never match an
    // interior coord (`…/G1:2_3/`) — the `/` is part of the prefix — but nothing
    // nested belongs in the list either way.
    if (!rest.endsWith('.yaml') || rest.includes('/')) continue;
    const uid = rest.replace(/\.yaml$/, '');
    const [buf] = await f.download();
    out.push({ uid, playerName: nameOf(uid), text: buf.toString('utf8') });
  }
  out.sort((a, b) => a.playerName.localeCompare(b.playerName));
  return out;
}

/** Delete one stored config. Absent is not an error — there is nothing to remove. */
export async function deleteYamlObject(path: string): Promise<void> {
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
export function yamlDenyUpdates(seatPath: string, reason: unknown, now: number): Record<string, unknown> {
  const reasonTxt = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
  return {
    [`${seatPath}/yamlDenied`]:       true,
    [`${seatPath}/yamlDeniedReason`]: reasonTxt || null,
    [`${seatPath}/yamlDeniedAt`]:     now,
  };
}

/** The inverse, written by a resubmit in the same update as its new `yamlAt`. */
export function yamlDenyClears(seatPath: string): Record<string, null> {
  return {
    [`${seatPath}/yamlDenied`]:       null,
    [`${seatPath}/yamlDeniedReason`]: null,
    [`${seatPath}/yamlDeniedAt`]:     null,
  };
}
