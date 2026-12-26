import { beforeAll, afterAll, beforeEach, describe, it } from 'vitest';
import {
  assertSucceeds,
  assertFails,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  makeTestEnv, seed,
  ADMIN_UID, PLAYER_UID, OTHER_UID, ALPHA_UID,
  MISSION_ID, S1, CASINO, S2,
} from './setup';

let testEnv: RulesTestEnvironment;

const admin  = () => testEnv.authenticatedContext(ADMIN_UID).database();
const player = () => testEnv.authenticatedContext(PLAYER_UID).database();
const other  = () => testEnv.authenticatedContext(OTHER_UID).database();
const alpha  = () => testEnv.authenticatedContext(ALPHA_UID).database();
const anon   = () => testEnv.unauthenticatedContext().database();

beforeAll(async () => { testEnv = await makeTestEnv('demo-rpelago-seasons'); });
afterAll(async () => { await testEnv.cleanup(); });
beforeEach(async () => { await seed(testEnv); });

// ═════════════════════════════════════════════════════════════════════════════
// config — the client's access pattern.
//
// `config` has NO `.read` of its own on purpose: one there would cascade down
// and expose draftSeasons/alphaUsers. The consequence is that reading the whole
// `config` node is denied FOR EVERYONE — child grants never permit a parent
// read — so SeasonContext must subscribe to each public child individually.
// These tests pin that contract; reverting to a whole-node read hangs the app.
// ═════════════════════════════════════════════════════════════════════════════
describe('config — must be read child-by-child, never as a whole node', () => {
  it('nobody can read the whole config node — not even the admin', async () => {
    await assertFails(anon().ref('config').get());
    await assertFails(player().ref('config').get());
    await assertFails(admin().ref('config').get());
  });

  it('the public children ARE readable by anyone (what the client actually reads)', async () => {
    for (const key of ['adminId', 'activeSeasonId', 'minClientVersion', 'seasonList']) {
      await assertSucceeds(anon().ref(`config/${key}`).get());
      await assertSucceeds(player().ref(`config/${key}`).get());
    }
  });

  it('the private children stay admin/alpha-only', async () => {
    for (const key of ['draftSeasons', 'alphaUsers']) {
      await assertFails(anon().ref(`config/${key}`).get());
      await assertFails(player().ref(`config/${key}`).get());
      await assertSucceeds(admin().ref(`config/${key}`).get());
      await assertSucceeds(alpha().ref(`config/${key}`).get());
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// config/bannedDiscordIds — the pre-emptive ban list.
//
// Stricter than draftSeasons/alphaUsers on BOTH axes:
//   read  — admin only (NOT alpha). It is a roster of banned Discord IDs; alphas
//           are playtesters, not moderators.
//   write — nobody, ever, including the admin. Both mutations go through the
//           adminBanDiscordId / adminUnbanDiscordId callables, which also disable
//           the Auth account. A client write would set the flag while leaving the
//           Auth account live — a ban that doesn't ban.
// ═════════════════════════════════════════════════════════════════════════════
describe('config/bannedDiscordIds — admin-read, server-write-only', () => {
  const BANNED = '123456789012345678';

  it('is unreadable by anyone but the admin — including alpha users', async () => {
    await assertFails(anon().ref('config/bannedDiscordIds').get());
    await assertFails(player().ref('config/bannedDiscordIds').get());
    await assertFails(alpha().ref('config/bannedDiscordIds').get());
    await assertSucceeds(admin().ref('config/bannedDiscordIds').get());
  });

  it('does not leak a single entry to a non-admin either', async () => {
    await assertFails(player().ref(`config/bannedDiscordIds/${BANNED}`).get());
    await assertSucceeds(admin().ref(`config/bannedDiscordIds/${BANNED}`).get());
  });

  it('cannot be written from a client — not even by the admin', async () => {
    for (const ctx of [anon, player, alpha, admin]) {
      await assertFails(ctx().ref('config/bannedDiscordIds/999888777666555444')
        .set({ reason: 'x', ts: 1, by: ADMIN_UID }));
    }
  });

  it('cannot be self-lifted by the banned party or anyone else', async () => {
    for (const ctx of [anon, player, alpha, admin]) {
      await assertFails(ctx().ref(`config/bannedDiscordIds/${BANNED}`).remove());
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// roomTelemetry — per-slot check history for the admin Report tab's room peek.
//
// It sits at the TOP LEVEL, not under seasons/, because `subscribeToGame` streams
// the whole season node to every player and this tree is several times the size of
// the room totals that live there — to serve one admin page reading one world at a
// time. Read is admin-only (operational data, and the Report tab is admin-only);
// write is nobody, because the only writer is the scheduled tick on the Admin SDK,
// which bypasses rules entirely. There is therefore no client write path to allow.
// ═════════════════════════════════════════════════════════════════════════════
describe('roomTelemetry — admin-read, server-write-only', () => {
  const world = `roomTelemetry/${CASINO}/missions/${MISSION_ID}`;

  it('is unreadable by anyone but the admin — including alpha users', async () => {
    await assertFails(anon().ref('roomTelemetry').get());
    await assertFails(player().ref('roomTelemetry').get());
    await assertFails(alpha().ref('roomTelemetry').get());
    await assertSucceeds(admin().ref('roomTelemetry').get());
  });

  it('does not leak one world to a non-admin either', async () => {
    await assertFails(player().ref(world).get());
    await assertSucceeds(admin().ref(world).get());
  });

  it('cannot be written from a client — not even by the admin', async () => {
    for (const ctx of [anon, player, alpha, admin]) {
      await assertFails(ctx().ref(`${world}/1700000000000`).set({ someSlot: { d: 1, t: 2 } }));
    }
  });

  it('cannot be deleted from a client either', async () => {
    for (const ctx of [anon, player, alpha, admin]) {
      await assertFails(ctx().ref(world).remove());
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 🔒 THE FIX — casino secrets live OUTSIDE the world-readable season tree.
//
// The legacy `game/` tree leaked the draw deck and every hand to anyone,
// unauthenticated, because `game/.read: true` cascades over its descendants and
// a deeper `.read: false` cannot revoke it. These tests prove `seasonSecrets`
// closes that hole: no ancestor grants read, so default-deny stands.
// ═════════════════════════════════════════════════════════════════════════════
describe('🔒 seasonSecrets — the draw deck is readable by NOBODY on the client', () => {
  const deck = `seasonSecrets/${CASINO}/missions/${MISSION_ID}/participants/${PLAYER_UID}/deck`;

  it('an unauthenticated visitor cannot read the deck', async () => {
    await assertFails(anon().ref(deck).get());
  });

  it('a rival player cannot read the deck', async () => {
    await assertFails(other().ref(deck).get());
  });

  it('even the seat OWNER cannot read their own deck', async () => {
    // Seeing the remaining cards would let them engineer their hand.
    await assertFails(player().ref(deck).get());
  });

  it('even the ADMIN cannot read the deck from a client', async () => {
    // Cloud Functions use the Admin SDK, which bypasses rules — the *client*
    // never needs this, so no client identity gets it.
    await assertFails(admin().ref(deck).get());
  });

  it('nobody can WRITE the deck from a client', async () => {
    await assertFails(player().ref(deck).set([{ uid: 9, type: 'wild', value: 99 }]));
    await assertFails(admin().ref(deck).set([{ uid: 9, type: 'wild', value: 99 }]));
  });
});

describe('🔒 seasonSecrets — a hand is readable only by its owner', () => {
  const hand = (uid: string) =>
    `seasonSecrets/${CASINO}/missions/${MISSION_ID}/participants/${uid}/hand`;

  it('the seat owner CAN read their own hand (session recovery)', async () => {
    await assertSucceeds(player().ref(hand(PLAYER_UID)).get());
  });

  it('a rival player cannot read that hand', async () => {
    await assertFails(other().ref(hand(PLAYER_UID)).get());
  });

  it('an unauthenticated visitor cannot read that hand', async () => {
    await assertFails(anon().ref(hand(PLAYER_UID)).get());
  });

  it('the owner cannot WRITE their own hand (server-owned)', async () => {
    await assertFails(player().ref(hand(PLAYER_UID)).set([{ uid: 9, type: 'wild', value: 99 }]));
  });

  it('the secrets root is not enumerable', async () => {
    await assertFails(anon().ref('seasonSecrets').get());
    await assertFails(player().ref(`seasonSecrets/${CASINO}`).get());
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Draft-season isolation — the spoiler protection.
// ═════════════════════════════════════════════════════════════════════════════
describe('draft seasons are invisible to players', () => {
  it('an unauthenticated visitor cannot read a draft season', async () => {
    await assertFails(anon().ref(`seasons/${S2}`).get());
  });

  it('a normal player cannot read a draft season', async () => {
    await assertFails(player().ref(`seasons/${S2}`).get());
  });

  it('a normal player cannot read draft tiles (the actual spoilers)', async () => {
    await assertFails(player().ref(`seasons/${S2}/tiles`).get());
  });

  it('a normal player cannot even DISCOVER that a draft season exists', async () => {
    await assertFails(player().ref('config/draftSeasons').get());
  });

  it('an ALPHA user can read a draft season', async () => {
    await assertSucceeds(alpha().ref(`seasons/${S2}`).get());
  });

  it('an ALPHA user can discover draft seasons', async () => {
    await assertSucceeds(alpha().ref('config/draftSeasons').get());
  });

  it('the ADMIN can read a draft season', async () => {
    await assertSucceeds(admin().ref(`seasons/${S2}`).get());
  });
});

describe('alpha users can PLAYTEST a draft season; players cannot touch it', () => {
  it('an alpha user can write their own player data in a draft season', async () => {
    await assertSucceeds(
      alpha().ref(`seasons/${S2}/players/${ALPHA_UID}/nameColor`).set('crimson'),
    );
  });

  it('a normal player cannot write into a draft season', async () => {
    await assertFails(
      player().ref(`seasons/${S2}/players/${PLAYER_UID}/nameColor`).set('crimson'),
    );
  });

  it('an alpha user still cannot mint themselves gold in a draft season', async () => {
    await assertFails(alpha().ref(`seasons/${S2}/players/${ALPHA_UID}/gold`).set(999999));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Public seasons: active is live, archived is read-only.
// ═════════════════════════════════════════════════════════════════════════════
describe('public seasons are readable by anyone', () => {
  it('anyone can read the ACTIVE season', async () => {
    await assertSucceeds(anon().ref(`seasons/${CASINO}`).get());
  });

  it('anyone can read an ARCHIVED season', async () => {
    await assertSucceeds(anon().ref(`seasons/${S1}`).get());
  });

  it('anyone can read config needed to boot the client', async () => {
    await assertSucceeds(anon().ref('config/activeSeasonId').get());
    await assertSucceeds(anon().ref('config/seasonList').get());
    await assertSucceeds(anon().ref('config/minClientVersion').get());
  });
});

describe('archived seasons are frozen', () => {
  it('a player cannot write to an archived season', async () => {
    await assertFails(
      player().ref(`seasons/${S1}/players/${PLAYER_UID}/nameColor`).set('crimson'),
    );
  });

  it('the admin CAN still write to an archived season', async () => {
    await assertSucceeds(
      admin().ref(`seasons/${S1}/players/${PLAYER_UID}/nameColor`).set('crimson'),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Active-season player permissions (mirrors the legacy game/ invariants).
// ═════════════════════════════════════════════════════════════════════════════
describe('active season — player economy is server-owned', () => {
  it('a player cannot write their own gold', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/players/${PLAYER_UID}/gold`).set(999999));
  });

  it('a player cannot write their own xp', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/players/${PLAYER_UID}/xp`).set(999999));
  });

  it('a player cannot write another player\'s gold', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/players/${OTHER_UID}/gold`).set(999999));
  });

  it('a player CAN set their own nameColor', async () => {
    await assertSucceeds(
      player().ref(`seasons/${CASINO}/players/${PLAYER_UID}/nameColor`).set('crimson'),
    );
  });

  it('a player cannot set another player\'s nameColor', async () => {
    await assertFails(
      player().ref(`seasons/${CASINO}/players/${OTHER_UID}/nameColor`).set('crimson'),
    );
  });

  // `restricted` is the middle player status (claims only come back when the world
  // resolves). A player clearing their own flag would lift their own penalty, so
  // it must be admin-only — there is deliberately no player-writable `.write` at
  // or above that leaf, unlike adventurers / nameColor / feats.
  it('a player cannot lift their own restricted flag', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/players/${PLAYER_UID}/restricted`).set(null));
  });

  it('a player cannot restrict anyone, themselves included', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/players/${PLAYER_UID}/restricted`).set(true));
    await assertFails(player().ref(`seasons/${CASINO}/players/${OTHER_UID}/restricted`).set(true));
  });

  it('admin CAN restrict a player, and clears it with null rather than false', async () => {
    await assertSucceeds(admin().ref(`seasons/${CASINO}/players/${OTHER_UID}/restricted`).set(true));
    await assertSucceeds(admin().ref(`seasons/${CASINO}/players/${OTHER_UID}/restricted`).set(null));
    // Shape guard: the flag is a tri-state component, never a string/number.
    await assertFails(admin().ref(`seasons/${CASINO}/players/${OTHER_UID}/restricted`).set('yes'));
  });

});

describe('active season — mission claimable slots', () => {
  it('a player CAN delete (claim) an existing slot', async () => {
    await assertSucceeds(
      player().ref(`seasons/${CASINO}/missions/${MISSION_ID}/claimableSlots/slotB`).remove(),
    );
  });

  it('a player CANNOT create a slot', async () => {
    await assertFails(
      player()
        .ref(`seasons/${CASINO}/missions/${MISSION_ID}/claimableSlots/fake`)
        .set([{ name: '', game: '' }]),
    );
  });

  // Casino entries are objects carrying the card and its pot fraction, not bare
  // slot arrays. The create ban must hold for that shape too — otherwise a player
  // could mint themselves an open slot with any fraction of the pot they liked.
  it('a player CANNOT create a casino-shaped claimable entry', async () => {
    await assertFails(
      player()
        .ref(`seasons/${CASINO}/missions/${MISSION_ID}/claimableSlots/fake2`)
        .set({
          slots: [{ name: 'mine', game: 'g' }],
          card: { uid: 1, name: 'SNES', value: 99 },
          potFraction: 1,
        }),
    );
  });

  it('a player CANNOT inflate the pot fraction on an existing entry', async () => {
    await assertFails(
      player()
        .ref(`seasons/${CASINO}/missions/${MISSION_ID}/claimableSlots/slotB/potFraction`)
        .set(5),
    );
  });
});

describe('active season — admin-only surfaces', () => {
  it('a player cannot write meta (the !initialized bootstrap loophole is gone)', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/meta/seed`).set(999));
  });

  it('a player cannot write meta of a season that does not exist yet', async () => {
    // The old rules let ANY authed user seize an uninitialized game.
    await assertFails(player().ref('seasons/brand_new_season/meta').set({ adminId: PLAYER_UID }));
  });

  it('a player cannot write mission state', async () => {
    await assertFails(
      player().ref(`seasons/${CASINO}/missions/${MISSION_ID}/state`).set('complete'),
    );
  });

  it('a player cannot write the pot', async () => {
    await assertFails(player().ref(`seasons/${CASINO}/missions/${MISSION_ID}/pot`).set(999999));
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// config/ is admin-owned.
// ═════════════════════════════════════════════════════════════════════════════
describe('config is admin-owned', () => {
  it('a player cannot seize adminId', async () => {
    await assertFails(player().ref('config/adminId').set(PLAYER_UID));
  });

  it('a player cannot switch the active season', async () => {
    await assertFails(player().ref('config/activeSeasonId').set(S2));
  });

  it('a player cannot make themselves an alpha user', async () => {
    await assertFails(player().ref(`config/alphaUsers/${PLAYER_UID}`).set(true));
  });

  it('an ALPHA user cannot promote anyone (alpha ≠ admin)', async () => {
    await assertFails(alpha().ref(`config/alphaUsers/${OTHER_UID}`).set(true));
    await assertFails(alpha().ref('config/adminId').set(ALPHA_UID));
  });

  it('a player cannot publish a draft season by listing it', async () => {
    await assertFails(
      player().ref(`config/seasonList/${S2}`).set({ label: 'x', shell: 'map', status: 'active' }),
    );
  });

  it('the admin CAN launch a season', async () => {
    await assertSucceeds(
      admin().ref(`config/seasonList/${S2}`).set({ label: 'Season 2', shell: 'map', status: 'active' }),
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// `feats` is ADMIN-ONLY now the picker is retired (§1.10).
//
// It used to carry a player `.write` on `feats/$slot` so the level-up picker could
// fill a slot once. That block came out with the picker, dropping `feats` back to
// the season default — admin only — which is what a display-only field wants: S1’s
// stored values stay readable, and their owner can no longer change them.
//
// Nothing covered the old player write, so nothing failed when it was removed.
// That is the gap this pins: the field is still read by live code
// (`yamlLimitsForFeats` in the casino table, the archived S1 tile panels), so a
// player who could write it could raise their own YAML caps.
// ═════════════════════════════════════════════════════════════════════════════
describe('feats are admin-only once the picker is retired', () => {
  const FEATS = `seasons/${CASINO}/players/${PLAYER_UID}/feats`;

  it('a player cannot pick, overwrite or clear their own feats', async () => {
    await assertFails(player().ref(`${FEATS}/level3`).set('picky'));
    await assertFails(player().ref(FEATS).set({ level3: 'picky' }));
    await assertFails(player().ref(FEATS).remove());
  });

  it('nor anyone else’s', async () => {
    await assertFails(other().ref(`${FEATS}/level3`).set('picky'));
  });

  it('the admin still can — the data is kept, just not player-writable', async () => {
    await assertSucceeds(admin().ref(`${FEATS}/level3`).set('picky'));
  });
});
// ═════════════════════════════════════════════════════════════════════════════
// S2's global shop (§1.8) is ADMIN-ONLY, by inheritance rather than its own rule.
//
// `seasons/$seasonId` grants `.write` to the admin and nothing else; the player
// writes are all carved out by CHILD rules (adventurers, nameColor, feats…). The
// `shop` node adds no such carve-out, so it is admin-only for free.
//
// That is worth a test precisely BECAUSE no rule names it: a later carve-out added
// one level too high would hand players the stock list, and nothing in this file
// would otherwise notice. Purchases go through `purchaseShopItem` (Admin SDK),
// which reads this node to decide what is for sale — a player who could write it
// could put anything on the shelves.
// ═════════════════════════════════════════════════════════════════════════════
describe('the global shop node is admin-only', () => {
  const SHOP = `seasons/${CASINO}/shop`;

  it('a player cannot stock the shop, create it, or empty it', async () => {
    await assertFails(player().ref(`${SHOP}/itemIds`).set(['map']));
    await assertFails(player().ref(SHOP).set({ itemIds: ['map'] }));
    await assertFails(player().ref(SHOP).remove());
  });

  it('an alpha user cannot either — alpha is for draft playtesting, not stock', async () => {
    await assertFails(alpha().ref(`${SHOP}/itemIds`).set(['map']));
  });

  it('the admin can', async () => {
    await assertSucceeds(admin().ref(`${SHOP}/itemIds`).set(['map', 'coat_of_many_colors']));
  });
});
// ═════════════════════════════════════════════════════════════════════════════
// Joining a challenge is SERVER-ONLY (S2) — but only CREATION is.
//
// The config requirement cannot be expressed in a rule (a database rule cannot
// see a Storage object), so the entry may only come into existence through the
// joinChallenge / claimChallengeSlot callables. The rule says that with the
// `owner` term alone: on a create there is no `data`, so owner is null.
//
// Expressing it as `!newData.exists()` instead — delete-only — is the trap these
// tests exist to catch: it reads as "server-only" and passes every create test,
// while silently killing setAdventurerStatusNote and making the statusNote
// .validate unreachable.
// ═════════════════════════════════════════════════════════════════════════════
describe('challenge joins — creation is server-only, owner updates are not', () => {
  const TILE = `seasons/${CASINO}/tiles/B3`;
  const ADV  = `${TILE}/adventurers/a9`;
  const ENTRY = {
    advId: 'a9', owner: PLAYER_UID, ownerName: 'Player One', name: 'A B', cls: 'fighter',
    slots: [{ name: 's0', game: 'g' }],
  };

  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.database();
      await db.ref(TILE).set({ state: 'inprogress', name: 'Battle' });
      // The .validate requires the entry to name an adventurer the player actually
      // owns, so the roster record is part of a valid fixture, not scenery.
      await db.ref(`seasons/${CASINO}/players/${PLAYER_UID}/adventurers/a9`).set({ firstName: 'A', lastName: 'B' });
    });
  });

  it('a player cannot create their own adventurer entry (no config check in a rule)', async () => {
    await assertFails(player().ref(ADV).set(ENTRY));
  });

  it('a player cannot create one for someone else either', async () => {
    await assertFails(player().ref(ADV).set({ ...ENTRY, owner: OTHER_UID }));
  });

  it('the owner CAN update and recall an entry the server created', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.database().ref(ADV).set(ENTRY);
    });
    // The player-facing status note is a direct client write; delete-only kills it.
    await assertSucceeds(player().ref(`${ADV}/statusNote`).set({ text: 'stuck', timestamp: 1 }));
    await assertSucceeds(player().ref(ADV).remove());
  });

  it('a non-owner can neither update nor recall it', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.database().ref(ADV).set(ENTRY);
    });
    await assertFails(other().ref(`${ADV}/statusNote`).set({ text: 'nope', timestamp: 1 }));
    await assertFails(other().ref(ADV).remove());
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Challenge config markers — `yamlAt` and the `yamlDenied*` flags are written
// only by the join / resubmit / deny callables (Admin SDK). The owner can
// otherwise rewrite their adventurer entry, so the rules pin all four: clearing
// `yamlDenied` would dismiss a host deny without resubmitting, and writing
// `yamlAt` would vouch for a config the server never saw. `remove()` on the leaf
// is the case that matters — .validate never runs on a deleted node, so the pin
// has to sit on the adventurer, not the leaf.
// ═════════════════════════════════════════════════════════════════════════════
describe('challenge config markers — the owner cannot clear a deny or fake a submit', () => {
  const ADV = `seasons/${CASINO}/tiles/B4/adventurers/a7`;
  const ENTRY = {
    advId: 'a7', owner: PLAYER_UID, ownerName: 'Player One', name: 'A B', cls: 'fighter',
    slots: [{ name: 's0', game: 'g' }],
    yamlAt: 100, yamlDenied: true, yamlDeniedReason: 'no PB 99', yamlDeniedAt: 200,
  };

  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.database();
      await db.ref(`seasons/${CASINO}/players/${PLAYER_UID}/adventurers/a7`).set({ firstName: 'A', lastName: 'B' });
      await db.ref(`seasons/${CASINO}/tiles/B4`).set({ state: 'available', name: 'Battle', adventurers: { a7: ENTRY } });
    });
  });

  it('the owner cannot clear the deny flags', async () => {
    await assertFails(player().ref(`${ADV}/yamlDenied`).remove());
    await assertFails(player().ref(`${ADV}/yamlDenied`).set(false));
    await assertFails(player().ref(`${ADV}/yamlDeniedReason`).remove());
    await assertFails(player().ref(`${ADV}/yamlDeniedAt`).remove());
  });

  it('the owner cannot move or drop the submitted marker', async () => {
    await assertFails(player().ref(`${ADV}/yamlAt`).set(999));
    await assertFails(player().ref(`${ADV}/yamlAt`).remove());
  });

  it('a whole-entry rewrite that drops them is refused too', async () => {
    const rest: Record<string, unknown> = { ...ENTRY };
    delete rest.yamlDenied; delete rest.yamlDeniedReason; delete rest.yamlDeniedAt;
    await assertFails(player().ref(ADV).set(rest));
  });

  it('ordinary owner writes, and recall, still work while denied', async () => {
    await assertSucceeds(player().ref(`${ADV}/statusNote`).set({ text: 'fixing it', timestamp: 1 }));
    await assertSucceeds(player().ref(ADV).remove());
  });

  it('the admin can clear them', async () => {
    await assertSucceeds(admin().ref(`${ADV}/yamlDenied`).remove());
  });
});
// ═════════════════════════════════════════════════════════════════════════════
// Mercenaries on tile slots — only the setSlotMerc callable (Admin SDK) may hire,
// replace or remove one. A tile adventurer entry is otherwise client-writable by
// its owner, so the rules pin each slot's merc against that owner. Removal is the
// case that matters: an owner who could drop their merc could hire help early and
// boot it before settle. Mission seats need no rule — they are server-write-only.
// ═════════════════════════════════════════════════════════════════════════════
describe('tile slot mercs — owner cannot hire, swap or shed one from the client', () => {
  const ADV  = `seasons/${CASINO}/tiles/B2/adventurers/a1`;
  const MERC = { playerId: OTHER_UID, playerName: 'Player Two', since: 1 };

  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.database();
      await db.ref(`seasons/${CASINO}/players/${PLAYER_UID}/adventurers/a1`).set({ firstName: 'A', lastName: 'B' });
      await db.ref(`seasons/${CASINO}/tiles/B2`).set({
        state: 'inprogress', name: 'Battle',
        adventurers: {
          a1: {
            advId: 'a1', owner: PLAYER_UID, ownerName: 'Player One', name: 'A B', cls: 'fighter',
            slots: [{ name: 's0', game: 'g', merc: MERC }, { name: 's1', game: 'g' }],
          },
        },
      });
    });
  });

  it('the owner can still edit their slots, the merced one included', async () => {
    await assertSucceeds(player().ref(`${ADV}/slots/1/status`).set('In-Progress'));
    await assertSucceeds(player().ref(`${ADV}/slots/0/status`).set('In-Progress'));
  });

  it('the owner cannot remove or replace the merc', async () => {
    await assertFails(player().ref(`${ADV}/slots/0/merc`).remove());
    await assertFails(player().ref(`${ADV}/slots/0/merc/playerId`).set(PLAYER_UID));
  });

  it('the owner cannot hire one directly either', async () => {
    await assertFails(player().ref(`${ADV}/slots/1/merc`).set(MERC));
  });

  it('the owner cannot drop the merced slot, the slot list, or the adventurer', async () => {
    await assertFails(player().ref(`${ADV}/slots`).set([{ name: 's1', game: 'g' }]));
    await assertFails(player().ref(`${ADV}/slots/0`).remove());
    await assertFails(player().ref(`${ADV}/slots`).remove());
    await assertFails(player().ref(ADV).remove());
  });

  it('the owner cannot clear a slot’s claimed flag (it bars passing a claimed slot to a merc)', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.database().ref(`${ADV}/slots/1/claimed`).set(true);
    });
    await assertFails(player().ref(`${ADV}/slots/1/claimed`).remove());
    await assertFails(player().ref(`${ADV}/slots/1`).set({ name: 's1', game: 'g' }));
    await assertSucceeds(player().ref(`${ADV}/slots/1/status`).set('In-Progress'));
  });

  it('the admin can remove a merc', async () => {
    await assertSucceeds(admin().ref(`${ADV}/slots/0/merc`).remove());
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Claiming a kicked tile slot — a tile claim is a CLIENT write (delete the open
// slot + create the adventurer, atomically), so the rules are the enforcement.
// Barred: a player kicked off this tile (`kickedPlayers/{uid}` — it's the game
// they abandoned), and a restricted player (a claim is extra capacity).
// ═════════════════════════════════════════════════════════════════════════════
describe('tile claims — kicked and restricted players are refused', () => {
  const TILE = `seasons/${CASINO}/tiles/C2`;

  const claim = (db: ReturnType<typeof player>, uid: string) => db.ref().update({
    [`${TILE}/claimableSlots/open1`]: null,
    [`${TILE}/adventurers/a9`]: {
      advId: 'a9', owner: uid, ownerName: uid, name: 'A B', cls: 'fighter',
      slots: [{ name: 's', game: 'g', claimed: true }],
    },
  });

  beforeEach(async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.database();
      for (const uid of [PLAYER_UID, OTHER_UID]) {
        await db.ref(`seasons/${CASINO}/players/${uid}/adventurers/a9`).set({ firstName: 'A', lastName: 'B' });
      }
      await db.ref(TILE).set({
        state: 'inprogress', name: 'Battle',
        claimableSlots: { open1: [{ name: 's', game: 'g' }] },
        kickedPlayers: { [PLAYER_UID]: { at: 1, name: 'Player One' } },
      });
    });
  });

  // ⚠ S2 CHANGED THE MECHANISM, NOT THE POLICY. Claiming a tile slot now goes
  // through the `claimChallengeSlot` callable (§0.5.2), so the client write below is
  // refused for EVERY player — kicked, restricted or ordinary alike. The rule here no
  // longer discriminates between them, and the three refusals that follow would still
  // pass with the kicked/restricted terms deleted.
  //
  // So do NOT read this block as proof the policy works. The live enforcement is in
  // `claimChallengeSlot`, which refuses a kicked or restricted claimant itself,
  // because the Admin SDK bypasses every rule in this file. These tests pin the
  // belt — defence if the .write is ever relaxed — and the braces are in the
  // callable.
  it('NO client can claim — creation is server-only on this season model', async () => {
    await assertFails(claim(other(), OTHER_UID));
  });

  it('the player kicked off this tile cannot claim back in', async () => {
    await assertFails(claim(player(), PLAYER_UID));
  });

  it('…nor just delete the open slot', async () => {
    await assertFails(player().ref(`${TILE}/claimableSlots/open1`).remove());
  });

  it('a restricted player cannot claim', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await ctx.database().ref(`seasons/${CASINO}/players/${OTHER_UID}/restricted`).set(true);
    });
    await assertFails(claim(other(), OTHER_UID));
  });
});
