import { onRequest, onCall, HttpsError } from 'firebase-functions/v2/https';
import { onValueWritten, onValueCreated } from 'firebase-functions/v2/database';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getDatabase, ServerValue } from 'firebase-admin/database';
import { getStorage } from 'firebase-admin/storage';
import { defineSecret } from 'firebase-functions/params';
import {
  type DeckCard, type CasinoStats, type GambitDef, type GambitCard, type CasinoDeckChoice, type CasinoGame,
  CASINO_START_STATS,
  CASINO_GAMES, CASINO_GAME_ORDER, seatSpend, potContribution, drawCommunity, holdemPool, rollTableSetup,
  initialDealCount, selectCommitted, gambitCasinoGold,
  GAMBIT_DEFS_BY_ID, DECK_VARIANTS,
  buildDeck, shuffle, makeDrawableDeck,
  handStake, applyGambit, rollCasinoOdds, cardsToSlots,
  makeGambitDeck, gambitOfferable, buildGambitDeck,
  deckChoiceOf, applyDeckBoost, isFinale, holdsMissionClaim,
  FINALE_BOARD_CARDS, FINALE_ROW_REELS, FINALE_MAX_REROLL_REELS, FINALE_REBUY_GOLD,
  FINALE_ROWS, applyReelRespin, finaleBoardCost, finaleRowIndices, finaleSlotDetails,
  finaleOwnGold, finaleSeatGold, sumStars, starsFor, finaleBoardRefusal, repickPool, repickLockedCount,
} from './casinoEngine';
import {
  sp, secret, getConfig, seasonInfo, seasonBoard, BOARD_HAS_BOSS, isDraftSeason, resolveWriteSeason, tickableSeasons,
  type SeasonShell,
} from './seasonPaths';
import { normalizeGameName, gameKey, handleKey, apSlotKey } from './profileKeys';

// Season gold economy — MUST mirror CASINO_START_GOLD / CASINO_GOLD_FLOOR /
// MAP_START_GOLD in src/lib/constants.ts (dual-copy, like ITEM_COSTS and the
// casino engine). See that file for why the map and casino figures are separate
// constants rather than one shared 500.
const CASINO_START_GOLD = 500;  // fresh casino player's starting balance
const CASINO_GOLD_FLOOR = 250;  // weekly top-up brings anyone below this up to it
const MAP_START_GOLD    = 500;  // fresh map-season (S2) player; no top-up exists there

initializeApp();

const discordClientSecret = defineSecret('DISCORD_CLIENT_SECRET');

// ── Adventurer name/class pools (mirrors src/lib/constants.ts) ────────────────
const ADV_NAMES_FIRST = [
  'Aldric', 'Serana', 'Torvin', 'Mira', 'Dax', 'Lyra', 'Borin', 'Sylva',
  'Kael', 'Thessia', 'Oryn', 'Veda', 'Gareth', 'Nyx', 'Fenn', 'Isolde',
  'Caspian', 'Thalia', 'Riven', 'Vesper', 'Emric', 'Wren', 'Draven', 'Elara',
  'Caius', 'Branwen', 'Zephyr', 'Tarrin', 'Phaedra', 'Jorvin', 'Celeste', 'Rook',
  'Elowen', 'Hadeon', 'Solia', 'Corvus', 'Mirela', 'Dusk', 'Zinnia', 'Tybalt',
];
const ADV_NAMES_LAST = [
  'Stonefist', 'Ashveil', 'Ironwood', 'Dawnwhisper',
  'Greymantle', 'Blackthorn', 'Swiftarrow', 'Moonforge',
  'Emberveil', 'Shadowmend', 'Stormcaller', 'Nighthollow',
  'Firesong', 'Silverthorn', 'Ravenwing', 'Cinderspire',
  'Frosthollow', 'Starfall', 'Ashenbrow', 'Coppergate',
  'Galesong', 'Embercroft', 'Runeblade', 'Oakheart',
  'Brightholm', 'Coldwater', 'Wildstride',
];
const ADV_CLASSES = [
  'Warrior', 'Mage', 'Rogue', 'Cleric', 'Ranger', 'Paladin', 'Bard', 'Druid',
];

// ── Season player records ─────────────────────────────────────────────────────

/**
 * Create a player's record for one season, shaped for that season's shell:
 * a casino season is gold-only (no adventurers/XP/feats), a map season gets the
 * full RPG record. Callers must check the record doesn't already exist.
 */
async function createSeasonPlayer(
  db: ReturnType<typeof getDatabase>,
  seasonId: string,
  shell: SeasonShell,
  uid: string,
  identity: { displayName: string; discordHandle?: string | null; avatarHash?: string | null },
): Promise<void> {
  const base = {
    id:          uid,
    displayName: identity.displayName,
    joinedAt:    Date.now(),
    ...(identity.discordHandle != null ? { discordHandle: identity.discordHandle } : {}),
    ...(identity.avatarHash    != null ? { avatarHash:    identity.avatarHash    } : {}),
  };

  const ref = db.ref(sp(seasonId, `players/${uid}`));
  if (shell === 'casino') {
    await ref.set({ ...base, gold: CASINO_START_GOLD });
    return;
  }

  const advId     = `${uid}_adv_1`;
  const firstName = ADV_NAMES_FIRST[Math.floor(Math.random() * ADV_NAMES_FIRST.length)];
  const lastName  = ADV_NAMES_LAST[Math.floor(Math.random() * ADV_NAMES_LAST.length)];
  const cls       = ADV_CLASSES[Math.floor(Math.random() * ADV_CLASSES.length)];
  await ref.set({
    ...base,
    xp:          0,
    // Was 0 through S1, where gold was purely earned. S2 charges for its
    // companion-capture missions, so a new player starts able to run one.
    gold:        MAP_START_GOLD,
    adventurers: { [advId]: { id: advId, firstName, lastName, cls, busy: false, busyTile: null } },
    inventory:   {},
  });
}

/**
 * Give the caller a player record in the season they're actually looking at.
 *
 * exchangeDiscordCode only creates a record at Discord sign-in, and only for
 * whatever season was active THEN — so an already-signed-in player (restored
 * session), a season cutover, or an admin/alpha previewing a draft all land in a
 * season with no record and no gold. Idempotent; safe to call on every load.
 */
export const ensureSeasonPlayer = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { seasonId: reqSeason } = request.data as { seasonId?: string };

  const db = getDatabase();
  const { seasonId, status, shell } = await resolveWriteSeason(uid, reqSeason, db);

  // Archived seasons are frozen history — never mint a record into one.
  if (status === 'archived') return { created: false };

  const existing = await db.ref(sp(seasonId, `players/${uid}/id`)).get();
  if (existing.exists()) return { created: false };

  // Identity lives on the cross-season profile stub written at sign-in.
  const profSnap = await db.ref(`profiles/players/${uid}`).get();
  const prof = (profSnap.val() ?? {}) as { displayName?: string; discordHandle?: string | null; avatarHash?: string | null };

  await createSeasonPlayer(db, seasonId, shell, uid, {
    displayName:   prof.displayName ?? 'Unknown',
    discordHandle: prof.discordHandle ?? null,
    avatarHash:    prof.avatarHash ?? null,
  });
  return { created: true };
});

// ── Boss coord computation (mirrors src/lib/tileGen.ts) ───────────────────────
const ROWS = 5, COLS = 7;
const CORNER_POSITIONS: [number, number][] = [
  [0,        0       ],
  [0,        COLS - 1],
  [ROWS - 1, 0       ],
  [ROWS - 1, COLS - 1],
];

function seededShuffleFirst(arr: [number, number][], seed: number): [number, number] {
  const a = [...arr];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) & 0xffffffff;
    const j = Math.abs(s) % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a[0];
}

function bossCoordFromSeed(seed: number): string {
  const [r, c] = seededShuffleFirst(CORNER_POSITIONS, seed ^ 0xDEADBEEF);
  return `${String.fromCharCode(65 + c)}${r + 1}`;
}

// ── Elemental orb → boss traits (mirrors src/lib/constants.ts) ────────────────
const ELEMENTAL_ORB_TRAITS: Record<string, string[]> = {
  fire:  ['cursed', 'stunning'],
  air:   ['aerial', 'agile'],
  water: ['camouflage', 'taunt'],
  earth: ['enduring', 'sturdy'],
};
// Traits removable even while boss is in-progress (game already locked)
const BOSS_SOFT_TRAITS = new Set(['camouflage', 'enduring']);

// Firebase Admin SDK may return numeric-keyed data as a sparse JS array; for-of
// on a sparse array yields undefined for holes.  Object.values skips holes
// (and also handles plain objects), so use it unconditionally.
function normalizeArray<T>(val: T[] | Record<string, T> | undefined | null): T[] {
  if (!val) return [];
  return Object.values(val) as T[];
}

interface DiscordTokenResponse {
  access_token: string;
}

interface DiscordUser {
  id: string;
  username: string;
  global_name: string | null;
  avatar: string | null;
}

export const exchangeDiscordCode = onRequest(
  { secrets: [discordClientSecret], cors: ['https://rpelago.brisbe.org', 'http://localhost:5173'] },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') {
      res.status(405).json({ error: 'Method not allowed' });
      return;
    }

    const { code, redirectUri } = req.body as { code?: string; redirectUri?: string };

    if (!code || !redirectUri) {
      res.status(400).json({ error: 'Missing code or redirectUri' });
      return;
    }

    try {
      console.log('Exchanging code — client_id:', process.env.DISCORD_CLIENT_ID, 'redirect_uri:', redirectUri);
      const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id:     process.env.DISCORD_CLIENT_ID ?? '',
          client_secret: discordClientSecret.value(),
          grant_type:    'authorization_code',
          code,
          redirect_uri:  redirectUri,
        }).toString(),
      });

      if (!tokenRes.ok) {
        const body = await tokenRes.text();
        res.status(500).json({ error: `Discord token exchange failed: ${body}` });
        return;
      }

      const { access_token } = await tokenRes.json() as DiscordTokenResponse;

      const userRes = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${access_token}` },
      });

      if (!userRes.ok) {
        res.status(500).json({ error: 'Failed to fetch Discord user info' });
        return;
      }

      const discordUser = await userRes.json() as DiscordUser;
      const uid         = `discord_${discordUser.id}`;
      const displayName = discordUser.global_name ?? discordUser.username;
      const db          = getDatabase();

      // ── BAN GATE ───────────────────────────────────────────────────────────
      // This is the ONLY place a Firebase identity is minted from a Discord
      // login, so it is the only place a ban can be made pre-emptive. Everything
      // below — the Auth account, the custom token, the global profile stub, the
      // handleIndex entry, the season player record — is skipped entirely, so a
      // banned ID leaves no trace in the system rather than being muted inside
      // it. Keyed on the immutable snowflake, so renaming on Discord doesn't
      // shake the ban. Deliberately BEFORE createUser: adminSetPlayerDisabled
      // can only act on an account that already exists.
      const banSnap = await db.ref(`config/bannedDiscordIds/${discordUser.id}`).get();
      if (banSnap.exists()) {
        const ban = banSnap.val() as { reason?: string };
        // Record the attempt (and the current handle) so admin can see a banned
        // account still knocking. Best-effort — never block the rejection on it.
        await db.ref(`config/bannedDiscordIds/${discordUser.id}`).update({
          lastAttemptAt: Date.now(),
          handle:        discordUser.username ?? null,
        }).catch(() => { /* non-fatal */ });
        console.warn(`[ban] Rejected sign-in for banned Discord ID ${discordUser.id} (${discordUser.username})`);
        res.status(403).json({
          error: ban.reason
            ? `This Discord account is not permitted to join RPelago. Reason: ${ban.reason}`
            : 'This Discord account is not permitted to join RPelago.',
          banned: true,
        });
        return;
      }

      try {
        await getAuth().updateUser(uid, { displayName });
      } catch {
        await getAuth().createUser({ uid, displayName });
      }

      const customToken = await getAuth().createCustomToken(uid, { discordId: discordUser.id });

      // Write a minimal profile stub so the profile site can show an identity card
      // and empty state even before the player completes any tiles.
      const profileRef = db.ref(`profiles/players/${uid}`);
      const [joinedSnap, firstEventSnap] = await Promise.all([
        profileRef.child('joinedAt').get(),
        profileRef.child('firstEvent').get(),
      ]);
      const stub: Record<string, unknown> = {
        id:            uid,
        displayName,
        discordHandle: discordUser.username,
        avatarHash:    discordUser.avatar,
      };
      if (!joinedSnap.exists())    stub.joinedAt   = Date.now();
      if (!firstEventSnap.exists()) stub.firstEvent = null;
      await profileRef.update(stub);
      if (discordUser.username) {
        await db.ref(`profiles/handleIndex/${discordUser.username.replace(/\./g, '_')}`).set(uid);
      }

      // Create or update the ACTIVE SEASON's player record via admin SDK
      // (bypasses security rules). The record shape depends on the season's
      // shell: a casino season has no adventurers/XP/feats, just gold; a map
      // season gets the full RPG record. Blocking on this before returning the
      // token guarantees the record exists the moment the client signs in.
      const config      = await getConfig(db);
      const seasonId    = config.activeSeasonId;
      const shell: SeasonShell = seasonInfo(config, seasonId)?.shell ?? 'map';
      const gamePlayerRef = db.ref(sp(seasonId, `players/${uid}`));
      const [gameExistsSnap, gameJoinedSnap] = await Promise.all([
        gamePlayerRef.child('id').get(),
        gamePlayerRef.child('joinedAt').get(),
      ]);

      if (!gameExistsSnap.exists()) {
        // New user this season — create the record for the season's shell.
        await createSeasonPlayer(db, seasonId, shell, uid, {
          displayName,
          discordHandle: discordUser.username,
          avatarHash:    discordUser.avatar,
        });
      } else {
        // Returning user — refresh Discord identity fields.
        const gameUpdates: Record<string, unknown> = {
          [sp(seasonId, `players/${uid}/discordHandle`)]: discordUser.username,
          [sp(seasonId, `players/${uid}/avatarHash`)]:    discordUser.avatar,
        };
        if (!gameJoinedSnap.exists()) {
          gameUpdates[sp(seasonId, `players/${uid}/joinedAt`)] = Date.now();
        }
        await db.ref().update(gameUpdates);
      }

      res.json({ customToken, displayName, uid, discordHandle: discordUser.username, avatarHash: discordUser.avatar });
    } catch (err) {
      console.error('exchangeDiscordCode error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  },
);

// ── Shop item costs and names (mirrors src/lib/constants.ts SHOP_ITEMS) ───────
const ITEM_COSTS: Record<string, number> = {
  map:                    250,
  scroll_of_magnetism:   1000,
  scroll_of_generosity:  1000,
  coat_of_many_colors:    750,
  wand_of_piercing:       300,
  throwing_dagger:        400,
  ring_of_resistance:     500,
  warhammer:              600,
};

// Items that cannot be purchased more than once
const NON_CONSUMABLE_ITEMS = new Set(['coat_of_many_colors', 'wand_of_piercing', 'throwing_dagger', 'ring_of_resistance', 'warhammer']);

// ── purchaseShopItem ──────────────────────────────────────────────────────────
export const purchaseShopItem = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { itemId, coord, seasonId: reqSeason } = request.data as { itemId?: string; coord?: string; seasonId?: string };
  if (!itemId) throw new HttpsError('invalid-argument', 'Missing itemId.');

  const uid = request.auth.uid;
  const db  = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);

  // `coord` is OPTIONAL as of §1.8. With one, this is an S1 town shop and the tile
  // names which of the four it is; without one, it is S2's single global shop at a
  // fixed path. Keyed off the request rather than off a board lookup so the server
  // needs no mirror of `BOARD_SPECS` — the caller either has a shop tile or does
  // not, and S2's client never sends a coord.
  let stocked: string[];
  if (coord) {
    const tileSnap = await db.ref(sp(seasonId, `tiles/${coord}`)).get();
    if (!tileSnap.exists()) throw new HttpsError('not-found', 'Tile not found.');

    const shopId = (tileSnap.val() as { shopId?: string }).shopId;
    if (!shopId) throw new HttpsError('failed-precondition', 'No shop at this tile.');

    const shopSnap = await db.ref(sp(seasonId, `shops/${shopId}`)).get();
    if (!shopSnap.exists()) throw new HttpsError('not-found', 'Shop not found.');
    stocked = (shopSnap.val() as { itemIds?: string[] }).itemIds ?? [];
  } else {
    const shopSnap = await db.ref(sp(seasonId, 'shop')).get();
    if (!shopSnap.exists()) throw new HttpsError('not-found', 'This season has no shop.');
    stocked = (shopSnap.val() as { itemIds?: string[] }).itemIds ?? [];
  }

  if (!stocked.includes(itemId))
    throw new HttpsError('failed-precondition', 'Item not sold at this shop.');

  const cost = ITEM_COSTS[itemId];
  if (cost == null) throw new HttpsError('not-found', 'Unknown item.');

  type PlayerData = { displayName: string; gold: number; inventory?: Record<string, number>; disabled?: boolean };

  const playerSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  const snapData = playerSnap.val() as PlayerData;

  let abortReason = 'Purchase failed. Please try again.';
  const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
    (current: PlayerData | null) => {
      const data = current ?? snapData;
      if (data.disabled) { abortReason = 'Account restricted.'; return undefined; }
      if (data.gold < cost) { abortReason = 'Not enough gold.'; return undefined; }
      if (NON_CONSUMABLE_ITEMS.has(itemId) && (data.inventory?.[itemId] ?? 0) > 0) {
        abortReason = 'Item already owned.'; return undefined;
      }
      return {
        ...data,
        gold:      data.gold - cost,
        inventory: { ...(data.inventory ?? {}), [itemId]: (data.inventory?.[itemId] ?? 0) + 1 },
      };
    },
  );

  if (!committed) throw new HttpsError('failed-precondition', abortReason);

  return { success: true };
});

// ── purchaseShopOrb — REMOVED (map plan §1.8) ─────────────────────────────────
//
// S1 sold two of the nine orbs from town shops. S2 sources every orb from an
// elite drop, so there is nothing to buy and the callable is gone rather than
// left deployed and unreachable.
//
// S1 is archived, not deleted, so its town panels still RENDER their orb slot —
// as a record of who claimed it, with no purchase control. An archived season is
// read-only, so that is the correct presentation there regardless.

// ── onTileComplete ────────────────────────────────────────────────────────────

// A player who racked up this many official-report Problem incidents on a world
// gets an auto profile warning when that world completes.
const STATUS_INCIDENT_WARN_THRESHOLD = 5;

interface AdvEntry {
  owner:    string;
  ownerName: string;
  slots?: Array<{ game?: string }>;
}

interface PlayerRecord {
  displayName:   string;
  discordHandle?: string;
  avatarHash?:   string | null;
  joinedAt?:     number;
  xp?:           number;
  gold?:         number;
}

export const onTileComplete = onValueWritten(
  'seasons/{seasonId}/tiles/{coord}/state',
  async (event) => {
    const prevState = event.data.before.val() as string | null;
    const newState  = event.data.after.val()  as string | null;

    // Only act on the transition into 'complete'; ignore re-writes to an already-complete tile.
    if (newState !== 'complete' || prevState === 'complete') return;

    const seasonId = event.params.seasonId;
    const coord    = event.params.coord;
    const db       = getDatabase();

    // Drop the room(s)' per-slot telemetry — see onMissionComplete. Ahead of the
    // draft guard: a playtest season's samples need clearing just the same.
    await db.ref(`roomTelemetry/${seasonId}/tiles/${coord}`).remove();

    // Never write real player history from a draft season being playtested.
    if (await isDraftSeason(seasonId, db)) return;

    // Read tile adventurers and all player records in parallel.
    // tile.adventurers at completion is the canonical claim list: players freed early
    // (slot completion) remain listed here; players who explicitly recalled do not.
    const [advSnap, playersSnap, tileMetaSnap] = await Promise.all([
      db.ref(sp(seasonId, `tiles/${coord}/adventurers`)).get(),
      db.ref(sp(seasonId, 'players')).get(),
      db.ref(sp(seasonId, `tiles/${coord}`)).get(),
    ]);

    if (!advSnap.exists()) return;

    const adventurers = advSnap.val() as Record<string, AdvEntry>;
    const players     = playersSnap.val() as Record<string, PlayerRecord> | null;
    const tileMeta    = tileMetaSnap.val() as { name?: string; statusIncidents?: Record<string, number> } | null;

    // Group adventurers by owner; collect each owner's normalized game names.
    const byOwner = new Map<string, Set<string>>();
    for (const adv of Object.values(adventurers)) {
      if (!byOwner.has(adv.owner)) byOwner.set(adv.owner, new Set());
      const games = byOwner.get(adv.owner)!;
      for (const slot of normalizeArray(adv.slots)) {
        if (slot.game?.trim()) games.add(normalizeGameName(slot.game));
      }
    }

    // Batch-read each player's current firstEvent so we only set it when null —
    // preserving a firstEvent from a different event that happened earlier.
    const playerIds = [...byOwner.keys()];
    const firstEventSnaps = await Promise.all(
      playerIds.map(uid => db.ref(`profiles/players/${uid}/firstEvent`).get()),
    );
    const firstEventMap = new Map(
      playerIds.map((uid, i) => [uid, firstEventSnaps[i].val() as string | null]),
    );

    const profileUpdates: Record<string, unknown> = {};

    for (const [playerId, games] of byOwner) {
      const player = players?.[playerId];
      if (!player) continue;

      const base = `profiles/players/${playerId}`;

      // Identity — refreshed on every tile so handle/avatar stay current.
      profileUpdates[`${base}/id`]            = playerId;
      profileUpdates[`${base}/displayName`]   = player.displayName;
      profileUpdates[`${base}/discordHandle`] = player.discordHandle ?? null;
      profileUpdates[`${base}/avatarHash`]    = player.avatarHash    ?? null;
      profileUpdates[`${base}/joinedAt`]      = player.joinedAt      ?? null;

      // Only set firstEvent when it hasn't been claimed by an earlier event.
      if (!firstEventMap.get(playerId)) {
        profileUpdates[`${base}/firstEvent`] = seasonId;
      }

      // XP — reflect current value at the moment of tile completion.
      profileUpdates[`${base}/events/${seasonId}/xp`] = player.xp ?? 0;

      // Tiles — ServerValue.increment avoids read-modify-write race conditions.
      profileUpdates[`${base}/events/${seasonId}/tiles`] = ServerValue.increment(1);

      // Games — keyed record (encodedName → true) so each game write is atomic;
      // no pre-read needed and concurrent tile completions don't stomp each other.
      for (const g of games) {
        profileUpdates[`${base}/events/${seasonId}/games/${gameKey(g)}`] = true;
      }

      // Handle index — lets the profile site resolve /p/<handle> to a UID.
      // handleKey() swaps the '.' a Discord handle may carry for '_', since '.'
      // is not a legal Firebase key character.
      if (player.discordHandle) {
        profileUpdates[`profiles/handleIndex/${handleKey(player.discordHandle)}`] = playerId;
      }

      // Auto profile warning for repeated status-report Problems on this challenge.
      const incidents = tileMeta?.statusIncidents?.[playerId] ?? 0;
      if (incidents >= STATUS_INCIDENT_WARN_THRESHOLD) {
        const wKey = db.ref(sp(seasonId, `players/${playerId}/warnings`)).push().key!;
        profileUpdates[sp(seasonId, `players/${playerId}/warnings/${wKey}`)] = {
          timestamp: Date.now(),
          message: `${tileMeta?.name || coord}: ${incidents} status incidents.`,
          auto: true,
        };
      }
    }

    if (Object.keys(profileUpdates).length > 0) {
      await db.ref().update(profileUpdates);
    }
  },
);

// ── onOrbAcquired ─────────────────────────────────────────────────────────────
// Removes boss traits when an elemental orb is first acquired, regardless of
// which client or Cloud Function wrote the orb. Soft traits (camouflage,
// enduring) are skipped if the boss is already in-progress (YAML locked).
//
// ⚠️ Boss boards only. `bossCoordFromSeed` is S1 geometry, and S2 has no boss but
// still writes `orbState` on every Elite completion — without this guard each orb
// stripped traits off whichever S2 tile sat on the computed S1 corner.

export const onOrbAcquired = onValueCreated(
  'seasons/{seasonId}/orbState/{orbId}',
  async (event) => {
    const seasonId = event.params.seasonId;
    const orbId    = event.params.orbId;
    const traitIds = ELEMENTAL_ORB_TRAITS[orbId];
    if (!traitIds) return; // not an elemental orb

    const db = getDatabase();

    const board = seasonBoard(await getConfig(db), seasonId);
    if (!board || !BOARD_HAS_BOSS[board]) return;

    const metaSnap = await db.ref(sp(seasonId, 'meta')).get();
    if (!metaSnap.exists()) return;
    const seed      = (metaSnap.val() as { seed: number }).seed;
    const bossCoord = bossCoordFromSeed(seed);

    const bossSnap = await db.ref(sp(seasonId, `tiles/${bossCoord}`)).get();
    if (!bossSnap.exists()) return;
    const boss = bossSnap.val() as { state: string; traits?: Record<string, { value: number }> };
    if (boss.state === 'complete') return;

    const isInProgress = boss.state === 'inprogress';
    const next: Record<string, { value: number }> = { ...(boss.traits ?? {}) };
    let changed = false;

    for (const traitId of traitIds) {
      if (isInProgress && !BOSS_SOFT_TRAITS.has(traitId)) continue;
      if (traitId in next) { delete next[traitId]; changed = true; }
    }

    if (!changed) return;
    await db.ref(sp(seasonId, `tiles/${bossCoord}/traits`)).set(
      Object.keys(next).length > 0 ? next : null,
    );
  },
);

// ── pruneActivityLog ──────────────────────────────────────────────────────────
// Fires on every new activity log entry and trims the log to 25 entries.

export const pruneActivityLog = onValueCreated(
  'seasons/{seasonId}/activityLog/{entryId}',
  async (event) => {
    const seasonId = event.params.seasonId;
    const db   = getDatabase();
    const snap = await db.ref(sp(seasonId, 'activityLog')).get();
    if (!snap.exists()) return;
    const keys = Object.keys(snap.val() as Record<string, unknown>).sort();
    const MAX  = 25;
    if (keys.length <= MAX) return;
    const updates: Record<string, null> = {};
    for (const k of keys.slice(0, keys.length - MAX)) updates[sp(seasonId, `activityLog/${k}`)] = null;
    await db.ref().update(updates);
  },
);

// ═══════════════════════════════════════════════════════════════════
// Guildmaster Missions
// ═══════════════════════════════════════════════════════════════════

// ── Mission types (mirrors src/types/index.ts) ────────────────────────────────

type GMMissionType  = 'basic' | 'patrol' | 'casino';
type GMMissionState = 'forming' | 'inprogress' | 'complete';
type TriState = 'on' | 'off' | 'special';
type SlotStatus = 'Unstarted' | 'In-Progress' | '100%' | 'Goaled' | 'Done';

interface GMSlot {
  name:       string;
  game:       string;
  details?:   string;
  status?:    SlotStatus;
  bonusXP?:   number;
  bonusGold?: number;
  lastActivity?: number | null;   // Cheesetracker: STRONG — last server-verified activity
  lastChecked?:  number | null;   // Cheesetracker: WEAK — last manual self-report
  claimed?:         boolean;      // casino: taken over from a vacated seat (pays flat, no deck boost)
  claimedFraction?: number;       // casino: the pot weight this slot arrived with (see src/types)
  claimedFrom?:     string;       // casino: the vacating player's name, for provenance
  merc?:            SlotMerc;     // a mercenary helping on this slot (see setSlotMerc)
}

// Mirrors SlotMerc in src/types/index.ts.
interface SlotMerc {
  playerId:   string;
  playerName: string;
  since:      number;
  by?:        string;
}

// A vacated slot offered up for a replacement. Mirrors ClaimableEntry in
// src/types/index.ts. Kicks write this; voids deliberately write nothing.
interface ClaimableEntry {
  slots:           GMSlot[];
  card?:           DeckCard;   // the ONLY surviving record of the slot's gold value
  potFraction?:    number;     // share of one seat unit this slot carries (1 / lockedCount)
  fromPlayerId?:   string;
  fromPlayerName?: string;
  createdAt?:      number;
}

interface CasinoLogEntry {
  ts:           number;
  uid:          string;
  playerName:   string;
  // 'adminvoid' — killed outright; no replacement possible, pot weight RELEASED
  //               back to the table (raises every survivor's share).
  // 'adminkick' — the AP slot survives and is reopened as a claimable slot; its
  //               pot weight is RESERVED for whoever takes it, unpaid if nobody does.
  event:        'deal' | 'reroll' | 'gambit' | 'lock' | 'fold' | 'playon' | 'adminvoid' | 'adminkick' | 'claim';
  game?:        CasinoGame;
  amount?:      number;
  potAdd?:      number;
  goldSwing?:   number;
  deckChoice?:  CasinoDeckChoice;
  gambitDefId?: string;
  cardName?:    string;           // at 'adminvoid' — the card the host struck
}

interface GMParticipant {
  playerId:     string;
  playerName:   string;
  avatarHash?:  string | null;   // Discord avatar hash, stamped at enlist
  joinedAt:     number;
  slots?:       GMSlot[];
  statusNote?:  { text: string; timestamp: number };
  // casino-only
  startBy?:     number;                    // deadline to start a casino round (epoch ms)
  played?:      boolean;                   // true once the seat is locked (immutable)
  goldSwing?:   number;                    // sum of committed card values
  lockedCards?: DeckCard[];               // the committed cards, made public at lock for the landing
  casinoXp?:   number;                    // XP this seat contributed via gambits
  gambitPlayed?: boolean;                  // true once the gambit phase is resolved for this seat
  gambitOffer?:  string[];                 // the gambit defIds dealt to this seat from the shared deck
  yamlDenied?:       boolean;              // host denied this seat's config; stored YAML deleted, awaiting resubmit
  yamlDeniedReason?: string;
  yamlDeniedAt?:     number;
  gameType?:    'poker' | 'blackjack';     // which game was chosen (for session recovery)
  rerolled?:    boolean;                   // true once the poker reroll has been used
  deck?:        DeckCard[];               // server-held remaining draw deck (cleared at lock)
  hand?:        DeckCard[];               // cards currently in the player's hand
  deckChoice?:  CasinoDeckChoice;         // which deck variant this seat is drawing from this cohort
  holeLocked?:  boolean;                   // Hold 'Em sitting 1: hole cards anted + locked
  playedOn?:    boolean;                   // Hold 'Em sitting 2: paid the play-on and selected
  // Cards held at lock — the fixed denominator for every pot fraction carved off
  // this seat, so repeated voids/kicks each take a consistent 1/lockedCount.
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
  // ── The Finale (mirrors GMParticipant in src/types/index.ts) ────────────────
  /** Which of the three rows this seat took; the kept cards all come from it. */
  finaleRow?:      1 | 2 | 3;
  /** Reels (0–4) the one free reroll respun. Per BOARD — nulled by a fold. */
  finaleRerolled?: number[];
  /**
   * The deck variant the seat's current BOARD was dealt from, stamped by
   * `dealFinaleBoard`. Read it through `deckChoiceOf`, which prefers it over
   * `deckChoice` — the player's standing pick can still move behind a concurrent
   * deal, and pricing a board off a deck it was not built from is a real gold
   * difference (±10%). Nulled by a fold, with the board it describes.
   */
  finaleDeck?:     CasinoDeckChoice;
  /** The 3×5 board, row-major. A secret, spliced on like `hand`/`hole`. */
  board?:          DeckCard[];
}

interface GMMission {
  id:           string;
  type:         GMMissionType;
  series:       number;
  label:        string;
  state:        GMMissionState;
  baseMax:      number;
  xp:           number;
  gp:           number;
  traits?:      Record<string, { value: number }>;
  release:      TriState;
  collect:      TriState;
  hint:         number;
  link?:        string;
  tracker?:     string;
  cheese?:      string;
  roomProgress?: RoomProgress;   // room-pace samples (see the type, below)
  firstJoinAt:  number | null;
  createdAt:    number;
  deployedAt?:  number;
  participants: Record<string, GMParticipant>;
  claimableSlots?: Record<string, GMSlot[]>;
  statusIncidents?: Record<string, number>;   // per-player official-report Problem count
  kickedPlayers?:   Record<string, KickRecord>; // kicked while in progress (see KickRecord)
  // casino-only
  variableReward?: boolean;
  tableUrl?:       string;
  entryCosts?:     { label: string; gold: number }[];
  pot?:            number;
  casinoStats?:    CasinoStats;
  casinoOpenStats?: CasinoStats;                    // the odds rolled at creation, frozen
  casinoOpenPot?:  number;                          // the pot rolled at creation, frozen (for the audit)
  casinoLog?:      Record<string, CasinoLogEntry>;
  casinoGame?:     CasinoGame;                      // which game this table is pinned to
  community?:      DeckCard[];                       // Hold 'Em: shared PUBLIC community cards
  communityDrawnAt?: number;                        // Hold 'Em: phase-2 gate / draw timestamp
  casinoShareUnits?:  number;                       // pot denominator, banked at deploy
  casinoVoidedShare?: number;                       // pot weight released back by voids
  // ── The finale (casinoGame === 'finale') ────────────────────────────────────
  // Mirrors GMMission in src/types/index.ts.
  // Star value per card NAME, FROZEN at creation and the only thing read at
  // settle — computing live would let the finale shift its own tiers as it is
  // played, and a payout could move between a player's spin and settlement.
  finaleStars?:    Record<string, number>;
  // Entry closes and the table deploys at this instant; stands in for
  // gmShouldDeploy, which can never fire for a finale.
  finaleClosesAt?: number;
  // Per-player fold/played history. ⚠️ Held on the MISSION, not the seat: three
  // paths delete a finale seat (stand-down, the startBy sweep, an admin removal)
  // and a counter that left with the seat would hand back a free entry.
  finalePlays?:    Record<string, { folds?: number; played?: boolean }>;
}

// ── Tile types (minimal, mirrors src/types/index.ts) ─────────────────────────

interface TileSlot {
  name:    string;
  status?: SlotStatus;
  room?:   1 | 2;
  merc?:   SlotMerc;
  lastActivity?: number | null;   // Cheesetracker: STRONG — last server-verified activity
  lastChecked?:  number | null;   // Cheesetracker: WEAK — last manual self-report
}

interface TileAdv {
  advId:  string;
  owner:  string;
  room?:  1 | 2;
  slots?: TileSlot[];
}

// Room-pace samples: `{msEpoch: {done, total}}`, summed over a cheese room's games
// by `tickSlotStatuses`. Mirrors RoomProgressSample in src/types/index.ts.
type RoomProgress = Record<string, { done?: number; total?: number }>;

interface Tile {
  state:        string;
  adventurers?: Record<string, TileAdv>;
  traits?:      Record<string, unknown>;
  cheese?:      string;
  cheese2?:     string;
  roomProgress?:  RoomProgress;   // room 1 (or the only room)
  roomProgress2?: RoomProgress;   // room 2 of a bifurcated tile
  publicSlots?: TileSlot[];
  name?:        string;
  statusIncidents?: Record<string, number>;   // per-player official-report Problem count
  kickedPlayers?:   Record<string, KickRecord>; // kicked while in progress (see KickRecord)
}

// Mirrors KickRecord in src/types/index.ts: a player kicked off a world while it
// was in progress. Never cleared — for the rest of that world they may not claim
// its open slots back nor be hired as a merc on it.
interface KickRecord {
  at:    number;
  name?: string;
}

// ── Mission definitions (mirrors src/lib/constants.ts MISSION_DEFS) ──────────

interface MissionDef {
  label:       string;
  baseMax:     number;
  xp:          number;
  gp:          number;
  traits:      Record<string, { value: number }> | null;
  release:     TriState;
  collect:     TriState;
  hint:        number;
  special:     boolean;
  // casino-only
  variableReward?: boolean;
  tableUrl?:       string;
  entryCosts?:     { label: string; gold: number }[];
  potSeed?:        number;
}

// Season-end control is now data-driven: cohort respawn is gated on the season's
// `status` (see gmSpawnAllowed) rather than a hand-flipped constant.

const MISSION_DEFS: Record<GMMissionType, MissionDef> = {
  basic: {
    label:   'Basic Training',
    baseMax: 5,
    xp:      100,
    gp:      0,
    traits:  { sturdy: { value: 150 } },
    release: 'on',
    collect: 'off',
    hint:    8,
    special: true,
  },
  patrol: {
    label:   'Patrol',
    baseMax: 8,
    xp:      50,
    gp:      50,
    traits:  null,
    release: 'on',
    collect: 'off',
    hint:    10,
    special: false,
  },
  casino: {
    label:   'A Night at the Casino',
    baseMax: 6,
    xp:      50,
    gp:      0,
    traits:  null,
    release: 'special',
    collect: 'special',
    hint:    10,
    special: false,
    variableReward: true,
    tableUrl:       '/casino/table',
    // No static entryCosts: gmFreshCasinoTable derives them per game (gmCasinoEntryCosts).
  },
};

function toRoman(n: number): string {
  const vals = [1000,900,500,400,100,90,50,40,10,9,5,4,1];
  const syms = ['M','CM','D','CD','C','XC','L','XL','X','IX','V','IV','I'];
  let result = '';
  for (let i = 0; i < vals.length; i++) {
    while (n >= vals[i]) { result += syms[i]; n -= vals[i]; }
  }
  return result || String(n);
}

// ── Mission logic helpers ─────────────────────────────────────────────────────

function gmDecayWindowMs(m: GMMission): number {
  return m.type === 'casino' ? 36 * 3600_000 : 24 * 3600_000;
}

function gmCurrentMaxSlots(m: GMMission, now: number): number {
  // ⚠️ The finale has NO SEAT CAP and does not decay — it is time-limited instead
  // (`finaleClosesAt`), and the deadline CLOSES THE CAP rather than deploying the
  // table. Infinity while entry is open (rather than a big number) so every
  // `filled >= max` gate is false by construction and no decay step can ever close
  // it; the seated count once entry closes, which is what makes the table read as
  // FULL and is the single change that gives the closing phase its behaviour —
  // `enlistInMission` refuses a late entrant on its own `filled >= max` gate, and
  // gmShouldDeploy becomes reachable but fires only once every seat has locked in.
  // Mirrors currentMaxSlots in src/lib/missionLogic.ts.
  if (isFinale(m)) return gmFinaleEntryClosed(m, now) ? gmFilledCount(m) : Infinity;
  if (m.firstJoinAt == null) return m.baseMax;
  const steps = Math.floor((now - m.firstJoinAt) / gmDecayWindowMs(m));
  return Math.max(1, m.baseMax - steps);
}

function gmFilledCount(m: GMMission): number {
  return Object.keys(m.participants ?? {}).length;
}

// How many missions a player may actively hold a claim on at once. Server copy of
// src/lib/gameLogic.missionClaimCapacity. Un-finished claims live in
// players/{uid}/activeMissions; a settling table (slots done, claim reclaimed) is
// already absent and does not count.
//
// ⚠ THIS IS FLAT WHERE THE CLIENT IS PER-PLAYER. The client now computes
// `1 + advisorCountForLevel(calcLevel(player.xp))` (map plan §1.10). The two agree
// today only because `ADVISOR_LEVELS` is empty, so that expression is always 1.
//
// It was NOT mirrored properly here on purpose: this file has no level math at all
// — no LEVEL_THRESHOLDS, no calcLevel — and adding a third copy of the level curve
// for a feature whose thresholds are still TBD buys nothing but another pair of
// numbers to keep in step.
//
// So the moment ADVISOR_LEVELS gains an entry, this must gain the level math (or
// the advisor must key off something already read here). Until then a client that
// offered a second claim would be refused below with `no-claims-free`.
// `tests/lib/advisor.test.ts` fails if that array is filled without this changing.
const MISSION_CLAIM_CAPACITY = 1;

function heldClaimCount(player: { activeMissions?: Record<string, true> | null }): number {
  return Object.keys(player.activeMissions ?? {}).length;
}

function gmShouldDeploy(m: GMMission, now: number): boolean {
  // The finale takes this ordinary path and needs no branch of its own — that is
  // the point of closing the cap in gmCurrentMaxSlots instead of special-casing the
  // deploy. Before its deadline the cap is Infinity, so this is false by
  // construction; after it, the tests below read exactly the finale's rule: entry
  // has closed (`filled >= max`) AND every seat has locked in. A seat that spun and
  // never locked in HOLDS THE TABLE OPEN indefinitely, deliberately — nobody loses
  // a completed spin to a timer. The player locking in or the host ⊘ voiding the
  // seat clears it; adminForceDeploy is the override.
  if (m.state !== 'forming') return false;
  if (gmFilledCount(m) === 0) return false;
  if (gmFilledCount(m) < gmCurrentMaxSlots(m, now)) return false;
  if (m.type === 'casino') {
    const parts = Object.values(m.participants ?? {});
    if (!parts.every(p => p.played === true)) return false;
  }
  return true;
}

// Has the finale's entry window closed? Mirrors the client `finaleEntryClosed`
// (src/lib/missionLogic.ts).
//
// ⚠️ NOT a deploy trigger. That was its first shape and the old name said so, which
// was wrong: closing entry and deploying are two moments with the table's closing
// phase in between. Entry shuts, the seats that already spun finish choosing a row
// and submitting a config, and only when the last one has locked in does
// gmShouldDeploy fire. Deploying AT the deadline stranded everyone still
// mid-manifest, because mustFinaleSeat requires a `forming` table.
//
// Read by gmCurrentMaxSlots, where it closes the seat cap. It deliberately does not
// test `state`, so it answers the question it is named for at any point in the
// table's life; gmShouldDeploy adds its own state test.
//
// A finale with no `finaleClosesAt` never closes, rather than closing at once: a
// half-written mission must stall visibly instead of shutting its own doors the
// moment the tick first notices it.
function gmFinaleEntryClosed(m: GMMission, now: number): boolean {
  return isFinale(m) && m.finaleClosesAt != null && now >= m.finaleClosesAt;
}

function gmFreshMission(type: GMMissionType, series: number, now: number): Omit<GMMission, 'id'> {
  const def = MISSION_DEFS[type];
  const result: Omit<GMMission, 'id'> = {
    type,
    series,
    label:        def.label,
    state:        'forming',
    baseMax:      def.baseMax,
    xp:           def.xp,
    gp:           def.gp,
    release:      def.release,
    collect:      def.collect,
    hint:         def.hint,
    firstJoinAt:  null,
    createdAt:    now,
    participants: {},
  };
  if (def.traits) result.traits = { ...def.traits };
  // Casino tables are NOT built here — they route through gmFreshCasinoTable
  // (rollTableSetup rolls a variable pot/odds per table). gmFreshMission only ever
  // builds the non-casino cohorts (basic / patrol), which carries into S2 unchanged.
  return result;
}

// Mirror of `missionDisplayLabel` (src/lib/missionLogic.ts) — change both.
function gmMissionLabel(m: GMMission): string {
  // The finale runs ONCE, so it has no cohort to number: "The Finale · Cohort I"
  // reads as a promise of a second one. This is the SERVER copy, and it is the one
  // players see the most of — the deploy notification, the activity log, the
  // slot-removal warning and the status-incident warning are all written here.
  if (isFinale(m)) return m.label;
  const roman = toRoman(m.series);
  return `${m.label} · Cohort ${roman}`;
}

// ── Casino multi-table model (mirror of src/lib/missionLogic.ts) ─────────────
// Keep in sync with casinoEntryCosts / pickNextCasinoGame / freshCasinoTable.

function gmCasinoEntryCosts(game: CasinoGame): { label: string; gold: number }[] {
  const g = CASINO_GAMES[game];
  const costs: { label: string; gold: number }[] = [{ label: 'Ante', gold: g.ante }];
  if (g.reroll) costs.push({ label: 'Reroll',  gold: g.rerollCost });
  if (g.playOn) costs.push({ label: 'Play-on', gold: g.playOn });
  return costs;
}

// Random game among the type(s) with the fewest currently-forming tables, so no
// game can be starved (which would make the all-four-games Coat unearnable).
function gmPickNextCasinoGame(
  missions: Record<string, GMMission> | undefined,
  rng: () => number = Math.random,
): CasinoGame {
  // Keyed off the ROTATION, not off `CasinoGame`, so a game outside it — the
  // finale — can neither be counted here nor be returned as the next table to
  // open. Built from CASINO_GAME_ORDER so the two can never drift.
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

function gmFreshCasinoTable(game: CasinoGame, series: number, now: number, rng: () => number = Math.random): Omit<GMMission, 'id'> {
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
    entryCosts:     gmCasinoEntryCosts(game),
    pot:            setup.pot,
    casinoStats:    setup.stats,
    // Frozen copies of the same roll — gambits mutate casinoStats and antes grow
    // the pot, so both the odds drift and the pot audit measure against these.
    casinoOpenStats: { ...setup.stats },
    casinoOpenPot:   setup.pot,
  };
}

// Next per-game cohort number — a persisted counter, transaction-incremented so
// concurrent table spawns never hand out duplicate cohort numbers.
async function gmNextCasinoSeries(db: ReturnType<typeof getDatabase>, seasonId: string, game: CasinoGame): Promise<number> {
  const res = await db.ref(sp(seasonId, `casinoSeries/${game}`)).transaction((cur: number | null) => (cur ?? 0) + 1);
  return (res.snapshot.val() as number) ?? 1;
}

// New mission cohorts spawn only while the season is draft or active (not while
// closing or archived — that's how a season winds down).
async function gmSpawnAllowed(db: ReturnType<typeof getDatabase>, seasonId: string): Promise<boolean> {
  const info = seasonInfo(await getConfig(db), seasonId);
  return info != null && (info.status === 'active' || info.status === 'draft');
}



// ── Deploy routine ────────────────────────────────────────────────────────────

async function deployMission(seasonId: string, missionId: string, m: GMMission, now: number): Promise<void> {
  const db    = getDatabase();
  const label = gmMissionLabel(m);

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/state`)]:      'inprogress',
    [sp(seasonId, `missions/${missionId}/deployedAt`)]: now,
  };

  // Spawn a replacement cohort on deploy — unless the season is winding down
  // (closing/archived). A casino table spawns a min-count replacement table
  // (holding the open-table count); other mission types spawn a same-type cohort.
  //
  // ⚠️ NEVER behind the finale. It is the season's closer, so spawning a fresh Five
  // Card Draw table as it deploys would reopen the casino in the same instant it
  // shut — and the finale deploys on a TIMER, which is precisely when nobody is
  // watching to delete it. Flipping the season to `closing` beforehand is the
  // operational belt; this guard is the braces, and it is the one that holds at
  // 03:00.
  if (!isFinale(m) && await gmSpawnAllowed(db, seasonId)) {
    const newRef = db.ref(sp(seasonId, 'missions')).push();
    const newId  = newRef.key!;
    if (m.type === 'casino') {
      const msnap    = await db.ref(sp(seasonId, 'missions')).get();
      const missions = (msnap.val() as Record<string, GMMission>) ?? {};
      delete missions[missionId];   // the deploying table is leaving 'forming'
      const game   = gmPickNextCasinoGame(missions);
      const series = await gmNextCasinoSeries(db, seasonId, game);
      updates[sp(seasonId, `missions/${newId}`)] = { ...gmFreshCasinoTable(game, series, now), id: newId };
    } else {
      updates[sp(seasonId, `missions/${newId}`)] = { ...gmFreshMission(m.type, m.series + 1, now), id: newId };
    }
  }

  // Casino: roll the release/collect odds from the settled casinoStats, lock xp/hint,
  // and clear per-seat deck data (no longer needed once deployed).
  if (m.type === 'casino' && m.casinoStats) {
    // Roll from the odds re-derived off the final roster, not the stored running
    // total — the last chance to drop a gambit whose seat has since left (and the
    // repair for tables that lost one before departures reverted it).
    const shell: SeasonShell = seasonInfo(await getConfig(db), seasonId)?.shell ?? 'map';
    const live = liveCasinoStats(m, shell);
    if (live) {
      m.casinoStats = live;
      updates[sp(seasonId, `missions/${missionId}/casinoStats`)] = live;
    }
    // The finale's Release / Collect were CHOSEN by the host at creation (D1) and are
    // already final on the mission, so there is nothing left to roll. Its stats hold
    // chances of 100/0 precisely so that `rollCasinoOdds` would reproduce the pick if
    // it ran — this skip is the tidiness, not the guarantee.
    if (!isFinale(m)) {
      const { releaseOn, collectOn } = rollCasinoOdds(m.casinoStats);
      updates[sp(seasonId, `missions/${missionId}/release`)] = releaseOn ? 'on' : 'off';
      updates[sp(seasonId, `missions/${missionId}/collect`)] = collectOn ? 'on' : 'off';
    }
    updates[sp(seasonId, `missions/${missionId}/hint`)]    = m.casinoStats.hint;
    updates[sp(seasonId, `missions/${missionId}/xp`)]      = m.casinoStats.xp;
    // Bank the pot denominator. Every share at settle is measured in these units,
    // and a voided or kicked seat is DELETED from participants — so counting them
    // later is impossible. Frozen here, at the last moment the roster is complete.
    updates[sp(seasonId, `missions/${missionId}/casinoShareUnits`)] =
      Object.values(m.participants ?? {}).filter(p => p.played).length;
    updates[sp(seasonId, `missions/${missionId}/casinoVoidedShare`)] = 0;
    // Secrets live outside the season tree — clear the DRAW DECK now that the table
    // is live: no reroll, no hit, nothing left to draw once deployed.
    //
    // `hand` and `hole` are deliberately KEPT. They are the re-selection pool, and a
    // seat whose config the host DENIES may re-pick its committed cards even while
    // in progress (resubmitCasinoYaml). Dropping the deck but keeping the hand is
    // what makes that a re-selection and never a fresh draw. The pool is purged when
    // the table settles (completeMission drops the whole secret subtree).
    for (const uid of Object.keys(m.participants ?? {})) {
      updates[secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)] = null;
    }
  }

  // Notify each enrolled participant via push-keyed notification
  for (const uid of Object.keys(m.participants ?? {})) {
    const notifRef = db.ref(sp(seasonId, `notifications/${uid}`)).push();
    updates[sp(seasonId, `notifications/${uid}/${notifRef.key}`)] = {
      type:  'mission_deploy',
      label,
      ts:    now,
    };
  }

  await db.ref().update(updates);

  await db.ref(sp(seasonId, 'activityLog')).push().set({
    timestamp: now,
    type:      'mission_deploy',
    message:   `${label} has deployed.`,
    icon:      '⚜',
  });
}

// A seat's SECRET hand/deck live outside the mission (seasonSecrets/), so removing
// the public participant does NOT clear them. Any path that empties a seat — leave,
// kick — must null these too, or an orphaned hand blocks the seat: `mustCasinoSeat`
// still sees a hand and reports "Finish or fold your current hand first." Enlisting
// clears them defensively as well, so a fresh seat always starts clean.
function clearSeatSecrets(seasonId: string, missionId: string, uid: string): Record<string, null> {
  return {
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]: null,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]: null,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hole`)]: null,
    // The finale's 3×5 board. Listed here for the same reason as the others, though
    // the guard it trips is the finale's own, not `mustCasinoSeat` (which now refuses
    // the finale outright): an orphaned board left by a removed seat would make
    // `dealFinaleBoard` answer "you already have a board" to a player who has just
    // sat back down, locking them out of the spin with no way to clear it.
    [secret(seasonId, `missions/${missionId}/participants/${uid}/board`)]: null,
  };
}

// ── Casino seat arithmetic (void / kick / claim) ──────────────────────────────
//
// A casino seat is three index-aligned things that must always agree: `slots`,
// `lockedCards`, and the `goldSwing` that settlement actually pays. Claimed slots
// live in the same two arrays (so every existing consumer keeps working) but are
// flagged, because they pay differently: a claimed card is worth its face value
// flat, with NO deck boost — the claimant never chose the deck.

interface SeatCard { card: DeckCard; slot: GMSlot; index: number }

/**
 * A seat's cards split into what it was dealt and what it took over from someone
 * else. Both arrays are compacted first: RTDB serialises these as arrays and a
 * past repair can leave a null hole, which would otherwise shift every index.
 */
function splitSeatCards(seat: GMParticipant): { own: SeatCard[]; claimed: SeatCard[]; paired: SeatCard[] } {
  const cards = (seat.lockedCards ?? []).filter(Boolean);
  const slots = (seat.slots ?? []).filter(Boolean);
  const paired: SeatCard[] = [];
  for (let i = 0; i < Math.min(cards.length, slots.length); i++) {
    paired.push({ card: cards[i], slot: slots[i], index: i });
  }
  return {
    own:     paired.filter(p => !p.slot.claimed),
    claimed: paired.filter(p => p.slot.claimed),
    paired,
  };
}

/** Reward for a seat: its own hand takes the deck boost, claimed cards pay flat. */
function seatGoldSwing(seat: GMParticipant, own: SeatCard[], claimed: SeatCard[]): number {
  const boosted = applyDeckBoost(handStake(own.map(p => p.card)), deckChoiceOf(seat));
  return boosted + handStake(claimed.map(p => p.card));
}

/**
 * Reward for a seat at ANY table — the one entry point every writer of `goldSwing`
 * must use.
 *
 * ⚠️ `goldSwing` is a STORED number and settlement pays it verbatim; it is never
 * re-derived from the slots. So a site that computes it the ordinary way for a
 * finale seat does not render something wrong, it pays something wrong. There are
 * four such sites (`lockFinaleResult`, `claimMissionSlot`, `resubmitCasinoYaml`,
 * `adminRemoveCasinoSlot`) and this exists so none of them carries the formula.
 *
 * The finale prices stars, not card gold:
 *   own cards   → (50 + 10 × Σ stars) × deck boost
 *   claimed card → 10 × stars, flat
 *
 * The `own.length > 0` test is what makes §4a's two rules one expression: the +50
 * is the fee for sitting down and spinning, so it survives while the seat holds a
 * single own card and is absent for a PURE CLAIMANT, who never sat down at all.
 * Simplify it to an unconditional base and a claimant collects 50g for a table
 * they never played.
 */
function seatGoldSwingFor(
  m: GMMission, seat: GMParticipant, own: SeatCard[], claimed: SeatCard[],
): number {
  if (!isFinale(m)) return seatGoldSwing(seat, own, claimed);
  return finaleSeatGold(
    m.finaleStars,
    own.map(p => p.card),
    claimed.map(p => p.card),
    deckChoiceOf(seat),
  );
}

/**
 * The denominator for pot fractions carved off this seat. `lockedCount` is stamped
 * at lock; tables locked before it existed fall back to the seat's current own-card
 * count, which makes a full hand worth exactly one unit as it always was.
 */
function seatLockedCount(seat: GMParticipant, own: SeatCard[]): number {
  return seat.lockedCount && seat.lockedCount > 0 ? seat.lockedCount : own.length;
}

/** Pot weight held by slots this seat CLAIMED — each carries the fraction it arrived with. */
function claimedWeight(seat: GMParticipant): number {
  return (seat.slots ?? [])
    .filter(s => s && s.claimed)
    .reduce((sum, s) => sum + (s.claimedFraction ?? 0), 0);
}

/** Pot weight the seat itself holds right now — its surviving own cards, plus anything it claimed. */
function seatTotalWeight(seat: GMParticipant, own: SeatCard[]): number {
  const denom = seatLockedCount(seat, own);
  const ownW  = denom > 0 ? own.length / denom : 0;
  return ownW + claimedWeight(seat);
}

/**
 * Build the claimable entry a KICK leaves behind. The slot is carried whole —
 * name, game, status and both Cheesetracker timestamps — because the Archipelago
 * room already exists and the claimant is adopting a live slot, not creating one.
 */
function makeClaimEntry(
  slot: GMSlot, card: DeckCard | undefined, potFraction: number, seat: GMParticipant, now: number,
): ClaimableEntry {
  // Strip the claim marks: a re-kicked slot is offered fresh, and the next holder's
  // provenance is whoever they took it from now, not the original vacating player.
  const clean: GMSlot = { ...slot };
  delete clean.claimed;
  delete clean.claimedFraction;
  delete clean.claimedFrom;
  // So is the merc: they were hired by the player who just left, and whoever
  // claims the slot picks their own help.
  delete clean.merc;
  return {
    slots: [clean],
    ...(card ? { card } : {}),
    potFraction,
    fromPlayerId:   seat.playerId,
    fromPlayerName: seat.playerName,
    createdAt:      now,
  };
}

// Delete a seat's uploaded Slot-Fill config from Storage. Any path that removes the
// seat's owner — a willing stand-down, an admin kick — or invalidates the submission
// (deny) drops the file, so the host never builds the room from a config whose owner
// has left the table or been rejected. Storage lives outside the RTDB update, so this
// is awaited separately; `ignoreNotFound` makes it a safe no-op when nothing was uploaded.
async function deleteSeatYaml(seasonId: string, missionId: string, uid: string): Promise<void> {
  await casinoBucket().file(`casino/${seasonId}/${missionId}/${uid}.yaml`).delete({ ignoreNotFound: true });
}

// ── Player callables ──────────────────────────────────────────────────────────

export const enlistInMission = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const uid = request.auth.uid;
  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);

  const [playerSnap, missionSnap] = await Promise.all([
    db.ref(sp(seasonId, `players/${uid}`)).get(),
    db.ref(sp(seasonId, `missions/${missionId}`)).get(),
  ]);

  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');

  const player  = playerSnap.val() as { displayName: string; gold: number; avatarHash?: string | null; activeMissions?: Record<string, true> | null; basicTrainingDone?: boolean; disabled?: boolean };
  const mission = missionSnap.val() as GMMission;

  // The finale's entry rules differ from every other table's, but only in ONE
  // gate and one write — see the notes on each below. The rest of this function is
  // already correct for it by construction, which is why there is no second code
  // path here to keep in step.
  const finaleEntry = isFinale(mission);

  if (player.disabled) throw new HttpsError('permission-denied', 'Account restricted.');
  // Pooled claims: block only when every claim is in use. Settling tables (slots
  // done, claim reclaimed) are absent from activeMissions and free a slot here.
  //
  // ⚠️ THE FINALE CONSUMES NO CLAIM and is not rationed by capacity. It is the
  // celebration nobody is excluded from, so a player may enter it however many
  // tables they are already holding — which also means a RESTRICTED player (whose
  // claim is held to world completion, so who is usually at capacity) can enter.
  // Nothing else needs doing for that: restriction is enforced entirely through
  // claim release, and the finale never borrows the claim.
  if (!finaleEntry && heldClaimCount(player) >= MISSION_CLAIM_CAPACITY)
    throw new HttpsError('failed-precondition', 'no-claims-free');
  if (mission.state !== 'forming') throw new HttpsError('failed-precondition', 'Mission is not forming.');
  // ⚠️ ALREADY SEATED. Enlisting writes the participant record WHOLESALE and runs
  // `clearSeatSecrets`, so without this an enlist is a silent reset of a seat the
  // player already holds. On the finale that is an unlimited free respin and it
  // undoes D5 outright: `finalePlays.folds` lives on the MISSION and only
  // `foldFinaleBoard` increments it, so re-entering wipes the board without ever
  // paying — or counting — a fold, and the next `dealFinaleBoard` is free again. On
  // an ordinary table it is worse in a different way: it destroys a LOCKED seat,
  // clearing `played`, `slots`, `lockedCards` and the `goldSwing` settlement pays,
  // for an ante that is already spent. Leaving a table is `standDownFromMission`.
  if (mission.participants?.[uid])
    throw new HttpsError('failed-precondition', 'already-seated');
  if (mission.type === 'basic' && player.basicTrainingDone)
    throw new HttpsError('failed-precondition', 'basic-training-used');
  // This gate now carries the finale's ENTRY DEADLINE, and carries it server-side
  // without a guard of its own: gmCurrentMaxSlots returns Infinity while entry is
  // open (so a finale is never full, however many players enter) and the seated
  // count once it closes (so the next caller is refused). That is why there is no
  // `finaleClosesAt` test here — adding one would be a second copy of the deadline.
  // Only the wording forks, because "full" is a lie about a table with no cap.
  if (gmFilledCount(mission) >= gmCurrentMaxSlots(mission, now))
    throw new HttpsError('failed-precondition',
      finaleEntry ? 'Entry to the finale has closed.' : 'Mission is full.');
  // Gate on the table's FULL finish cost — ante + play-on for Hold 'Em — so a seat
  // can never lock in and then be unable to complete it (and be forced to fold).
  // Also inert for the finale: every cost in CASINO_GAMES.finale is 0, so entry is
  // free and no balance is required. (The 50g rebuy after a fold is charged at the
  // deal, not here — a player who cannot afford it simply keeps the board they have.)
  if (mission.type === 'casino' && mission.casinoGame
      && (player.gold ?? 0) < seatSpend(mission.casinoGame, { playedOn: true }))
    throw new HttpsError('failed-precondition', 'not-enough-gold');
  // ONE PLAY EACH (decision 7). `finalePlays` lives on the mission rather than the
  // seat precisely for this: three paths delete a finale seat — stand-down, the
  // startBy sweep, an admin removal — and a `played` flag that left with the seat
  // would hand back a second free spin. A player swept for idling may re-enter,
  // but their fold count survives too, so the rebuy still applies to them.
  if (finaleEntry && mission.finalePlays?.[uid]?.played)
    throw new HttpsError('failed-precondition', 'finale-already-played');

  const participant: GMParticipant = {
    playerId:   uid,
    playerName: player.displayName,
    joinedAt:   now,
    ...(player.avatarHash ? { avatarHash: player.avatarHash } : {}),
    ...(mission.type === 'casino' ? { startBy: now + 3_600_000 } : {}),
  };

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${uid}`)]:     participant,
    // ⚠️ The finale writes NO `activeMissions` entry — it holds no claim (see
    // `holdsMissionClaim`). Every reader of that node then no-ops for it for free:
    // the early-release syncs, the scheduled tick, and completeMission's idempotent
    // null. Writing one "harmlessly" would silently cost the player a claim they
    // were promised they would keep — and would bar them from the ordinary tables
    // still gathering their final players, which is the whole point of not writing it.
    ...(holdsMissionClaim(mission)
      ? { [sp(seasonId, `players/${uid}/activeMissions/${missionId}`)]: true }
      : {}),
    // A fresh seat starts with no dealt hand — clears any orphan from a prior sit.
    ...clearSeatSecrets(seasonId, missionId, uid),
  };
  if (mission.firstJoinAt == null) {
    updates[sp(seasonId, `missions/${missionId}/firstJoinAt`)] = now;
  }

  await db.ref().update(updates);

  // Re-read updated mission to check if deploy fires
  const updatedSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  const updated = updatedSnap.val() as GMMission;
  if (gmShouldDeploy(updated, now)) {
    await deployMission(seasonId, missionId, updated, now);
  }

  return { success: true };
});

export const standDownFromMission = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const uid = request.auth.uid;
  const db  = getDatabase();
  const { seasonId, shell } = await resolveWriteSeason(uid, reqSeason, db);

  const missionSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');

  const mission = missionSnap.val() as GMMission;
  if (mission.state !== 'forming')
    throw new HttpsError('failed-precondition', 'mission-committed');
  if (!(uid in (mission.participants ?? {})))
    throw new HttpsError('failed-precondition', 'not-a-participant');

  // ⚠️ LEAVING WITH A BOARD IN FRONT OF YOU IS A FOLD, and counting it here is what
  // closes the finale's one real cost. Stand-down deletes the seat and
  // `clearSeatSecrets` wipes the board, so without this a player simply pulls the
  // arm, dislikes the board, stands down, re-enters, and is dealt another FREE one:
  // `dealFinaleBoard` charges off `finalePlays.folds`, which never moved. The
  // `already-seated` guard cannot catch it — the seat is gone by the time they
  // re-enlist — and `finalePlays` living on the MISSION is precisely what lets this
  // outlive the seat.
  //
  // A player who never spun pays nothing: there is no board, so no fold. That is
  // also why the `startBy` idle sweep does not count one — it only ever removes
  // seats that never pulled the arm.
  const finaleSeat = isFinale(mission);
  let finaleFolds: number | null = null;
  if (finaleSeat) {
    const bSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/board`)).get();
    if (((bSnap.val() as DeckCard[] | null) ?? []).length > 0)
      finaleFolds = (mission.finalePlays?.[uid]?.folds ?? 0) + 1;
  }

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${uid}`)]:  null,
    [sp(seasonId, `players/${uid}/activeMissions/${missionId}`)]: null,
    // Clear the secret hand/deck too — otherwise the orphan blocks the next seat.
    ...clearSeatSecrets(seasonId, missionId, uid),
    // A seat that leaves takes its gambit with it — the odds are the cohort's.
    ...revertSeatGambitUpdates(seasonId, missionId, mission, uid, shell),
  };

  if (finaleFolds != null) {
    updates[sp(seasonId, `missions/${missionId}/finalePlays/${uid}/folds`)] = finaleFolds;
    // Logged like a fold at the machine, because that is what it is — and it is the
    // only record of why this player's next board costs them the rebuy.
    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid,
      playerName: mission.participants?.[uid]?.playerName ?? 'Unknown',
      event:      'fold',
      game:       mission.casinoGame,
    });
    updates[logPath] = logEntry;
  }

  const remaining = Object.keys(mission.participants ?? {}).filter(id => id !== uid);
  if (remaining.length === 0) {
    updates[sp(seasonId, `missions/${missionId}/firstJoinAt`)] = null;
  }

  await db.ref().update(updates);
  // Leaving invalidates any submitted config — the seat's owner is gone.
  if (mission.type === 'casino') await deleteSeatYaml(seasonId, missionId, uid);
  return { success: true };
});

export const setMissionParticipantStatusNote = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { missionId, note, seasonId: reqSeason } = request.data as { missionId?: string; note?: string | null; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const uid = request.auth.uid;
  const db  = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);

  const missionSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = missionSnap.val() as GMMission;
  if (!(uid in (mission.participants ?? {})))
    throw new HttpsError('failed-precondition', 'Not a participant.');

  const path = sp(seasonId, `missions/${missionId}/participants/${uid}/statusNote`);
  if (note == null) {
    await db.ref(path).remove();
  } else {
    await db.ref(path).set({ text: note, timestamp: Date.now() });
  }
  return { success: true };
});

/**
 * Per-SLOT status note — the player explaining where one game stands.
 *
 * Distinct from `setMissionParticipantStatusNote` above, which is one note for a
 * whole seat: a five-card seat could never say which game it meant. Both exist.
 *
 * Saving stamps `lastReported` alongside the text in ONE update, so the landing
 * page's idle badge and the report's `stalled` check see the same instant.
 * Clearing deletes the text but deliberately LEAVES `lastReported` — the player
 * did report; deleting the words does not un-ring that bell.
 */
export const setSlotStatusNote = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { missionId, slotIndex, note, ownerId: reqOwner, seasonId: reqSeason } = request.data as {
    missionId?: string; slotIndex?: number; note?: string | null; ownerId?: string; seasonId?: string;
  };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');
  if (typeof slotIndex !== 'number' || !Number.isInteger(slotIndex) || slotIndex < 0)
    throw new HttpsError('invalid-argument', 'Missing or invalid slotIndex.');

  const uid = request.auth.uid;
  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);

  const missionSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = missionSnap.val() as GMMission;

  // By default the note goes on the caller's own seat. A MERC addresses the
  // owner's seat instead, and may write only on the slot they were hired for —
  // they are often the one who knows where the game stands, and their note
  // refreshes `lastReported` for the owner exactly as the owner's would.
  const ownerId = reqOwner ?? uid;
  const seat = mission.participants?.[ownerId];
  if (!seat) throw new HttpsError('failed-precondition', 'Not a participant.');
  // Bounds-check against the seat's OWN slots — a note may only ever be attached
  // to a slot the caller actually holds.
  if (slotIndex >= (seat.slots ?? []).length)
    throw new HttpsError('failed-precondition', 'No such slot on your seat.');
  if (ownerId !== uid && seat.slots?.[slotIndex]?.merc?.playerId !== uid)
    throw new HttpsError('permission-denied', 'You can only note a slot you own or are mercing.');

  const base = sp(seasonId, `missions/${missionId}/participants/${ownerId}/slots/${slotIndex}`);
  const updates: Record<string, unknown> = {};

  if (note == null || note.trim() === '') {
    updates[`${base}/note`] = null;
  } else {
    const text = note.trim().slice(0, 280);
    updates[`${base}/note`]         = { text, timestamp: now };
    updates[`${base}/lastReported`] = now;
  }

  await db.ref().update(updates);
  return { success: true };
});

// ── Mercenaries ──────────────────────────────────────────────────────────────
//
// A merc helps play one slot and takes 60% of its value at settle (the math is
// client-side, in src/lib/mercLogic.ts). The slot stays its owner's in every other
// respect — claim, adventurer, status-report incidents — so this callable only
// ever writes one leaf: `slots/{i}/merc`.
//
// WHO may do WHAT is the whole point of routing this through a callable:
//   • the owner may HIRE, but only onto a slot with no merc yet;
//   • only the admin may REPLACE or REMOVE one.
// Letting the owner remove (or swap out) their own merc would let a player hire
// help early, then boot it near the end and keep the full reward. The admin is the
// escape hatch for a merc that has gone badly.

/** `@Name ` → `name`. Discord usernames are lowercase, but a typed one may not be. */
function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').trim().toLowerCase();
}

interface MercTarget {
  owner:      string;
  slotPath:   string;               // full RTDB path of the slot itself
  slot:       GMSlot;
  merc?:      SlotMerc | null;
  live:       boolean;              // the world is in progress
  ownerSlots: GMSlot[];             // everything the owner holds on this world (for the limits)
  casino:     boolean;
  finale:     boolean;                      // the season's closer — see mercHireBlockers
  kicked?:    Record<string, KickRecord>;   // the world's kickedPlayers
}

// Mirrors MercBlocker / MERC_BLOCKER_TEXT / mercHireBlockers in src/lib/mercLogic.ts
// — a change to one must be made in both. HARD for players, SOFT for the admin.
type MercBlocker = 'claimed' | 'casinoLimit' | 'allSlots' | 'finale' | 'mercRestricted' | 'mercKicked';
const MERC_BLOCKER_TEXT: Record<MercBlocker, string> = {
  claimed:     'This slot was claimed from another player — it can’t be passed on to a merc.',
  casinoLimit: 'Only one slot per casino table can be merced, and another one already is.',
  allSlots:    'At least one of the owner’s slots on this world must stay un-merced.',
  finale:      'The finale is played by the person who spun for it — its slots can’t be merced.',
  mercRestricted: 'That player is restricted and can’t take merc work.',
  mercKicked:     'That player was removed from this world, so they can’t merc on it.',
};
/** Mirrors mercCandidateBlockers: the limits on WHO may be hired. */
function mercCandidateBlockers(
  candidateId: string, candidate: { restricted?: boolean | null }, kicked: Record<string, unknown> | undefined,
): MercBlocker[] {
  const out: MercBlocker[] = [];
  if (candidate.restricted === true) out.push('mercRestricted');
  if (kicked?.[candidateId])         out.push('mercKicked');
  return out;
}
// `finale` is the one blocker here that is about the WORLD rather than the
// arithmetic: the finale's reward is priced in the stars of the cards you
// personally spun for, so handing 60% of it to someone who never pulled the arm
// reads as selling your spin. HARD for players, SOFT for the admin like the rest
// (D3 — the host keeps the right to hire one if something genuinely comes up).
function mercHireBlockers(target: GMSlot, ownerSlots: GMSlot[], casino: boolean, finale = false): MercBlocker[] {
  const live   = ownerSlots.filter(Boolean);
  const others = live.filter(s => !!s.merc).length - (target.merc ? 1 : 0);
  const out: MercBlocker[] = [];
  if (target.claimed)            out.push('claimed');
  if (finale)                    out.push('finale');
  if (casino && others >= 1)     out.push('casinoLimit');
  if (others + 1 >= live.length) out.push('allSlots');
  return out;
}

/** Firebase hands a sparse array back as an object with numeric keys. */
const slotList = <T>(raw: T[] | Record<string, T> | undefined): T[] =>
  !raw ? [] : Array.isArray(raw) ? raw : Object.values(raw);

async function resolveMercTarget(
  db: ReturnType<typeof getDatabase>,
  seasonId: string,
  data: { kind?: string; missionId?: string; ownerId?: string; coord?: string; advId?: string; slotIndex?: number },
): Promise<MercTarget> {
  const { kind, slotIndex } = data;
  if (typeof slotIndex !== 'number' || !Number.isInteger(slotIndex) || slotIndex < 0)
    throw new HttpsError('invalid-argument', 'Missing or invalid slotIndex.');

  // Slots may come back as a dense array or as an object with numeric keys (a
  // sparse array). The client indexes `normalizeSlots(raw)`, i.e. Object.values
  // order, which for integer keys is ascending — so Object.keys gives the same key.
  const keyAt = (raw: unknown): string | null => {
    if (Array.isArray(raw)) return raw[slotIndex] ? String(slotIndex) : null;
    if (raw && typeof raw === 'object') return Object.keys(raw)[slotIndex] ?? null;
    return null;
  };

  if (kind === 'mission') {
    const { missionId, ownerId } = data;
    if (!missionId || !ownerId) throw new HttpsError('invalid-argument', 'Missing missionId or ownerId.');
    const snap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
    if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
    const mission = snap.val() as GMMission;
    const seat = mission.participants?.[ownerId];
    if (!seat) throw new HttpsError('not-found', 'That player is not on this mission.');
    const key = keyAt(seat.slots);
    if (key == null) throw new HttpsError('not-found', 'No such slot.');
    const slot = (seat.slots as unknown as Record<string, GMSlot>)[key];
    return {
      owner:      ownerId,
      slotPath:   sp(seasonId, `missions/${missionId}/participants/${ownerId}/slots/${key}`),
      slot,
      merc:       slot?.merc ?? null,
      live:       mission.state === 'inprogress',
      ownerSlots: slotList(seat.slots),
      casino:     mission.type === 'casino',
      finale:     isFinale(mission),
      kicked:     mission.kickedPlayers,
    };
  }

  if (kind === 'tile') {
    const { coord, advId } = data;
    if (!coord || !advId) throw new HttpsError('invalid-argument', 'Missing coord or advId.');
    const snap = await db.ref(sp(seasonId, `tiles/${coord}`)).get();
    if (!snap.exists()) throw new HttpsError('not-found', 'Challenge not found.');
    const tile = snap.val() as Tile;
    const adv = tile.adventurers?.[advId];
    if (!adv) throw new HttpsError('not-found', 'That adventurer is not on this challenge.');
    const key = keyAt(adv.slots);
    if (key == null) throw new HttpsError('not-found', 'No such slot.');
    const slot = (adv.slots as unknown as Record<string, TileSlot>)[key];
    // A tile pays per OWNER, so the limits count every adventurer of theirs here.
    const ownerSlots = Object.values(tile.adventurers ?? {})
      .filter(a => a.owner === adv.owner)
      .flatMap(a => slotList(a.slots as TileSlot[] | Record<string, TileSlot> | undefined));
    return {
      owner:      adv.owner,
      slotPath:   sp(seasonId, `tiles/${coord}/adventurers/${advId}/slots/${key}`),
      slot:       slot as GMSlot,
      merc:       slot?.merc ?? null,
      live:       tile.state === 'inprogress',
      ownerSlots: ownerSlots as GMSlot[],
      casino:     false,
      finale:     false,          // a tile is never the finale
      kicked:     tile.kickedPlayers,
    };
  }

  throw new HttpsError('invalid-argument', 'kind must be "mission" or "tile".');
}

/**
 * Hire (handle given) or remove (handle null/empty) a merc on one slot.
 * `kind: 'mission'` addresses `{missionId, ownerId, slotIndex}`; `kind: 'tile'`
 * addresses `{coord, advId, slotIndex}` (the owner is read off the adventurer).
 */
export const setSlotMerc = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const data = request.data as {
    kind?: string; missionId?: string; ownerId?: string; coord?: string; advId?: string;
    slotIndex?: number; handle?: string | null; seasonId?: string;
    /** Admin only: proceed past the hiring limits after being warned. */
    confirm?: boolean;
  };

  const uid = request.auth.uid;
  const db  = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, data.seasonId, db);

  const adminSnap = await db.ref('config/adminId').get();
  const isAdmin   = adminSnap.exists() && adminSnap.val() === uid;

  const target = await resolveMercTarget(db, seasonId, data);
  if (!isAdmin && target.owner !== uid)
    throw new HttpsError('permission-denied', 'Only the slot’s owner or the admin can hire a merc for it.');
  if (!target.live)
    throw new HttpsError('failed-precondition', 'Mercs can only be hired while the world is in progress.');

  const handle = typeof data.handle === 'string' ? normalizeHandle(data.handle) : '';

  // ── Remove ── admin only, always.
  if (!handle) {
    if (!isAdmin)
      throw new HttpsError('permission-denied', 'Only the admin can remove a merc.');
    await db.ref(`${target.slotPath}/merc`).remove();
    return { success: true, removed: true };
  }

  // ── Hire ── an owner may not REPLACE an existing merc: swapping one out is a
  // removal with extra steps.
  if (target.merc && !isAdmin)
    throw new HttpsError('failed-precondition', 'This slot already has a merc. Ask the admin to change it.');

  // Resolve the typed handle against this season's players. A season roster is
  // tens of players, so one read beats maintaining an index on a field players
  // never query by.
  const playersSnap = await db.ref(sp(seasonId, 'players')).get();
  const players = (playersSnap.val() ?? {}) as Record<string, PlayerRecord & { id?: string; disabled?: boolean; restricted?: boolean | null }>;
  const matches = Object.entries(players)
    .filter(([, p]) => p && p.id && typeof p.discordHandle === 'string'
      && normalizeHandle(p.discordHandle) === handle);
  if (matches.length === 0)
    throw new HttpsError('not-found', `No player in this season has the Discord handle @${handle}.`);
  if (matches.length > 1)
    throw new HttpsError('failed-precondition', `More than one player matches @${handle}; ask the admin.`);

  const [mercId, merc] = matches[0];
  if (mercId === target.owner)
    throw new HttpsError('invalid-argument', 'A player can’t merc their own slot.');
  if (merc.disabled)
    throw new HttpsError('failed-precondition', `@${handle} can’t take merc work right now.`);

  // The hiring limits — on the slot, and on who is being hired. A refusal for a
  // player, a warning the admin must confirm past; `details.mercWarnings` is how
  // the client tells the two apart.
  const blockers = [
    ...mercHireBlockers(target.slot, target.ownerSlots, target.casino, target.finale),
    ...mercCandidateBlockers(mercId, merc, target.kicked),
  ];
  if (blockers.length && (!isAdmin || data.confirm !== true)) {
    const text = blockers.map(b => MERC_BLOCKER_TEXT[b]).join(' ');
    throw new HttpsError('failed-precondition', text, isAdmin ? { mercWarnings: blockers } : undefined);
  }

  await db.ref(`${target.slotPath}/merc`).set({
    playerId:   mercId,
    playerName: merc.displayName ?? handle,
    since:      Date.now(),
    by:         uid,
  });
  return { success: true, mercId, mercName: merc.displayName ?? handle };
});

// ── Claim an open spot on an in-progress mission (kicked player replacement) ──

export const claimMissionSlot = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { missionId, slotKey, seasonId: reqSeason } = request.data as { missionId?: string; slotKey?: string; seasonId?: string };
  if (!missionId || !slotKey) throw new HttpsError('invalid-argument', 'Missing parameters.');

  const uid = request.auth.uid;
  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);

  const [playerSnap, missionSnap] = await Promise.all([
    db.ref(sp(seasonId, `players/${uid}`)).get(),
    db.ref(sp(seasonId, `missions/${missionId}`)).get(),
  ]);

  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');

  const player  = playerSnap.val() as { displayName: string; activeMissions?: Record<string, true> | null; basicTrainingDone?: boolean; disabled?: boolean; restricted?: boolean | null };
  const mission = missionSnap.val() as GMMission;

  const isCasino = mission.type === 'casino';
  const seat     = mission.participants?.[uid];

  if (player.disabled)      throw new HttpsError('permission-denied',  'Account restricted.');
  if (mission.state !== 'inprogress')
    throw new HttpsError('failed-precondition', 'Mission is not in progress.');
  // Mirrors claimRefusal in src/lib/slotHelpers.ts. A kicked player may not claim
  // their way back into the world they abandoned; a restricted one may not take on
  // the extra capacity a claim is — restriction exists to stop exactly that.
  //
  // ⚠️ THE FINALE LIFTS THE RESTRICTED BAR, and the kicked bar stands. This is one
  // of two copies of that carve-out — the other is `claimRefusal` itself, which is
  // what the UI reads for *why* a claim is refused. Doing one and not the other is
  // the specific failure to watch for: with only the client changed a restricted
  // player is offered a button this function refuses, and with only this changed
  // they are refused a claim the server would have allowed. Tiles are enforced by
  // the database rules instead, but the finale is a mission, so rules never see it.
  if (mission.kickedPlayers?.[uid])
    throw new HttpsError('failed-precondition', 'You were removed from this world, so you can’t claim its open slots.');
  if (!isFinale(mission) && player.restricted === true)
    throw new HttpsError('failed-precondition', 'Your account is restricted, so you can’t claim open slots right now.');
  if (mission.type === 'basic' && player.basicTrainingDone)
    throw new HttpsError('failed-precondition', 'basic-training-used');

  if (isCasino) {
    // A casino claim is FREE — it costs no gold and, unlike enlisting, it does not
    // consume one of the player's mission claims. Taking over an abandoned slot is
    // a favour to the table, so it is never rationed by claim capacity.
    //
    // What IS rationed is how much of one table a single player can absorb: one
    // claimed slot each, whether or not they already hold a seat here. Without
    // that, one player could hoover up an entire vacated hand.
    if (seat && claimedWeight(seat) > 0)
      throw new HttpsError('failed-precondition', 'already-claimed-here');
  } else {
    if (heldClaimCount(player) >= MISSION_CLAIM_CAPACITY)
      throw new HttpsError('failed-precondition', 'no-claims-free');
    if (uid in (mission.participants ?? {}))
      throw new HttpsError('failed-precondition', 'already-a-participant');
  }

  const slotSnap = await db.ref(sp(seasonId, `missions/${missionId}/claimableSlots/${slotKey}`)).get();
  if (!slotSnap.exists()) throw new HttpsError('not-found', 'Slot no longer available.');

  const raw = slotSnap.val() as GMSlot[] | ClaimableEntry | null;
  // Two shapes on the wire: the legacy/non-casino bare array, and the casino entry
  // that additionally carries the card and its pot fraction.
  const entry: ClaimableEntry = Array.isArray(raw)
    ? { slots: (raw ?? []).filter(Boolean) }
    : { ...(raw ?? { slots: [] }), slots: ((raw?.slots ?? []) as GMSlot[]).filter(Boolean) };
  const inheritedSlots = entry.slots;

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/claimableSlots/${slotKey}`)]: null,
  };

  if (isCasino) {
    // The Archipelago room already exists, so the claimant is adopting a LIVE slot:
    // it keeps its name, game, status and tracker timestamps, and there is no config
    // to submit. Only the claim marks are added — `claimedFraction` is what the slot
    // is worth in the pot, and the flag is what makes settlement pay its card flat
    // (no deck boost; the claimant never chose the deck).
    const claimedSlots: GMSlot[] = inheritedSlots.map(s => ({
      ...s,
      claimed:         true,
      claimedFraction: entry.potFraction ?? 0,
      ...(entry.fromPlayerName ? { claimedFrom: entry.fromPlayerName } : {}),
    }));
    const nextSlots = [...((seat?.slots ?? []).filter(Boolean)), ...claimedSlots];
    const nextCards = [
      ...((seat?.lockedCards ?? []).filter(Boolean)),
      ...(entry.card ? [entry.card] : []),
    ];

    const base: GMParticipant = seat ?? {
      playerId:   uid,
      playerName: player.displayName,
      joinedAt:   now,
    };
    const nextSeat: GMParticipant = { ...base, slots: nextSlots, lockedCards: nextCards };
    const split = splitSeatCards(nextSeat);

    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/playerId`)]   = uid;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/playerName`)] = base.playerName;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/joinedAt`)]   = base.joinedAt;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/slots`)]      = nextSlots;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCards`)] = nextCards;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/goldSwing`)]  =
      seatGoldSwingFor(mission, nextSeat, split.own, split.claimed);

    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid, playerName: base.playerName, event: 'claim',
      game: mission.casinoGame, cardName: entry.card?.name,
    });
    updates[logPath] = logEntry;
  } else {
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}`)] = {
      playerId:   uid,
      playerName: player.displayName,
      joinedAt:   now,
      // Stamped so a claimant can't pass the slot straight on to a merc (see
      // mercHireBlockers). Non-casino settlement never reads the flag.
      ...(inheritedSlots.length ? { slots: inheritedSlots.map(s => ({ ...s, claimed: true })) } : {}),
    } satisfies GMParticipant;
    updates[sp(seasonId, `players/${uid}/activeMissions/${missionId}`)] = true;
  }

  await db.ref().update(updates);

  return { success: true };
});

// ── Casino callables ──────────────────────────────────────────────────────────

// Shared guard: reads and validates that the caller is seated and hasn't locked yet.
//
// The seat's `deck` and `hand` are SECRETS and live in seasonSecrets/, not on
// the participant record. We read them separately and splice them onto the
// returned seat so all downstream `seat.hand` / `seat.deck` access is unchanged.
//
// ⚠️ IT REFUSES THE FINALE, and `allowFinale` is the one deliberate exception.
// See the guard itself for why — the short version is that the finale is a
// `casino` mission, so it satisfies every other check here, and each caller then
// does something the finale has no answer for.
async function mustCasinoSeat(
  db: ReturnType<typeof getDatabase>,
  seasonId: string,
  missionId: string,
  uid: string,
  opts: { allowFinale?: boolean } = {},
): Promise<{ mission: GMMission; seat: GMParticipant }> {
  const [snap, deckSnap, handSnap] = await Promise.all([
    db.ref(sp(seasonId, `missions/${missionId}`)).get(),
    db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)).get(),
    db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)).get(),
  ]);
  if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = snap.val() as GMMission;
  if (mission.type !== 'casino') throw new HttpsError('failed-precondition', 'Not a casino mission.');
  // ⚠️ THE FINALE IS A `casino` MISSION IN `forming` STATE, so every other check in
  // this guard passes for it — and the callables behind it are all written for a
  // table that deals a hand, antes, and plays a gambit. Without this line a finale
  // seat can call `dealCasinoHand` (ante 0, deal size 15 — a free fifteen-card hand),
  // `casinoFold` as often as it likes with no fold recorded against the rebuy,
  // `dealGambitOffer` / `playCasinoGambit` (which shift the odds the host HAND-PICKED
  // and add to a pot that must stay at zero), and finally `lockCasinoResult`, which
  // commits the best five of those fifteen priced off CARD GOLD rather than stars and
  // never stamps `finalePlays.played`. That chain walks around rows, stars, the rebuy,
  // D1 and D5 together. The finale has its own guard (`mustFinaleSeat`) and its own
  // three callables; `setCasinoDeckChoice` is the only genuinely shared one, and it
  // opts in explicitly.
  if (!opts.allowFinale && isFinale(mission))
    throw new HttpsError('failed-precondition', 'The finale is played at its own machine.');
  if (mission.state !== 'forming') throw new HttpsError('failed-precondition', 'Casino is no longer forming.');
  const rawSeat = mission.participants?.[uid];
  if (!rawSeat) throw new HttpsError('permission-denied', 'Not seated at this table.');
  if (rawSeat.played) throw new HttpsError('failed-precondition', 'You have already locked your result.');
  const seat: GMParticipant = {
    ...rawSeat,
    deck: deckSnap.exists() ? (deckSnap.val() as DeckCard[]) : undefined,
    hand: handSnap.exists() ? (handSnap.val() as DeckCard[]) : undefined,
  };
  return { mission, seat };
}

// Append one audit-trail entry for a money-moving or outcome casino event.
// Returns an [path, value] pair to merge into the caller's own update() call
// so the log write stays atomic with whatever state change it's describing.
function casinoLogWrite(
  db: ReturnType<typeof getDatabase>,
  seasonId: string,
  missionId: string,
  entry: Omit<CasinoLogEntry, 'ts'>,
): [string, CasinoLogEntry] {
  const key = db.ref(sp(seasonId, `missions/${missionId}/casinoLog`)).push().key!;
  return [sp(seasonId, `missions/${missionId}/casinoLog/${key}`), { ts: Date.now(), ...entry }];
}

// The gambit log entries that still bind a table: those played by a seat that is
// STILL SEATED, during its current sitting. A gambit reshapes the whole cohort's
// odds, so it must leave with the seat that played it — and an entry from before
// `joinedAt` belongs to an earlier sitting that already stood down (the same
// player can leave and re-sit; skipping a gambit writes no entry, so "their latest
// entry" would wrongly resurrect the old one). Push keys sort chronologically, and
// order matters because the stats clamp.
function liveGambitEntries(m: GMMission): CasinoLogEntry[] {
  return Object.keys(m.casinoLog ?? {}).sort()
    .map(k => m.casinoLog![k])
    .filter(e => {
      if (e.event !== 'gambit' || !e.gambitDefId) return false;
      const seat = m.participants?.[e.uid];
      return !!seat && e.ts >= (seat.joinedAt ?? 0);
    });
}

// The table's odds re-derived from first principles: the frozen opening roll with
// every live gambit replayed onto it, exactly as playCasinoGambit applied them
// (in a casino shell the gambit XP is paid as gold, so xp never moves). Being a
// pure function of the roster, this both drops a departed seat's gambit and
// repairs a table that lost a seat before the fix. Null for a table predating
// `casinoOpenStats` — there is no baseline to replay from.
function liveCasinoStats(m: GMMission, shell: SeasonShell): CasinoStats | null {
  if (!m.casinoOpenStats) return null;
  let stats: CasinoStats = { ...m.casinoOpenStats };
  for (const e of liveGambitEntries(m)) {
    const def = GAMBIT_DEFS_BY_ID[e.gambitDefId!] as GambitDef | undefined;
    if (!def) continue;
    const next = applyGambit(stats, def).stats;
    stats = shell === 'casino' ? { ...next, xp: stats.xp } : next;
  }
  return stats;
}

// Updates that take a departing seat's gambit back off a FORMING table: the odds
// are re-derived without it, and the pot it added is withdrawn. Once a table is
// live the odds have already been rolled into the room, so there is nothing to
// undo. The seat's own gold (a bonus gambit's cost, a penalty's payout) is left
// alone — like the forfeited ante, that was between the player and the house.
function revertSeatGambitUpdates(
  seasonId: string, missionId: string, m: GMMission, uid: string, shell: SeasonShell,
): Record<string, unknown> {
  if (m.type !== 'casino' || m.state !== 'forming') return {};
  const seat = m.participants?.[uid];
  if (!seat?.gambitPlayed) return {};
  const mine = liveGambitEntries(m).filter(e => e.uid === uid);
  if (mine.length === 0) return {};   // seat skipped its gambit

  const updates: Record<string, unknown> = {};
  const without: GMMission = { ...m, participants: { ...m.participants } };
  delete without.participants[uid];
  const stats = liveCasinoStats(without, shell);
  if (stats) {
    updates[sp(seasonId, `missions/${missionId}/casinoStats`)] = stats;
  } else {
    // Pre-baseline table: invert this seat's deltas on the current odds instead.
    let cur: CasinoStats = { ...(m.casinoStats ?? CASINO_START_STATS) };
    for (const e of mine) {
      const def = GAMBIT_DEFS_BY_ID[e.gambitDefId!] as GambitDef | undefined;
      if (!def) continue;
      const next = applyGambit(cur, { ...def, delta: -def.delta, xp: -def.xp }).stats;
      cur = shell === 'casino' ? { ...next, xp: cur.xp } : next;
    }
    updates[sp(seasonId, `missions/${missionId}/casinoStats`)] = cur;
  }
  const potAdd = mine.reduce((sum, e) => sum + (e.potAdd ?? 0), 0);
  if (potAdd > 0) updates[sp(seasonId, `missions/${missionId}/pot`)] = ServerValue.increment(-potAdd);
  return updates;
}

// Set (or change) which deck variant this seat draws from. Allowed any time the
// seat isn't mid-round; frozen once a hand has been dealt until it's locked or folded.
// Also remembers the choice on the player's own record as next cohort's default.
export const setCasinoDeckChoice = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, deckChoice, seasonId: reqSeason } = request.data as { missionId?: string; deckChoice?: CasinoDeckChoice; seasonId?: string };
  if (!missionId || !deckChoice) throw new HttpsError('invalid-argument', 'Missing missionId or deckChoice.');
  if (!DECK_VARIANTS[deckChoice]) throw new HttpsError('invalid-argument', 'Unknown deck.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid, { allowFinale: true });
  if (seat.hand && seat.hand.length > 0)
    throw new HttpsError('failed-precondition', 'Finish or fold your current hand first.');
  // ⚠️ THE FINALE HOLDS NO `hand` — its pool is the `board` — so the guard above sees
  // an empty seat however far through the spin the player is. That is not cosmetic:
  // `lockFinaleResult` reads `deckChoiceOf(seat)` at LOCK, so a player could pull the
  // arm on a Safety board (−10%, the small deck), look at what they got, switch to
  // Purist and lock the very same cards in at +10%. The board IS the hand here, and
  // the deck decided its contents, so it freezes the choice exactly as a hand does.
  //
  // This check is the one players meet; it is NOT the guarantee. It reads the board
  // and writes the choice in two steps, so a client sending this call and
  // `dealFinaleBoard` at the same instant can still slip a change in behind the
  // deal. The guarantee is that the deal STAMPS the deck it used onto the seat and
  // `deckChoiceOf` prices off that stamp — see its comment in casinoEngine.
  if (isFinale(mission)) {
    const boardSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/board`)).get();
    const held = (boardSnap.val() as DeckCard[] | null) ?? [];
    if (held.length > 0)
      throw new HttpsError('failed-precondition', 'Your board is already dealt — the deck is locked until you fold it.');
  }

  await db.ref().update({
    [sp(seasonId, `missions/${missionId}/participants/${uid}/deckChoice`)]: deckChoice,
    [sp(seasonId, `players/${uid}/preferredDeckChoice`)]:                   deckChoice,
  });
  return { deckChoice };
});

// Deal a fresh hand. Debits the ante from the player's gold, routes 40% to the pot,
// deals 5 cards (poker) or 2 cards (blackjack) from a freshly shuffled deck.
// Clears startBy — the player has started within their hour window.
export const dealCasinoHand = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);

  // The game is fixed by the table (multi-table model). Hold 'Em has its own
  // two-sitting callables (dealHoldemHole / holdemPlayOn).
  const game = mission.casinoGame;
  if (!game) throw new HttpsError('failed-precondition', 'This table has no game assigned.');
  if (game === 'holdem')
    throw new HttpsError('failed-precondition', "Use the Hold 'Em table flow for this game.");

  // Prevent re-dealing if a hand is already in progress (they must fold first).
  if (seat.hand && seat.hand.length > 0)
    throw new HttpsError('failed-precondition', 'A hand is already in progress. Fold first to redeal.');

  const ante      = CASINO_GAMES[game].ante;      // per-variant cost model
  const potCut    = potContribution(ante);
  const drawCount = initialDealCount(game);        // FCD 5 · Stud 7 · Blackjack 2

  // Pre-read the player record to catch a genuinely missing record early.
  // The Admin SDK transaction callback always receives null on its first
  // invocation for any path (regardless of whether data exists), because the
  // SDK assumes no local state and doesn't share the get() cache with the
  // transaction mechanism. Using the pre-read value as a fallback (`?? snap`)
  // lets the transaction return a non-undefined value on that first null call,
  // which causes Firebase to attempt a conditional write. When the server has
  // real data (current ≠ null on the server), the conditional write fails and
  // Firebase retries the callback with the actual data — so the final commit
  // always uses the live server value.
  const playerSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  const snapData = playerSnap.val() as { gold?: number; disabled?: boolean };

  let abortReason = 'Gold deduction failed.';
  const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
    (current: { gold?: number; disabled?: boolean } | null) => {
      const data = current ?? snapData;
      if (data.disabled) { abortReason = 'Account restricted.'; return undefined; }
      const gold = data.gold ?? 0;
      if (gold < ante) { abortReason = 'Not enough gold for the ante.'; return undefined; }
      return { ...data, gold: gold - ante };
    },
  );
  if (!committed) throw new HttpsError('failed-precondition', abortReason);

  // Build deck (respecting this seat's chosen deck variant), deal initial hand.
  const choice   = deckChoiceOf(seat);
  const deckArr  = shuffle(buildDeck(DECK_VARIANTS[choice].excludeTypes));
  const drawable = makeDrawableDeck(deckArr);
  const hand     = drawable.draw(drawCount);
  const remaining = drawable.toArray();

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'deal', game, amount: ante, potAdd: potCut,
  });

  // hand & deck are SECRETS → seasonSecrets/. Everything else on the seat is public.
  await db.ref().update({
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]: hand,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]: remaining,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/startBy`)]:  null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/rerolled`)]: null,  // clear from any previous session
    [sp(seasonId, `missions/${missionId}/pot`)]: ServerValue.increment(potCut),
    [logPath]: logEntry,
  });

  return { hand, deckRemaining: remaining.length, potAdd: potCut };
});

// Draw action: 'reroll' (poker, replaces rejected cards) or 'hit' (blackjack, draws one more).
// Reroll deducts the reroll cost and routes 40% to the pot.
export const casinoDraw = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, action, rejectUids, seasonId: reqSeason } = request.data as {
    missionId?: string;
    action?: 'reroll' | 'hit';
    rejectUids?: number[];
    seasonId?: string;
  };
  if (!missionId || !action) throw new HttpsError('invalid-argument', 'Missing parameters.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);

  const game = mission.casinoGame;
  if (!game || game === 'holdem')
    throw new HttpsError('failed-precondition', 'This table has no reroll/hit action.');
  const cfg  = CASINO_GAMES[game];
  const hand = seat.hand ?? [];
  const deck = seat.deck ?? [];
  if (hand.length === 0) throw new HttpsError('failed-precondition', 'No hand in progress.');

  if (action === 'reroll') {
    if (!cfg.reroll)
      throw new HttpsError('failed-precondition', 'This game has no reroll.');
    if (!rejectUids || rejectUids.length === 0)
      throw new HttpsError('invalid-argument', 'No cards selected to reroll.');
    if (seat.rerolled)
      throw new HttpsError('failed-precondition', 'You may only reroll once per hand.');
    if (deck.length < rejectUids.length)
      throw new HttpsError('failed-precondition', 'Not enough cards left in the deck to reroll.');

    const rerollCost = cfg.rerollCost;
    const potCut     = potContribution(rerollCost);
    const rerollSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
    if (!rerollSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
    const rerollSnapData = rerollSnap.val() as { gold?: number };
    let abortReason = 'Gold deduction failed.';
    const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
      (current: { gold?: number } | null) => {
        const data = current ?? rerollSnapData;
        const gold = data.gold ?? 0;
        if (gold < rerollCost) { abortReason = 'Not enough gold to reroll.'; return undefined; }
        return { ...data, gold: gold - rerollCost };
      },
    );
    if (!committed) throw new HttpsError('failed-precondition', abortReason);

    const rejectSet = new Set(rejectUids);
    const drawable  = makeDrawableDeck(deck);
    const fresh     = drawable.draw(rejectUids.length);
    let fi = 0;
    const newHand = hand.map((card: DeckCard) => rejectSet.has(card.uid) ? fresh[fi++] : card);

    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid, playerName: seat.playerName, event: 'reroll', game,
      amount: rerollCost, potAdd: potCut,
    });

    await db.ref().update({
      [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]: newHand,
      [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]: drawable.toArray(),
      [sp(seasonId, `missions/${missionId}/participants/${uid}/rerolled`)]: true,
      [sp(seasonId, `missions/${missionId}/pot`)]: ServerValue.increment(potCut),
      [logPath]: logEntry,
    });
    return { hand: newHand, deckRemaining: drawable.remaining() };
  }

  if (action === 'hit') {
    if (game !== 'blackjack')
      throw new HttpsError('failed-precondition', 'This game has no hit.');
    if (hand.length >= cfg.maxDraw) throw new HttpsError('failed-precondition', `Maximum ${cfg.maxDraw} cards reached.`);
    if (deck.length === 0) throw new HttpsError('failed-precondition', 'Deck is empty.');
    const drawable = makeDrawableDeck(deck);
    const card     = drawable.drawOne();
    const newHand  = [...hand, card];
    await db.ref().update({
      [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]: newHand,
      [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]: drawable.toArray(),
    });
    return { hand: newHand, deckRemaining: drawable.remaining() };
  }

  throw new HttpsError('invalid-argument', 'Unknown action.');
});

// Fold the current hand. Clears hand and deck, resets the 1-hour startBy clock.
// The ante already paid is not refunded (40% went to the pot, the rest is the house take).
export const casinoFold = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'fold', game: mission.casinoGame,
  });

  await db.ref().update({
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]:        null,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]:        null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/rerolled`)]:    null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/gambitPlayed`)]: null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/startBy`)]:     now + 3_600_000,
    [logPath]: logEntry,
  });
  return { startBy: now + 3_600_000 };
});

// ── The Finale: the spin ──────────────────────────────────────────────────────
//
// Three NEW callables rather than forks of dealCasinoHand / casinoDraw /
// casinoFold. A bug in those breaks every table running tonight; a bug in these
// breaks a table nobody has sat at yet. They reuse the same helpers
// (mustCasinoSeat, casinoLogWrite, makeDrawableDeck) so the duplication is
// orchestration, not logic.

/** Shared guard: the caller is seated at a FORMING finale and has not locked in. */
async function mustFinaleSeat(
  db: ReturnType<typeof getDatabase>,
  seasonId: string,
  missionId: string,
  uid: string,
): Promise<{ mission: GMMission; seat: GMParticipant; board: DeckCard[]; deck: DeckCard[] }> {
  const [snap, boardSnap, deckSnap] = await Promise.all([
    db.ref(sp(seasonId, `missions/${missionId}`)).get(),
    db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/board`)).get(),
    db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)).get(),
  ]);
  if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = snap.val() as GMMission;
  if (!isFinale(mission)) throw new HttpsError('failed-precondition', 'Not the finale.');
  if (mission.state !== 'forming')
    throw new HttpsError('failed-precondition', 'The finale has closed.');
  const seat = mission.participants?.[uid];
  if (!seat) throw new HttpsError('permission-denied', 'You have not entered the finale.');
  if (seat.played) throw new HttpsError('failed-precondition', 'You have already locked in.');
  return {
    mission, seat,
    board: boardSnap.exists() ? (boardSnap.val() as DeckCard[]) : [],
    deck:  deckSnap.exists()  ? (deckSnap.val()  as DeckCard[]) : [],
  };
}

/**
 * Pull the arm: deal this seat its 3×5 board.
 *
 * Free the first time; `FINALE_REBUY_GOLD` for every board after a fold. The deck
 * choice is LOCKED by this call — it decides the reel contents and `dealt` below is
 * what the client renders.
 */
export const dealFinaleBoard = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat, board } = await mustFinaleSeat(db, seasonId, missionId, uid);

  if (board.length > 0)
    throw new HttpsError('failed-precondition', 'You already have a board. Take a row from it, or fold.');

  const cost = finaleBoardCost(mission.finalePlays?.[uid]);

  // The deadline bars the REBUY and never the first board — the whole of that
  // reasoning lives on `finaleBoardRefusal`, which the arm screen reads too, so
  // the button and this callable cannot disagree about whether a fold is
  // recoverable. The fold dialog's copy turns on exactly that.
  if (finaleBoardRefusal(mission.finalePlays?.[uid], mission.finaleClosesAt, Date.now()))
    throw new HttpsError('failed-precondition',
      'Entry to the finale has closed, so a folded board can no longer be re-bought.');

  // Charge BEFORE dealing, in a transaction, so two tabs cannot both spend one
  // balance; which of them gets the BOARD is settled further down, by a second
  // transaction. Same read-then-fallback shape as dealCasinoHand — the Admin
  // SDK hands the transaction callback null on its first invocation regardless of
  // whether data exists, so the pre-read is what lets it return a committed value.
  if (cost > 0) {
    const playerSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
    if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
    const snapData = playerSnap.val() as { gold?: number; disabled?: boolean };
    let abortReason = 'Gold deduction failed.';
    const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
      (current: { gold?: number; disabled?: boolean } | null) => {
        const data = current ?? snapData;
        if (data.disabled) { abortReason = 'Account restricted.'; return undefined; }
        const gold = data.gold ?? 0;
        if (gold < cost) { abortReason = 'not-enough-gold-rebuy'; return undefined; }
        return { ...data, gold: gold - cost };
      },
    );
    if (!committed) throw new HttpsError('failed-precondition', abortReason);
  }

  // ⚠️ ONE DrawableDeck, built once and persisted. `DeckCard.uid` is a per-deck
  // index from 0, so a second buildDeck() would collide with this one — the exact
  // bug COMMUNITY_UID_BASE exists to paper over for Hold 'Em. uid is both the
  // selection protocol and the React key, so a collision silently drops cards and
  // double-counts taps. Rerolls draw from the stored remainder, never a fresh build.
  const choice   = deckChoiceOf(seat);
  const drawable = makeDrawableDeck(shuffle(buildDeck(DECK_VARIANTS[choice].excludeTypes)));
  const dealt    = drawable.draw(FINALE_BOARD_CARDS);
  if (dealt.length < FINALE_BOARD_CARDS)
    throw new HttpsError('internal', 'The deck could not fill a board.');

  // ⚠️ NOTHING IS CLEARED HERE, and a loser of the race below writes NOTHING AT ALL.
  // The per-board flags (`finaleRerolled` / `finaleRow`) are nulled by
  // `foldFinaleBoard`, atomically with the board they belong to, and a fresh seat is
  // written wholesale by `enlistInMission` — so by the time anyone reaches this line
  // they are already clean, in every path that can get here.
  //
  // This used to pre-clear them anyway, "harmlessly", before claiming the board. It
  // was not harmless: two tabs both pass the fast path, the winner's board lands,
  // the player spends their reroll, and then the LOSER's pre-clear nulls
  // `finaleRerolled` on its way to losing — handing back a second free reroll on a
  // board that already had one. A write a loser must not make is a write that does
  // not belong before the claim.

  // ⚠️ The `board.length > 0` check above is a FAST PATH, not the guard. It reads the
  // board before the gold transaction, so two tabs can both see an empty board, both
  // pay the rebuy, and the second board then overwrites the first — 100g for one
  // spin. The board write is therefore a transaction of its own, and that is what
  // actually decides the race: whoever commits first owns the board, and the loser
  // gets their gold back. Same Admin-SDK shape as the debit — the callback is handed
  // null on its first invocation whatever the server holds, so the pre-read `board`
  // is the fallback and the retry against real data is what aborts the loser.
  const boardRef = db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/board`));
  const { committed: wonBoard } = await boardRef.transaction((current: DeckCard[] | null) => {
    const held = current ?? (board.length > 0 ? board : null);
    if (held && held.length > 0) return undefined;
    return dealt;
  });
  if (!wonBoard) {
    // Refund by INCREMENT, never read-then-set: an ante or an admin grant landing in
    // the same instant must not be clobbered by the loser of a race over 50g.
    if (cost > 0) {
      await db.ref().update({ [sp(seasonId, `players/${uid}/gold`)]: ServerValue.increment(cost) });
    }
    throw new HttpsError('failed-precondition', 'You already have a board. Take a row from it, or fold.');
  }

  // The draw remainder the reroll pulls from. It belongs to THIS board's shuffle,
  // so it is written only by the caller that won the claim above — the two decks
  // are independent shuffles of one uid space, and a loser writing its remainder
  // over the winner's would hand the reroll cards that collide with the board.
  const updates: Record<string, unknown> = {
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]:  drawable.toArray(),
    // The deck this board was built from, and what the sitting is priced off from
    // here — see `deckChoiceOf`. Written by the winner only, like the remainder
    // above: a loser stamping its own choice would price the winner's board.
    [sp(seasonId, `missions/${missionId}/participants/${uid}/finaleDeck`)]: choice,
    // They have started, so the idle sweep no longer applies (see the startBy note
    // on the enlist path) — mirrors dealCasinoHand.
    [sp(seasonId, `missions/${missionId}/participants/${uid}/startBy`)]:    null,
  };
  // ⚠️ NO pot contribution. The rebuy goes to the HOUSE: a nonzero pot would
  // reactivate the whole weighted-split pipeline at settle, and the 50g is a drag
  // against respinning for a windfall, not a stake to be handed back.
  if (cost > 0) {
    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid, playerName: seat.playerName, event: 'deal', game: mission.casinoGame, amount: cost,
    });
    updates[logPath] = logEntry;
  }

  await db.ref().update(updates);
  return { board: dealt, charged: cost };
});

/**
 * The one free reroll: respin up to three REELS.
 *
 * A reel is a COLUMN, so each one respins all three of its cards. One reroll per
 * board, enforced by `finaleRerolled` — which `foldFinaleBoard` nulls alongside the
 * board itself, so a rebought board gets a fresh one. (The deal deliberately clears
 * nothing: see the note there about what a loser of its claim must not write.)
 */
export const rerollFinaleReels = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, reels, seasonId: reqSeason } = request.data as {
    missionId?: string; reels?: number[]; seasonId?: string;
  };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat, board, deck } = await mustFinaleSeat(db, seasonId, missionId, uid);

  if (board.length < FINALE_BOARD_CARDS)
    throw new HttpsError('failed-precondition', 'No board to reroll — pull the arm first.');
  if (seat.finaleRerolled) throw new HttpsError('failed-precondition', 'You have already used your reroll.');

  // Distinct, in range, and at most three. Deduped rather than rejected on repeats:
  // a double-tap should not cost the reroll.
  const picked = [...new Set(Array.isArray(reels) ? reels : [])]
    .filter(r => Number.isInteger(r) && r >= 0 && r < FINALE_ROW_REELS);
  if (picked.length === 0) throw new HttpsError('invalid-argument', 'Pick at least one reel to respin.');
  if (picked.length > FINALE_MAX_REROLL_REELS)
    throw new HttpsError('invalid-argument', `At most ${FINALE_MAX_REROLL_REELS} reels.`);

  const needed = picked.length * FINALE_ROWS;
  if (deck.length < needed)
    throw new HttpsError('failed-precondition', 'Not enough cards left in the deck.');

  const drawable = makeDrawableDeck(deck);
  const fresh    = drawable.draw(needed);
  // A reel is a COLUMN, so this is a strided write — see applyReelRespin.
  const next     = applyReelRespin(board, picked, fresh);

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'reroll', game: mission.casinoGame, amount: 0,
  });

  await db.ref().update({
    [secret(seasonId, `missions/${missionId}/participants/${uid}/board`)]: next,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]:  drawable.toArray(),
    [sp(seasonId, `missions/${missionId}/participants/${uid}/finaleRerolled`)]: picked.sort((a, b) => a - b),
    [logPath]: logEntry,
  });
  return { board: next, reels: picked };
});

/**
 * Fold this board. Keeps the SEAT (so the player can rebuy) and records the fold.
 *
 * The fold count lives on the mission (`finalePlays`), not the seat, because three
 * paths delete a finale seat — a counter that left with it would hand back a free
 * board via fold → stand down → re-enlist.
 */
export const foldFinaleBoard = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat, board } = await mustFinaleSeat(db, seasonId, missionId, uid);
  if (board.length === 0) throw new HttpsError('failed-precondition', 'No board to fold.');

  const folds = (mission.finalePlays?.[uid]?.folds ?? 0) + 1;
  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'fold', game: mission.casinoGame,
  });

  await db.ref().update({
    [secret(seasonId, `missions/${missionId}/participants/${uid}/board`)]: null,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]:  null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/finaleRerolled`)]: null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/finaleRow`)]:     null,
    // Release the deck stamp with the board it described. The picker is reachable
    // again from here, and `deckChoiceOf` prefers the stamp — so leaving it would
    // silently price the NEXT board off the deck of the one just folded.
    [sp(seasonId, `missions/${missionId}/participants/${uid}/finaleDeck`)]:    null,
    [sp(seasonId, `missions/${missionId}/finalePlays/${uid}/folds`)]:          folds,
    // Back on the idle clock: they hold a seat with no board again, exactly as
    // they did before pulling the arm (mirrors casinoFold).
    //
    // ⚠️ This line is what makes a fold during the CLOSING phase self-healing, and
    // it is the reason that case needs no guard of its own. After entry closes a
    // fold cannot be re-bought — `dealFinaleBoard` refuses a new board past the
    // deadline — so the seat would otherwise sit boardless and `played`-less
    // forever, holding the whole table open (gmShouldDeploy wants every seat
    // locked in). Re-arming the clock hands it to the idle sweep instead, which
    // deletes it within the hour; the sweep runs BEFORE the deploy pass in the
    // same tick and mutates its own copy of the roster, so the very tick that
    // removes the seat can also deploy the table. Folding after close is therefore
    // forfeiting your entry, tidied up automatically — not a trap for the host.
    [sp(seasonId, `missions/${missionId}/participants/${uid}/startBy`)]: now + 3_600_000,
    [logPath]: logEntry,
  });
  return { folds, rebuy: FINALE_REBUY_GOLD };
});

/**
 * Lock in: commit the kept cards of ONE row as this seat's Archipelago slots.
 *
 * The finale's counterpart to `lockCasinoResult`, and a separate callable rather
 * than a fork of it for three reasons: there is **no gambit gate** to skip (the
 * host sets the room's odds), the reward is priced in stars rather than card gold,
 * and the selection is bounded by the chosen ROW rather than by the whole pool.
 */
export const lockFinaleResult = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, row, keepUids, manifest, seasonId: reqSeason } = request.data as {
    missionId?: string;
    row?: number;                 // which of the three rows this seat took
    keepUids?: number[];          // which of that row's five cards to commit
    manifest?: Record<string, { game?: string; name?: string }>;
    seasonId?: string;
  };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat, board } = await mustFinaleSeat(db, seasonId, missionId, uid);

  // ⚠️ NO deadline check here, deliberately. `dealFinaleBoard` has one — you may
  // not START a board after entry closes — but a player who already holds one must
  // be able to finish it in the window before the tick deploys the table. The whole
  // straggler workflow (plan §11) is about seats that have not locked in yet, and
  // locking in is what clears them.

  if (board.length < FINALE_BOARD_CARDS)
    throw new HttpsError('failed-precondition', 'No board to commit — pull the arm first.');
  if (row !== 1 && row !== 2 && row !== 3)
    throw new HttpsError('invalid-argument', 'Pick one of the three rows.');

  // The selection is bounded by the ROW, not the board. A client that sent cards
  // from two rows would otherwise commit a hand nobody was ever offered —
  // `selectCommitted`'s "not in your hand" check does the work once the pool is
  // narrowed to the row the player actually took.
  const rowCards = finaleRowIndices(row).map(i => board[i]).filter(Boolean);
  const sel = selectCommitted(rowCards, keepUids ?? null, FINALE_ROW_REELS, 1);
  if (!sel.ok) throw new HttpsError('invalid-argument', sel.reason);
  const hand = sel.committed;

  // The config is the submission, exactly as at every other table.
  const yamlPath = `casino/${seasonId}/${missionId}/${uid}.yaml`;
  const [yamlExists] = await casinoBucket().file(yamlPath).exists();
  if (!yamlExists)
    throw new HttpsError('failed-precondition', 'Attach your Archipelago config (.yaml) before you can lock in.');

  const choice = deckChoiceOf(seat);
  const stars  = mission.finaleStars ?? {};
  const starsOf = (c: { name?: string }) => starsFor(stars, c.name);
  const goldSwing = finaleOwnGold(sumStars(hand, stars), choice);
  // Stars, not gold — see finaleSlotDetails.
  const slots = cardsToSlots(hand, c => finaleSlotDetails(c, starsOf(c)));

  const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  hand.forEach((card, i) => {
    const m    = manifest?.[String(card.uid)];
    const game = clip(m?.game, 120);
    const name = clip(m?.name, 80);
    if (!game) throw new HttpsError('failed-precondition', 'Every kept card needs a game before you can lock in.');
    slots[i].game = game;
    if (name) slots[i].name = name;
  });

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'lock', game: mission.casinoGame, goldSwing, deckChoice: choice,
  });

  await db.ref().update({
    [sp(seasonId, `missions/${missionId}/participants/${uid}/played`)]:      true,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/goldSwing`)]:   goldSwing,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/slots`)]:       slots,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCards`)]: hand,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCount`)]: hand.length,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/finaleRow`)]:   row,
    // ONE PLAY EACH. This is the flag `enlistInMission` refuses a second entry on,
    // and it has to live on the mission because every path that removes a finale
    // seat would otherwise take it along.
    [sp(seasonId, `missions/${missionId}/finalePlays/${uid}/played`)]:       true,
    // Clear the draw deck; KEEP the board. The board is the re-selection pool for a
    // forming self-resubmit or a host deny (D4), exactly as `hand` is at the other
    // tables — and `deployMission` clears only `deck`, so it survives the deadline.
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]:    null,
    [logPath]: logEntry,
  });

  // Once entry has closed, THIS is what deploys the finale: the last seat locking
  // in. Mirrors lockCasinoResult's own check, and matters more here — a closed
  // finale is waiting on exactly these writes, so leaving it to the scheduled tick
  // would sit the whole table on its last player for up to 15 minutes. Re-read
  // rather than reasoned about, because the deciding fact is whether EVERY OTHER
  // seat has locked in, which this call does not otherwise look at.
  const afterSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  const after = afterSnap.val() as GMMission | null;
  if (after && gmShouldDeploy(after, Date.now())) {
    await deployMission(seasonId, missionId, after, Date.now());
  }

  return { goldSwing, slots };
});

// Deal this seat its gambit offer from the mission's SHARED, depleting deck.
// The deck is server-only (seasonSecrets) so its order can't be read ahead; the
// offer this returns is the ONLY set playCasinoGambit will accept. Idempotent per
// seat: an undrawn offer already on the seat is returned unchanged, so a reload
// or the Hold 'Em recovery path never re-draws and never depletes the deck twice.
// Gambits that would drive a stat below 0 are withheld (returned to circulation),
// mirroring the client guard — but here it's authoritative.
export const dealGambitOffer = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);

  if (seat.gambitPlayed) throw new HttpsError('failed-precondition', 'Gambit phase already resolved.');
  if (!seat.hand || seat.hand.length === 0) throw new HttpsError('failed-precondition', 'No committed hand.');

  const asCards = (ids: string[]): GambitCard[] =>
    ids.map(id => GAMBIT_DEFS_BY_ID[id])
       .filter((d): d is GambitDef => !!d)
       .map((d, i) => ({ ...d, uid: `gam_${uid}_${i}` }));

  // Idempotent — hand back the offer already dealt to this seat, if any.
  if (seat.gambitOffer && seat.gambitOffer.length > 0) {
    return { offer: asCards(seat.gambitOffer) };
  }

  const stats: CasinoStats = mission.casinoStats ?? { ...CASINO_START_STATS };

  // Draw from the shared per-mission deck under a transaction, so concurrent seats
  // deplete one common deck (variety across the table) without clobbering it.
  // Rebuild when the deck is missing or too short to fill an offer.
  let offer: GambitCard[] = [];
  await db.ref(secret(seasonId, `missions/${missionId}/gambitDeck`)).transaction(
    (current: GambitCard[] | null) => {
      const handle = makeGambitDeck(current && current.length >= 3 ? current : buildGambitDeck());
      offer = handle.drawOffer(3, card => gambitOfferable(stats, card));
      return handle.toArray();
    },
  );

  // CLAIM the seat's offer atomically — first writer wins. The fast-path check
  // above is a plain read, so two clients on one seat (the table open on a desktop
  // while the hand is played on a phone: the phone's play-on pushes BOTH into the
  // gambit step, and both fire this) each saw no offer, each drew, and the second
  // `.set` silently replaced the first. The loser then displayed three gambits the
  // server no longer held — and `playCasinoGambit` would refuse any it picked.
  // A transaction on the leaf (never on the seat: a null first pass there would
  // abort locally — see the Admin SDK pitfall in CLAUDE.md) re-runs against the
  // real value, so a loser sees the winner's offer and aborts.
  const ids = offer.map(c => c.defId);
  const { committed, snapshot } = await db
    .ref(sp(seasonId, `missions/${missionId}/participants/${uid}/gambitOffer`))
    .transaction((cur: string[] | null) =>
      Array.isArray(cur) && cur.length > 0 ? undefined : ids);

  if (!committed) {
    // Lost the race: put our draw back so the shared deck isn't short three cards
    // nobody was ever offered, and hand back the offer that actually stands.
    if (offer.length > 0) {
      await db.ref(secret(seasonId, `missions/${missionId}/gambitDeck`)).transaction(
        (current: GambitCard[] | null) => [...(current ?? []), ...offer],
      );
    }
    const standing = (snapshot.val() as string[] | null) ?? [];
    return { offer: asCards(standing) };
  }

  return { offer };
});

// Play a gambit. Validates the defId against the seat's dealt offer, applies it
// to the shared mission.casinoStats, deducts any gold cost, adds to the pot.
// One gambit per seat.
export const playCasinoGambit = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, gambitDefId, seasonId: reqSeason } = request.data as { missionId?: string; gambitDefId?: string | null; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId, shell } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);

  if (seat.gambitPlayed) throw new HttpsError('failed-precondition', 'Gambit phase already resolved.');
  if (!seat.hand || seat.hand.length === 0) throw new HttpsError('failed-precondition', 'No committed hand.');

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${uid}/gambitPlayed`)]: true,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/gambitOffer`)]:  null,  // consumed
  };

  if (gambitDefId) {
    const gambitDef = GAMBIT_DEFS_BY_ID[gambitDefId] as GambitDef | undefined;
    if (!gambitDef) throw new HttpsError('invalid-argument', 'Unknown gambit.');
    // The offer is authoritative: a seat may only play a gambit the server dealt
    // it from the shared deck (dealGambitOffer). This is what makes the random-3
    // offer and the negative-guard tamper-proof rather than client-side UX.
    if (!seat.gambitOffer?.includes(gambitDefId))
      throw new HttpsError('failed-precondition', 'That gambit was not offered to you.');

    // Build on the re-derived odds, not the stored running total, so a departed
    // seat's gambit can never be carried forward by this write.
    const currentStats: CasinoStats =
      liveCasinoStats(mission, shell) ?? mission.casinoStats ?? { ...CASINO_START_STATS };
    const result = applyGambit(currentStats, gambitDef);

    if (gambitDef.goldCost > 0) {
      // Bonus gambit — the player PAYS gold to improve the room's shared odds.
      const gambitSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
      if (!gambitSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
      const gambitSnapData = gambitSnap.val() as { gold?: number };
      let abortReason = 'Gold deduction failed.';
      const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
        (current: { gold?: number } | null) => {
          const data = current ?? gambitSnapData;
          const gold = data.gold ?? 0;
          if (gold < gambitDef.goldCost) { abortReason = 'Not enough gold for this gambit.'; return undefined; }
          return { ...data, gold: gold - gambitDef.goldCost };
        },
      );
      if (!committed) throw new HttpsError('failed-precondition', abortReason);
    }

    // Penalty gambit reward: in a CASINO season the (inert) XP is paid to the
    // player as gold (xp × rate) and the XP is NOT accrued; in a map season the
    // XP is awarded normally. Bonuses have xp 0, so neither branch fires.
    const casinoGold = shell === 'casino' ? gambitCasinoGold(gambitDef) : 0;
    let logAmount = gambitDef.goldCost;                 // + = paid by player
    if (gambitDef.xp > 0) {
      if (shell === 'casino') {
        updates[sp(seasonId, `players/${uid}/gold`)] = ServerValue.increment(casinoGold);
        logAmount = -casinoGold;                        // − = paid TO the player (gold entering the economy)
      } else {
        updates[sp(seasonId, `missions/${missionId}/participants/${uid}/casinoXp`)] =
          ServerValue.increment(gambitDef.xp);
      }
    }

    // In a casino season the gambit XP is converted to gold, so don't let it
    // accrue into the (inert) shared xp floor.
    updates[sp(seasonId, `missions/${missionId}/casinoStats`)] =
      shell === 'casino' ? { ...result.stats, xp: currentStats.xp } : result.stats;
    if (result.potAdd > 0) {
      updates[sp(seasonId, `missions/${missionId}/pot`)] = ServerValue.increment(result.potAdd);
    }

    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid, playerName: seat.playerName, event: 'gambit', gambitDefId,
      amount: logAmount, potAdd: result.potAdd,
    });
    updates[logPath] = logEntry;
  }

  await db.ref().update(updates);
  return { ok: true };
});

// Lock in the player's result. Computes goldSwing from the committed hand, writes
// AdvSlots to the participant, marks the seat as played (immutable).
// If this is the last seat needed, triggers the deploy gate check.
export const lockCasinoResult = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, keepUids, manifest, seasonId: reqSeason } = request.data as {
    missionId?: string;
    keepUids?: number[] | null;   // cards to commit (≤ pickMax); omit to commit the whole hand
    // Slot-Fill manifest: the game (and optional slot name) the player named for
    // each committed card, keyed by card uid so it's order-independent. Every
    // committed card must carry a game — the manifest IS the submission.
    manifest?: Record<string, { game?: string; name?: string }>;
    seasonId?: string;
  };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);

  if (!seat.gambitPlayed)
    throw new HttpsError('failed-precondition', 'Resolve the gambit phase before locking.');

  const rawHand = seat.hand ?? [];
  if (rawHand.length === 0) throw new HttpsError('failed-precondition', 'No hand to lock.');

  // Validate the committed selection against the game's pickMax (≤5 everywhere).
  // Blackjack is push-your-luck: every drawn card is a committed game, and a seat
  // may discard AT MOST one (mandatory at the six-card cap). So its floor is
  // handLength−1 — you cannot cherry-pick a big hand down to a couple of cards.
  const pickMax = mission.casinoGame ? CASINO_GAMES[mission.casinoGame].pickMax : 5;
  const minKeep = mission.casinoGame === 'blackjack' ? Math.max(1, rawHand.length - 1) : 1;
  const sel = selectCommitted(rawHand, keepUids, pickMax, minKeep);
  if (!sel.ok) throw new HttpsError('invalid-argument', sel.reason);
  const hand = sel.committed;

  // The Slot-Fill config is the submission: a seat cannot fully lock in without
  // an attached Archipelago YAML. It is uploaded (owner-scoped) client-side before
  // this call, so enforce its presence here the same way the manifest games are.
  const yamlPath = `casino/${seasonId}/${missionId}/${uid}.yaml`;
  const [yamlExists] = await casinoBucket().file(yamlPath).exists();
  if (!yamlExists)
    throw new HttpsError('failed-precondition', 'Attach your Archipelago config (.yaml) before you can lock in.');

  const choice    = deckChoiceOf(seat);
  const goldSwing = applyDeckBoost(handStake(hand), choice);
  const slots     = cardsToSlots(hand);

  // Stamp the Slot-Fill manifest onto the slots. Keyed by card uid, so it's
  // independent of the committed order. Free text (the host reviews every game
  // against its card), so trim and cap. Every committed card must carry a game —
  // the manifest is the player's submission, gated the same way client-side.
  const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.trim().slice(0, n) : '');
  hand.forEach((card, i) => {
    const m    = manifest?.[String(card.uid)];
    const game = clip(m?.game, 120);
    const name = clip(m?.name, 80);
    if (!game) throw new HttpsError('failed-precondition', 'Every committed card needs a game before you can lock in.');
    slots[i].game = game;
    if (name) slots[i].name = name;
  });

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'lock', game: mission.casinoGame, goldSwing, deckChoice: choice,
  });

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${uid}/played`)]:    true,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/goldSwing`)]: goldSwing,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/slots`)]:     slots,
    // The committed cards, made PUBLIC so the landing can render them. They map
    // 1:1 to the slots above (same genre + value), so this exposes nothing the
    // slots don't already; the secret hand/deck below are still cleared.
    [sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCards`)]: hand,
    // The denominator for every pot fraction later carved off this seat. Stamped
    // once, here, and never moved: voiding or kicking a card must always carve
    // 1/lockedCount, not a growing slice of a shrinking hand.
    [sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCount`)]: hand.length,
    // Clear the draw DECK (seeing the remaining cards lets a player engineer their
    // hand). The HAND is deliberately KEPT — it's owner-read-only, and while the
    // table is still forming it lets the player re-select cards on a resubmit
    // ("cold feet" / "be bolder"). It is cleared at deploy (deployMission) and on
    // fold / leave / kick (clearSeatSecrets).
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]:  null,
    [logPath]: logEntry,
  };
  await db.ref().update(updates);

  // Re-read mission to check deploy gate.
  const updatedSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  const updated = updatedSnap.val() as GMMission;
  if (gmShouldDeploy(updated, now)) {
    await deployMission(seasonId, missionId, updated, now);
  }

  return { goldSwing, slots };
});

// Replace a locked seat's uploaded config. The new file is uploaded (owner-scoped)
// client-side first; this validates that a resubmit is allowed and clears any deny
// flag. Allowed while the table is still FORMING (a self-initiated setting tweak),
// or any time the host has DENIED the current config — even once the table is in
// progress, which is the only way a denied player can make their seat whole again.
export const resubmitCasinoYaml = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, manifest, keepUids, seasonId: reqSeason } = request.data as {
    missionId?: string;
    // Re-stamps the committed cards' games/names onto the existing slots, so a
    // player who reordered games while resubmitting has that order take effect.
    // Omit to leave the slots untouched (a config-only replacement).
    manifest?: Record<string, { game?: string; name?: string }>;
    // Card-change re-lock: the new committed selection out of the still-preserved
    // dealt hand. Only honored while FORMING for single-sitting games. Recomputes
    // goldSwing / lockedCards / slots. The gambit is NEVER touched.
    keepUids?: number[] | null;
    seasonId?: string;
  };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const snap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = snap.val() as GMMission;
  if (mission.type !== 'casino') throw new HttpsError('failed-precondition', 'Not a casino mission.');
  if (mission.state === 'complete') throw new HttpsError('failed-precondition', 'This table has already settled.');
  const seat = mission.participants?.[uid];
  if (!seat) throw new HttpsError('permission-denied', 'Not seated at this table.');
  if (!seat.played) throw new HttpsError('failed-precondition', 'Lock your hand in before submitting a config.');

  const denied = seat.yamlDenied === true;
  if (mission.state !== 'forming' && !denied)
    throw new HttpsError('failed-precondition', 'This table is locked in — only a denied config can be resubmitted.');

  const yamlPath = `casino/${seasonId}/${missionId}/${uid}.yaml`;
  const [exists] = await casinoBucket().file(yamlPath).exists();
  if (!exists) throw new HttpsError('failed-precondition', 'Attach your Archipelago config (.yaml) to resubmit.');

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${uid}/yamlDenied`)]:       null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/yamlDeniedReason`)]: null,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/yamlDeniedAt`)]:     null,
  };

  const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.trim().slice(0, n) : '');

  if (keepUids) {
    // ── Card-change re-lock ──────────────────────────────────────────────────
    // Re-select the committed cards from the still-preserved pool, then recompute
    // the reward and rebuild the slots.
    // Hold 'Em's pool is its persisted hole cards + the PUBLIC community (its
    // sitting 2 is a subset-select just like Seven Card Stud); every other game
    // selects from its full dealt hand.
    //
    // Allowed while FORMING (a self-initiated tweak) or, once the table is live,
    // ONLY on a host DENY. A denied player has to rebuild their config, and a card
    // they can't source a game for would otherwise strand them — so they may drop
    // it or swap in one they passed on. It is a re-selection out of the hand they
    // were already dealt: `deck` is nulled at deploy, so there is no reroll, no hit
    // and no fresh draw, and the gambit is never reopened.
    if (mission.state !== 'forming' && !denied)
      throw new HttpsError('failed-precondition', 'Cards can only be changed while the table is still forming.');

    let rawHand: DeckCard[];
    if (isFinale(mission)) {
      // ⚠️ The finale's pool is the ROW the seat took, not its whole board. The row
      // choice is NOT re-pickable (D4) — a re-pick means "keep a different subset
      // of the row you took", so offering the other ten cards would let a denied
      // player quietly trade up to a better row. `finaleRow` is stamped at lock, so
      // a seat somehow missing it has nothing safe to re-select from and is refused
      // by the empty-pool check below.
      const boardSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/board`)).get();
      const board = (boardSnap.val() as DeckCard[] | null) ?? [];
      rawHand = seat.finaleRow && board.length >= FINALE_BOARD_CARDS
        ? finaleRowIndices(seat.finaleRow).map(i => board[i]).filter(Boolean)
        : [];
    } else if (mission.casinoGame === 'holdem') {
      const holeSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/hole`)).get();
      const hole = (holeSnap.val() as DeckCard[] | null) ?? [];
      rawHand = holdemPool(hole, mission.community ?? []);
    } else {
      const handSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)).get();
      rawHand = (handSnap.val() as DeckCard[] | null) ?? [];
    }
    // Cards the host has struck off this seat leave the pool. Applied AFTER it is
    // built, so one rule covers all three shapes above — and it is the same rule
    // the client filters its own `resubmitPool` with, or we would offer a card
    // this call then refuses.
    rawHand = repickPool(rawHand, seat);
    if (rawHand.length === 0)
      throw new HttpsError('failed-precondition', 'Your dealt hand is no longer available to re-select.');

    const pickMax = mission.casinoGame ? CASINO_GAMES[mission.casinoGame].pickMax : 5;
    const minKeep = mission.casinoGame === 'blackjack' ? Math.max(1, rawHand.length - 1) : 1;
    const sel = selectCommitted(rawHand, keepUids, pickMax, minKeep);
    if (!sel.ok) throw new HttpsError('invalid-argument', sel.reason);
    const committed = sel.committed;

    const choice = deckChoiceOf(seat);
    // A finale slot's details line reads in STARS, so rebuilding it with the
    // default formatter would quietly swap every line to a gold figure that has
    // nothing to do with what the slot pays.
    const finStars = mission.finaleStars ?? {};
    const slots    = isFinale(mission)
      ? cardsToSlots(committed, c => finaleSlotDetails(c, c.name ? finStars[c.name] ?? 0 : 0))
      : cardsToSlots(committed);
    // A merc stays with its CARD. The rebuild starts from fresh slots, so carry
    // each own card's merc across by uid (claimed cards are a different uid space
    // and are carried whole below). A card the player drops takes its merc with it
    // — the slot no longer exists. This path is only open live on a host deny, so
    // it is admin-mediated, never a quiet way for an owner to shed their merc.
    const mercByUid = new Map<number, SlotMerc>();
    splitSeatCards(seat).own.forEach(({ card, slot }) => {
      if (slot.merc) mercByUid.set(card.uid, slot.merc);
    });
    committed.forEach((card, i) => {
      const m    = manifest?.[String(card.uid)];
      const game = clip(m?.game, 120);
      const name = clip(m?.name, 80);
      if (!game) throw new HttpsError('failed-precondition', 'Every committed card needs a game before you can resubmit.');
      slots[i].game = game;
      if (name) slots[i].name = name;
      const merc = mercByUid.get(card.uid);
      if (merc) (slots[i] as GMSlot).merc = merc;
    });

    // Slots this seat CLAIMED from someone else are not part of the re-selection —
    // they were never in this player's dealt pool and `selectCommitted` cannot see
    // them. Rebuilding the arrays without re-appending them would silently delete a
    // live Archipelago slot (and the pot fraction riding on it), so they are carried
    // through untouched, after the re-picked hand.
    const carried    = splitSeatCards(seat).claimed;
    const nextSlots  = [...slots, ...carried.map(c => c.slot)];
    const nextCards  = [...committed, ...carried.map(c => c.card)];
    const nextSeat: GMParticipant = { ...seat, slots: nextSlots, lockedCards: nextCards };
    const split      = splitSeatCards(nextSeat);
    const goldSwing  = seatGoldSwingFor(mission, nextSeat, split.own, split.claimed);

    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCards`)] = nextCards;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/goldSwing`)]   = goldSwing;
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/slots`)]       = nextSlots;
    // The re-pick changes how many cards this seat committed, so the pot denominator
    // moves with it. Claimed cards are excluded — they carry their own fraction, and
    // a card the host STRUCK stays in the denominator on a live table, or the seat
    // recovers weight the pot has already released elsewhere. The rule and the whole
    // of that reasoning live on `repickLockedCount`.
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/lockedCount`)] =
      repickLockedCount(mission.state, committed.length, seat);
    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid, playerName: seat.playerName, event: 'lock', game: mission.casinoGame, goldSwing, deckChoice: choice,
    });
    updates[logPath] = logEntry;
  } else if (manifest) {
    // ── Config-only: re-stamp the (possibly reordered) manifest onto existing slots.
    // Slots map 1:1 to the committed cards by index; only game/name change — details,
    // status and bonuses set during play are preserved. Every card still needs a game.
    //
    // Claimed slots are skipped: they arrived complete from a live room, their card
    // came from another seat's deck (so it is absent from this player's manifest),
    // and demanding a game for one would fail a resubmit that is otherwise valid.
    const cards = seat.lockedCards ?? [];
    const slots = seat.slots ?? [];
    const nextSlots = slots.map((s, i) => {
      if (s?.claimed) return s;
      const card = cards[i];
      const m    = card ? manifest[String(card.uid)] : undefined;
      const game = clip(m?.game, 120);
      const name = clip(m?.name, 80);
      if (!game) throw new HttpsError('failed-precondition', 'Every committed card needs a game before you can resubmit.');
      return { ...s, game, name };
    });
    updates[sp(seasonId, `missions/${missionId}/participants/${uid}/slots`)] = nextSlots;
  }

  await db.ref().update(updates);
  return { ok: true };
});

// ── Texas Hold 'Em (two-sitting) ──────────────────────────────────────────────
// Hold 'Em is the only casino game played across two sittings, both within
// `forming`. Sitting 1: ante + 2 hole cards, locked. Once the table is full
// (against its decayed max) and every seat has locked its holes, 5 shared
// community cards are dealt. Sitting 2: each seat either PLAYS ON (pays the
// play-on, picks ≤5 of hole+community, then the normal gambit → lock flow) or
// FOLDS (forfeits the ante; the seat is emptied and never reopened). If every
// seat folds, the table resets to its opening state but keeps its pot.

const HOLDEM_ANTE    = CASINO_GAMES.holdem.ante;    // 30
const HOLDEM_PLAY_ON = CASINO_GAMES.holdem.playOn;  // 50

function assertHoldem(mission: GMMission): void {
  if (mission.casinoGame !== 'holdem')
    throw new HttpsError('failed-precondition', "This table is not Texas Hold 'Em.");
}

// Deal the 5 shared community cards iff the table is at its decayed max and every
// seat has locked its holes. A transaction on communityDrawnAt claims the draw,
// so concurrent hole-locks (or a tick) can only deal the community once.
async function maybeDrawCommunity(
  db: ReturnType<typeof getDatabase>,
  seasonId: string,
  missionId: string,
  now: number,
): Promise<void> {
  const snap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!snap.exists()) return;
  const m = snap.val() as GMMission;
  if (m.type !== 'casino' || m.casinoGame !== 'holdem') return;
  if (m.state !== 'forming' || m.community || m.communityDrawnAt) return;
  const parts = Object.values(m.participants ?? {});
  if (parts.length === 0) return;
  if (gmFilledCount(m) < gmCurrentMaxSlots(m, now)) return;   // not full (after decay)
  if (!parts.every(p => p.holeLocked === true)) return;       // some hole not yet locked

  // Claim the draw atomically — first writer wins, others abort.
  const { committed } = await db.ref(sp(seasonId, `missions/${missionId}/communityDrawnAt`)).transaction(
    (current: number | null) => (current ? undefined : now),
  );
  if (!committed) return;
  await db.ref(sp(seasonId, `missions/${missionId}/community`)).set(drawCommunity());
}

// Sitting 1 — ante and lock two hole cards, then run the community-draw gate.
export const dealHoldemHole = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);
  assertHoldem(mission);
  if (seat.holeLocked) throw new HttpsError('failed-precondition', 'Your hole cards are already locked.');

  const potCut = potContribution(HOLDEM_ANTE);

  // Debit the ante (mirrors dealCasinoHand's transaction pattern).
  const playerSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  const snapData = playerSnap.val() as { gold?: number; disabled?: boolean };
  let abortReason = 'Gold deduction failed.';
  const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
    (current: { gold?: number; disabled?: boolean } | null) => {
      const data = current ?? snapData;
      if (data.disabled) { abortReason = 'Account restricted.'; return undefined; }
      const gold = data.gold ?? 0;
      if (gold < HOLDEM_ANTE) { abortReason = 'Not enough gold for the ante.'; return undefined; }
      return { ...data, gold: gold - HOLDEM_ANTE };
    },
  );
  if (!committed) throw new HttpsError('failed-precondition', abortReason);

  // Deal 2 hole cards from this seat's chosen deck variant (a SECRET).
  const choice = deckChoiceOf(seat);
  const hole   = makeDrawableDeck(shuffle(buildDeck(DECK_VARIANTS[choice].excludeTypes))).draw(2);

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'deal', game: 'holdem', amount: HOLDEM_ANTE, potAdd: potCut,
  });

  await db.ref().update({
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]:   hole,
    // A SECOND, persistent copy of the hole cards: play-on overwrites `hand` with
    // the chosen ≤5, so `hole` is what lets a forming resubmit rebuild the pool
    // (hole + public community) to re-select from. Cleared at deploy / leave.
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hole`)]:   hole,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/holeLocked`)]: true,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/startBy`)]:    null,
    [sp(seasonId, `missions/${missionId}/pot`)]: ServerValue.increment(potCut),
    [logPath]: logEntry,
  });

  await maybeDrawCommunity(db, seasonId, missionId, now);
  return { hole };
});

// Sitting 2 — play on: pay the play-on, choose ≤5 of the 2 hole + 5 community
// cards as the final hand, then proceed to the normal gambit → lock flow.
export const holdemPlayOn = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, selectedUids, seasonId: reqSeason } = request.data as {
    missionId?: string; selectedUids?: number[]; seasonId?: string;
  };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');
  if (!Array.isArray(selectedUids) || selectedUids.length === 0)
    throw new HttpsError('invalid-argument', 'Select at least one card.');
  if (selectedUids.length > 5)
    throw new HttpsError('invalid-argument', 'You may keep at most 5 cards.');
  if (new Set(selectedUids).size !== selectedUids.length)
    throw new HttpsError('invalid-argument', 'Duplicate card selected.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);
  assertHoldem(mission);
  if (!mission.community || !mission.communityDrawnAt)
    throw new HttpsError('failed-precondition', 'The community cards have not been dealt yet.');
  if (!seat.holeLocked) throw new HttpsError('failed-precondition', 'Lock your hole cards first.');

  // RE-PICK. The play-on buys the SITTING, not one specific five, so a seat that
  // has already played on may choose a different five out of the same seven at no
  // further cost — the same "re-pick until the point of no return" rule the
  // resubmit path applies after lock-in. mustCasinoSeat has already rejected a
  // locked seat (`played`) and a table past `forming`, so those are the bounds.
  // Nothing is charged, no pot cut is taken and no second `playon` audit entry is
  // written; only the seat's hand changes.
  const rePick = seat.playedOn === true;

  // Selectable pool = this seat's 2 hole cards (secret) + the 5 shared community.
  // Read the PERSISTED hole rather than `seat.hand`: on a re-pick `hand` has
  // already been narrowed to the previous five, and re-selecting out of that is
  // exactly the dead end this is fixing. Pre-play-on the two are identical, so the
  // fallback covers a seat dealt before `hole` was persisted.
  const holeSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants/${uid}/hole`)).get();
  const hole  = (holeSnap.val() as DeckCard[] | null) ?? seat.hand ?? [];
  const pool  = holdemPool(hole, mission.community);
  const byUid = new Map(pool.map(c => [c.uid, c]));
  const chosen: DeckCard[] = [];
  for (const u of selectedUids) {
    const card = byUid.get(u);
    if (!card) throw new HttpsError('invalid-argument', 'Selected a card not in your hand or the community.');
    chosen.push(card);
  }

  const potCut = potContribution(HOLDEM_PLAY_ON);

  const updates: Record<string, unknown> = {
    // The chosen final hand, as the seat's SECRET hand; the normal gambit → lock
    // flow (playCasinoGambit, then lockCasinoResult) takes it from here.
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]: chosen,
    [sp(seasonId, `missions/${missionId}/participants/${uid}/playedOn`)]: true,
  };

  if (!rePick) {
    // Debit the play-on.
    const playerSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
    if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
    const snapData = playerSnap.val() as { gold?: number };
    let abortReason = 'Gold deduction failed.';
    const { committed } = await db.ref(sp(seasonId, `players/${uid}`)).transaction(
      (current: { gold?: number } | null) => {
        const data = current ?? snapData;
        const gold = data.gold ?? 0;
        if (gold < HOLDEM_PLAY_ON) { abortReason = 'Not enough gold for the play-on.'; return undefined; }
        return { ...data, gold: gold - HOLDEM_PLAY_ON };
      },
    );
    if (!committed) throw new HttpsError('failed-precondition', abortReason);

    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid, playerName: seat.playerName, event: 'playon', game: 'holdem', amount: HOLDEM_PLAY_ON, potAdd: potCut,
    });
    updates[sp(seasonId, `missions/${missionId}/pot`)] = ServerValue.increment(potCut);
    updates[logPath] = logEntry;
  }

  await db.ref().update(updates);

  return { hand: chosen, rePick };
});

// Sitting 2 — fold after the reveal. Forfeits the ante (already paid; no refund).
// The seat is EMPTIED and not reopened. If this empties the table, it resets
// (participants cleared, decay reset, community cleared) but KEEPS its pot.
export const holdemFold = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  const uid = request.auth.uid;
  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db  = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(uid, reqSeason, db);
  const { mission, seat } = await mustCasinoSeat(db, seasonId, missionId, uid);
  assertHoldem(mission);
  if (!mission.community)
    throw new HttpsError('failed-precondition', 'You can only fold after the community reveal.');
  if (!seat.holeLocked)
    throw new HttpsError('failed-precondition', 'Nothing to fold — no hole cards locked.');

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid, playerName: seat.playerName, event: 'fold', game: 'holdem',
  });

  // Remove the seat and free the player's held claim immediately; clear secrets.
  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${uid}`)]:          null,
    [sp(seasonId, `players/${uid}/activeMissions/${missionId}`)]:         null,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/hand`)]: null,
    [secret(seasonId, `missions/${missionId}/participants/${uid}/deck`)]: null,
    [logPath]: logEntry,
  };

  // All-fold reset: if this empties the table, return it to its opening state —
  // clear participants/community, un-decay — but KEEP the pot.
  const remaining = Object.keys(mission.participants ?? {}).filter(id => id !== uid);
  if (remaining.length === 0) {
    updates[sp(seasonId, `missions/${missionId}/community`)]        = null;
    updates[sp(seasonId, `missions/${missionId}/communityDrawnAt`)] = null;
    updates[sp(seasonId, `missions/${missionId}/firstJoinAt`)]      = null;
  }

  await db.ref().update(updates);

  // A fold lowers the fill count; the remaining played seats may now be
  // deployable against the decayed max.
  if (remaining.length > 0) {
    const updatedSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
    const updated = updatedSnap.val() as GMMission;
    if (gmShouldDeploy(updated, now)) await deployMission(seasonId, missionId, updated, now);
  }

  return { folded: true, tableReset: remaining.length === 0 };
});

// ── Admin callables ───────────────────────────────────────────────────────────

async function requireAdmin(uid: string): Promise<void> {
  const db   = getDatabase();
  const snap = await db.ref('config/adminId').get();
  if (!snap.exists() || snap.val() !== uid)
    throw new HttpsError('permission-denied', 'Admin only.');
}

// The Storage bucket, resolved from the Functions runtime config (initializeApp()
// carries no storageBucket option, so ask for it explicitly).
function casinoBucket() {
  try {
    const cfg = JSON.parse(process.env.FIREBASE_CONFIG ?? '{}') as { storageBucket?: string };
    return cfg.storageBucket ? getStorage().bucket(cfg.storageBucket) : getStorage().bucket();
  } catch {
    return getStorage().bucket();
  }
}

// Admin: fetch every uploaded Slot-Fill YAML for a mission so the host can verify
// and generate the Archipelago room. Storage rules are owner-only (they can't
// read the RTDB adminId), so admin access goes through the Admin SDK here, which
// bypasses those rules. Works for a live OR settled mission (names come from
// missions, then missionsHistory). Returns file text (each ≤64KB, a few per table).
export const adminGetCasinoYamls = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);

  const [mSnap, hSnap] = await Promise.all([
    db.ref(sp(seasonId, `missions/${missionId}`)).get(),
    db.ref(sp(seasonId, `missionsHistory/${missionId}`)).get(),
  ]);
  const mission = (mSnap.exists() ? mSnap.val() : hSnap.exists() ? hSnap.val() : null) as GMMission | null;
  const nameOf = (uid: string) => mission?.participants?.[uid]?.playerName ?? uid;

  const prefix = `casino/${seasonId}/${missionId}/`;
  const [files] = await casinoBucket().getFiles({ prefix });

  const yamls: { uid: string; playerName: string; text: string }[] = [];
  for (const f of files) {
    if (!f.name.endsWith('.yaml')) continue;
    const uid = f.name.slice(prefix.length).replace(/\.yaml$/, '');
    const [buf] = await f.download();
    yamls.push({ uid, playerName: nameOf(uid), text: buf.toString('utf8') });
  }
  yamls.sort((a, b) => a.playerName.localeCompare(b.playerName));
  return { yamls };
});

// ── Admin: peek at what every seat is holding ─────────────────────────────────
//
// The host can already see the cards a seat COMMITTED (`lockedCards` is public —
// it maps 1:1 to the public slots). What this adds is the other half: the cards it
// did NOT commit. Those are exactly the alternative games a seat could still pick,
// which is the question the host is actually asking when weighing a config deny —
// and they live in seasonSecrets/, which no client, admin's included, may read.
// Hence a callable, going through the Admin SDK.
//
// The pool is assembled the same way the table assembles it:
//   · Hold 'Em — the seat's persisted `hole` plus the table's PUBLIC `community`,
//     both through holdemPool() so the two decks' uid namespaces can't collide.
//   · every other game — the dealt `hand`, which lockCasinoResult deliberately
//     KEEPS as the seat's re-selection pool.
// Committed cards are matched back into the pool by uid. A CLAIMED card came off
// another player's deck (a different uid namespace) and is absent from this pool,
// so it is identified by its index-aligned slot's `claimed` flag — never by uid,
// which can coincide across the two namespaces.
//
// Secrets are purged at settle (onMissionComplete drops the mission's whole secret
// subtree), so a settled table reports committed cards only. That is expected.
interface AdminPeekCard {
  card:      DeckCard;
  origin:    'hole' | 'community' | 'hand' | 'claimed';
  committed: boolean;
}

export const adminGetCasinoHands = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);

  const [mSnap, hSnap] = await Promise.all([
    db.ref(sp(seasonId, `missions/${missionId}`)).get(),
    db.ref(sp(seasonId, `missionsHistory/${missionId}`)).get(),
  ]);
  const mission = (mSnap.exists() ? mSnap.val() : hSnap.exists() ? hSnap.val() : null) as GMMission | null;
  if (!mission) throw new HttpsError('not-found', 'Mission not found.');
  if (mission.type !== 'casino') throw new HttpsError('failed-precondition', 'Not a casino table.');

  const community = (mission.community ?? []).filter(Boolean);
  const isHoldem  = mission.casinoGame === 'holdem';

  const seats: {
    uid: string; playerName: string; played: boolean; poolKnown: boolean; cards: AdminPeekCard[];
  }[] = [];

  // One read for the whole table rather than two per seat. It carries each seat's
  // `deck` as well — the draw deck NOBODY may see, its owner included, since it
  // would let a hand be engineered — so only `hand` and `hole` are ever unpacked.
  const secretsSnap = await db.ref(secret(seasonId, `missions/${missionId}/participants`)).get();
  const secrets = (secretsSnap.val() ?? {}) as Record<string, { hand?: DeckCard[]; hole?: DeckCard[] }>;

  for (const [uid, seat] of Object.entries(mission.participants ?? {})) {
    if (!seat) continue;

    const hand = (secrets[uid]?.hand ?? []).filter(Boolean);
    const hole = (secrets[uid]?.hole ?? []).filter(Boolean);

    // Hold 'Em's pool spans two decks; every other game is the one dealt hand.
    // Pre-reveal, a Hold 'Em seat is just its hole cards — community is still empty.
    const pool: AdminPeekCard[] = isHoldem
      ? holdemPool(hole, community).map((card, i) => ({
          card, origin: i < hole.length ? ('hole' as const) : ('community' as const), committed: false,
        }))
      : hand.map(card => ({ card, origin: 'hand' as const, committed: false }));

    const { own, claimed } = splitSeatCards(seat);
    const ownUids = new Set(own.map(p => p.card.uid));
    for (const entry of pool) if (ownUids.has(entry.card.uid)) entry.committed = true;

    // A committed card the pool can't account for still has to show — it is the
    // half the host most needs. Happens on a settled table (secrets purged) and on
    // Hold 'Em hands dealt before the community uid namespacing landed.
    const cards = [...pool];
    for (const p of own) {
      if (!pool.some(e => e.committed && e.card.uid === p.card.uid)) {
        cards.push({ card: p.card, origin: 'hand', committed: true });
      }
    }
    for (const p of claimed) cards.push({ card: p.card, origin: 'claimed', committed: true });

    seats.push({
      uid,
      playerName: seat.playerName ?? uid,
      played:     seat.played === true,
      poolKnown:  pool.length > 0,
      cards,
    });
  }

  seats.sort((a, b) => a.playerName.localeCompare(b.playerName));
  return { seats, game: mission.casinoGame ?? null };
});

// Admin: deny a seat's config. Invalidates it (deletes the stored file so the host
// can't accidentally build the room from a rejected YAML) and flags the seat so the
// player is prompted to resubmit — works whether the table is forming or already in
// progress. The player fixes it via resubmitCasinoYaml, which clears the flag.
export const adminDenyCasinoYaml = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, playerId, reason, seasonId: reqSeason } = request.data as {
    missionId?: string; playerId?: string; reason?: string; seasonId?: string;
  };
  if (!missionId || !playerId) throw new HttpsError('invalid-argument', 'Missing parameters.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const snap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = snap.val() as GMMission;
  if (mission.type !== 'casino') throw new HttpsError('failed-precondition', 'Not a casino mission.');
  if (mission.state === 'complete') throw new HttpsError('failed-precondition', 'This table has already settled.');
  if (!mission.participants?.[playerId]) throw new HttpsError('not-found', 'Player not seated at this table.');

  await deleteSeatYaml(seasonId, missionId, playerId);

  const reasonTxt = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
  await db.ref().update({
    [sp(seasonId, `missions/${missionId}/participants/${playerId}/yamlDenied`)]:       true,
    [sp(seasonId, `missions/${missionId}/participants/${playerId}/yamlDeniedReason`)]: reasonTxt || null,
    [sp(seasonId, `missions/${missionId}/participants/${playerId}/yamlDeniedAt`)]:     Date.now(),
  });
  return { ok: true };
});

// Admin: remove ONE committed card (and its slot) from a casino seat, recomputing
// the seat's reward in the same atomic write. Two modes, and the difference is
// entirely about what happens to the removed slot's share of the pot:
//
//   VOID (default) — the slot is dead. Nobody can take it over, and its pot weight
//     is RELEASED back to the table: `casinoVoidedShare` grows, which shrinks the
//     settle denominator and raises every remaining seat's share. Use it when the
//     card is simply unplayable (broken game, unfillable genre). No warning — the
//     player did nothing wrong, they just lose that card's value and its fraction.
//
//   KICK — the Archipelago slot is fine and someone else can finish it, so it is
//     reopened as a claimable slot carrying the card and its 1/lockedCount pot
//     fraction. That weight is RESERVED: paid to whoever claims it, and simply
//     never paid if nobody does. Punitive, so it also writes a PlayerWarning.
//
// A casino seat is THREE fields that must agree: `slots` (what the player plays),
// `lockedCards` (index-aligned 1:1 to the slots, and the only surviving record of
// each card's gold value), and `goldSwing` (the stored number settlement actually
// pays — it is NOT re-derived from the slots at completion). Editing `slots` alone
// through the generic row editor leaves the other two stale: the seat over-pays,
// and the next resubmit maps games onto the wrong cards because the index-alignment
// is broken. This callable is the only safe way to shorten a casino seat.
//
// While the table is FORMING — or on any deny — the player can re-pick their own
// cards through resubmitCasinoYaml, which is always preferable to a host edit.
export const adminRemoveCasinoSlot = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, playerId, slotIndex, mode, seasonId: reqSeason } = request.data as {
    missionId?: string; playerId?: string; slotIndex?: number;
    mode?: 'void' | 'kick';   // omitted = void, preserving the original behaviour
    seasonId?: string;
  };
  if (!missionId || !playerId || typeof slotIndex !== 'number' || !Number.isInteger(slotIndex))
    throw new HttpsError('invalid-argument', 'Missing missionId, playerId or slotIndex.');
  const kick = mode === 'kick';

  const db = getDatabase();
  const now = Date.now();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const snap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = snap.val() as GMMission;
  if (mission.type !== 'casino') throw new HttpsError('failed-precondition', 'Not a casino mission.');
  if (mission.state === 'complete') throw new HttpsError('failed-precondition', 'This table has already settled.');
  const seat = mission.participants?.[playerId];
  if (!seat) throw new HttpsError('not-found', 'Player not seated at this table.');
  if (!seat.played && claimedWeight(seat) <= 0)
    throw new HttpsError('failed-precondition', 'This seat has not locked a hand yet.');
  // A kicked slot is offered to a replacement, which only makes sense once the AP
  // room exists — before deploy there is nothing to take over.
  if (kick && mission.state !== 'inprogress')
    throw new HttpsError('failed-precondition',
      'A slot can only be kicked once the table is in progress — void it instead.');

  const cards = (seat.lockedCards ?? []).filter(Boolean);
  const slots = (seat.slots ?? []).filter(Boolean);
  if (cards.length !== slots.length)
    throw new HttpsError('failed-precondition',
      `Seat is inconsistent (${cards.length} cards vs ${slots.length} slots) — repair it before removing a slot.`);
  if (slotIndex < 0 || slotIndex >= slots.length)
    throw new HttpsError('invalid-argument', 'Slot index out of range.');
  if (slots.length <= 1)
    throw new HttpsError('failed-precondition',
      'A seat must keep at least one slot — void or kick the whole seat instead of emptying it.');

  const struckCard = cards[slotIndex];
  const struckSlot = slots[slotIndex];
  const nextCards  = cards.filter((_, i) => i !== slotIndex);
  const nextSlots  = slots.filter((_, i) => i !== slotIndex);

  // The removed slot's pot fraction. A slot the seat CLAIMED carries the fraction
  // it arrived with — it was carved off a DIFFERENT seat with its own lockedCount,
  // so this seat's denominator has nothing to do with it.
  const { own }    = splitSeatCards(seat);
  const wasClaimed = !!struckSlot.claimed;
  const denom      = seatLockedCount(seat, own);
  const fraction   = wasClaimed
    ? (struckSlot.claimedFraction ?? 0)
    : (denom > 0 ? 1 / denom : 0);

  const nextSeat: GMParticipant = { ...seat, lockedCards: nextCards, slots: nextSlots };
  const split     = splitSeatCards(nextSeat);
  const goldSwing = seatGoldSwingFor(mission, nextSeat, split.own, split.claimed);

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid: playerId, playerName: seat.playerName, event: kick ? 'adminkick' : 'adminvoid',
    game: mission.casinoGame, goldSwing, deckChoice: deckChoiceOf(seat), cardName: struckCard?.name,
  });

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${playerId}/lockedCards`)]: nextCards,
    [sp(seasonId, `missions/${missionId}/participants/${playerId}/slots`)]:       nextSlots,
    [sp(seasonId, `missions/${missionId}/participants/${playerId}/goldSwing`)]:   goldSwing,
    [logPath]: logEntry,
  };

  // A struck OWN card must never come back through a re-pick — see the field's own
  // note on GMParticipant. Written in the SAME atomic update as the removal, so a
  // seat can never exist in a state where the card is gone from `lockedCards` but
  // still offered by `resubmitCasinoYaml`.
  if (!wasClaimed && struckCard) {
    const already = (seat.removedCardUids ?? []).filter(u => typeof u === 'number');
    updates[sp(seasonId, `missions/${missionId}/participants/${playerId}/removedCardUids`)] =
      already.includes(struckCard.uid) ? already : [...already, struckCard.uid];
  }

  if (kick) {
    // A kicked card is abandoned work: the player may not claim it back, nor merc
    // on this table (see KickRecord) — even though they keep the rest of their seat.
    updates[sp(seasonId, `missions/${missionId}/kickedPlayers/${playerId}`)] =
      { at: now, name: seat.playerName } satisfies KickRecord;
    // Reserved: the fraction rides on the claimable slot, not back to the table.
    const claimRef = db.ref(sp(seasonId, `missions/${missionId}/claimableSlots`)).push();
    updates[sp(seasonId, `missions/${missionId}/claimableSlots/${claimRef.key}`)] =
      makeClaimEntry(struckSlot, struckCard, fraction, seat, now);
    const warnRef = db.ref(sp(seasonId, `players/${playerId}/warnings`)).push();
    updates[sp(seasonId, `players/${playerId}/warnings/${warnRef.key}`)] = {
      timestamp: now,
      message:   `Slot removed from ${gmMissionLabel(mission)} by admin.`,
      auto:      true,
    };
  } else if (fraction > 0 && mission.state === 'inprogress') {
    // Released: shrinks the settle denominator, raising every survivor's share.
    // Pre-deploy there is no denominator yet (casinoShareUnits is banked at deploy
    // from the seats still present), so a forming void needs no bookkeeping.
    //
    // ⚠️ Deliberately NOT forked for the finale, against WS-G's sketch. With a zero
    // pot the increment pays nothing either way (casinoPotShares short-circuits on
    // `pot <= 0`), so skipping it would buy no behaviour — and it would make the
    // bookkeeping INCONSISTENT: deployMission banks casinoShareUnits for a finale
    // unforked, so suppressing only the releases would leave units counted and
    // their returns not. If anything ever does give the finale a pot — the exact
    // risk §0.4 of the impl doc names — a consistent-but-inert denominator divides
    // correctly, while a half-kept one silently overpays. Both or neither; this is
    // both.
    updates[sp(seasonId, `missions/${missionId}/casinoVoidedShare`)] = ServerValue.increment(fraction);
  }

  await db.ref().update(updates);
  return { ok: true, goldSwing, remaining: nextSlots.length, mode: kick ? 'kick' : 'void' };
});

// Admin: withdraw a claimable slot nobody took up. The pot weight reserved on it
// would otherwise stay unpaid forever, so releasing it hands that share back to
// the table — turning an unanswered kick into a void after the fact.
export const adminReleaseClaimableSlot = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, slotKey, seasonId: reqSeason } = request.data as {
    missionId?: string; slotKey?: string; seasonId?: string;
  };
  if (!missionId || !slotKey) throw new HttpsError('invalid-argument', 'Missing missionId or slotKey.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const snap = await db.ref(sp(seasonId, `missions/${missionId}/claimableSlots/${slotKey}`)).get();
  if (!snap.exists()) throw new HttpsError('not-found', 'That open spot is already gone.');

  const raw      = snap.val() as GMSlot[] | ClaimableEntry;
  const fraction = Array.isArray(raw) ? 0 : (raw?.potFraction ?? 0);

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/claimableSlots/${slotKey}`)]: null,
  };
  if (fraction > 0) {
    updates[sp(seasonId, `missions/${missionId}/casinoVoidedShare`)] = ServerValue.increment(fraction);
  }
  await db.ref().update(updates);
  return { ok: true, released: fraction };
});

// Admin: remove a whole casino seat WITHOUT reopening any of it — the no-fault
// counterpart to kicking the player. Every card the seat holds is killed, all of
// its pot weight is released back to the table (raising the survivors' shares),
// and nothing is left for anyone to claim. No warning and no status incident: a
// void says the seat was unplayable, not that the player abandoned it.
export const adminVoidCasinoSeat = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, playerId, seasonId: reqSeason } = request.data as {
    missionId?: string; playerId?: string; seasonId?: string;
  };
  if (!missionId || !playerId) throw new HttpsError('invalid-argument', 'Missing missionId or playerId.');

  const db  = getDatabase();
  const now = Date.now();
  const { seasonId, shell } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const snap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!snap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = snap.val() as GMMission;
  if (mission.type !== 'casino') throw new HttpsError('failed-precondition', 'Not a casino mission.');
  if (mission.state === 'complete') throw new HttpsError('failed-precondition', 'This table has already settled.');
  const seat = mission.participants?.[playerId];
  if (!seat) throw new HttpsError('not-found', 'Player not seated at this table.');

  const { own } = splitSeatCards(seat);
  const released = seatTotalWeight(seat, own);

  const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
    uid: playerId, playerName: seat.playerName, event: 'adminvoid',
    game: mission.casinoGame, deckChoice: deckChoiceOf(seat), goldSwing: 0,
  });

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${playerId}`)]: null,
    [sp(seasonId, `players/${playerId}/activeMissions/${missionId}`)]: null,
    ...clearSeatSecrets(seasonId, missionId, playerId),
    // Forming only (no-op once live): the seat's gambit leaves with it.
    ...revertSeatGambitUpdates(seasonId, missionId, mission, playerId, shell),
    [logPath]: logEntry,
  };
  // Only meaningful once the table is live. `casinoShareUnits` is banked at deploy
  // from whoever is still seated, so a seat pulled before that was never counted —
  // releasing its weight would shrink a denominator it was never part of. (deploy
  // also resets casinoVoidedShare, so this is belt-and-braces, but the arithmetic
  // should be right on its own rather than rescued downstream.)
  if (released > 0 && mission.state === 'inprogress') {
    updates[sp(seasonId, `missions/${missionId}/casinoVoidedShare`)] = ServerValue.increment(released);
  }
  // Forming tables reset their decay clock when the last seat leaves, exactly as
  // a kick does — otherwise the replacement cohort inherits a stale countdown.
  if (mission.state === 'forming') {
    const remaining = Object.keys(mission.participants ?? {}).filter(id => id !== playerId);
    if (remaining.length === 0) updates[sp(seasonId, `missions/${missionId}/firstJoinAt`)] = null;
  }

  await db.ref().update(updates);
  await deleteSeatYaml(seasonId, missionId, playerId);
  return { ok: true, released, at: now };
});

// Admin: disable/enable a player as a real kill-switch. Sets the per-season game
// flag (every other callable gates on `players/{uid}/disabled`) AND the Firebase
// Auth account — the latter is the ONLY thing that can stop a direct Storage upload,
// since Storage rules can't read RTDB. Disabling blocks new sign-ins/token minting;
// revoking refresh tokens forces re-auth (an already-issued ID token stays valid up
// to ~1h). A player who never signed in has no Auth record — the game flag still
// applies. Refuses to disable the admin's own account (lockout guard).
export const adminSetPlayerDisabled = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { playerId, disabled, seasonId: reqSeason } = request.data as {
    playerId?: string; disabled?: boolean; seasonId?: string;
  };
  if (!playerId || typeof disabled !== 'boolean')
    throw new HttpsError('invalid-argument', 'Missing playerId or disabled flag.');
  if (disabled && playerId === request.auth.uid)
    throw new HttpsError('failed-precondition', 'You cannot disable your own account.');

  const db = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);

  // 1) Per-season game flag — what the shop/mission/kmk callables check.
  await db.ref(sp(seasonId, `players/${playerId}/disabled`)).set(disabled ? true : null);

  // 2) Firebase Auth account — gates direct Storage uploads (rules can't see the flag).
  await setAuthDisabled(playerId, disabled);

  return { ok: true };
});

// ── Ban list ──────────────────────────────────────────────────────────────────
//
// Disable (above) is REACTIVE — it needs an existing player record and Auth
// account. The ban list is PRE-EMPTIVE: `exchangeDiscordCode` consults it before
// minting anything, so a banned Discord ID can never become a player in the
// first place. Ban covers disable's ground too, so banning someone already
// playing is a single action.

/** Firebase Auth half of the kill-switch. Tolerates a never-signed-in user. */
async function setAuthDisabled(uid: string, disabled: boolean): Promise<void> {
  try {
    await getAuth().updateUser(uid, { disabled });
    if (disabled) await getAuth().revokeRefreshTokens(uid);
  } catch (err) {
    if ((err as { code?: string }).code !== 'auth/user-not-found') throw err;
  }
}

/**
 * Accept either a raw Discord snowflake ("123456789012345678") or the uid form
 * ("discord_123456789012345678") and return the bare snowflake. Rejects anything
 * else — a typo'd/partial id would otherwise create a ban entry that silently
 * never matches.
 */
function normalizeDiscordId(input: string): string {
  const id = input.trim().replace(/^discord_/, '');
  if (!/^\d{17,20}$/.test(id))
    throw new HttpsError('invalid-argument',
      'Expected a Discord user ID (17–20 digits). In Discord: Settings → Advanced → Developer Mode, then right-click the user → Copy User ID.');
  return id;
}

/** Every season id in config, live + draft + archived — a ban applies to all. */
async function allSeasonIds(db: ReturnType<typeof getDatabase>): Promise<string[]> {
  const config = await getConfig(db);
  return [
    ...Object.keys(config.seasonList ?? {}),
    ...Object.keys(config.draftSeasons ?? {}),
  ];
}

// Admin: ban a Discord account outright. Writes the pre-emptive ban entry AND
// applies the existing kill-switch (Auth account + every season's `disabled`
// flag), so it works whether or not the person has ever signed in. The season
// flags are swept across ALL seasons rather than just the active one because a
// ban is not season-scoped.
export const adminBanDiscordId = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { discordId: rawId, reason } = request.data as { discordId?: string; reason?: string };
  if (!rawId) throw new HttpsError('invalid-argument', 'Missing discordId.');

  const discordId = normalizeDiscordId(rawId);
  const uid       = `discord_${discordId}`;
  // Lockout guard, mirroring adminSetPlayerDisabled.
  if (uid === request.auth.uid)
    throw new HttpsError('failed-precondition', 'You cannot ban your own account.');

  const db = getDatabase();

  await db.ref(`config/bannedDiscordIds/${discordId}`).update({
    reason: reason?.trim() || null,
    ts:     Date.now(),
    by:     request.auth.uid,
  });

  // Cover the already-joined case: flag them out of every season they actually
  // have a record in, then kill the Auth account. An ID token already issued
  // stays valid up to ~1h — the season flags are what stop them acting in that
  // window.
  //
  // ⚠️ MUST check for an existing record first. RTDB creates missing ancestors on
  // write, so a blind `players/{uid}/disabled = true` in a season the player was
  // never in CREATES a phantom record holding only that flag — no id, no
  // displayName — which then renders as a nameless RESTRICTED card on the admin
  // Players page. Skipping absent records loses nothing: the ban gate in
  // exchangeDiscordCode stops them before `createSeasonPlayer` ever runs, so
  // there is no future season record for the flag to have pre-empted.
  //
  // Probe `/id` rather than the player node itself — a phantom from before this
  // fix "exists" as a node but has no `id`, so this also self-heals those.
  const seasonIds = await allSeasonIds(db);
  const present   = await Promise.all(seasonIds.map(async seasonId => ({
    seasonId,
    real: (await db.ref(sp(seasonId, `players/${uid}/id`)).get()).exists(),
  })));
  const updates: Record<string, unknown> = {};
  for (const { seasonId, real } of present) {
    if (real) {
      updates[sp(seasonId, `players/${uid}/disabled`)] = true;
    } else {
      // No `id` — either genuinely absent (null is a no-op) or a phantom left by
      // the earlier blind-write version of this function. Either way, clear it.
      updates[sp(seasonId, `players/${uid}`)] = null;
    }
  }
  if (Object.keys(updates).length) await db.ref().update(updates);

  await setAuthDisabled(uid, true);

  return { ok: true, discordId };
});

// Admin: lift a ban. Clears the ban entry and re-enables the Auth account, but
// deliberately leaves each season's `disabled` flag ALONE — unbanning is "you
// may sign in again", not "your old season records are reinstated". Use the
// per-player enable toggle for that, so the two decisions stay separate.
export const adminUnbanDiscordId = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { discordId: rawId } = request.data as { discordId?: string };
  if (!rawId) throw new HttpsError('invalid-argument', 'Missing discordId.');

  const discordId = normalizeDiscordId(rawId);
  const db = getDatabase();

  await db.ref(`config/bannedDiscordIds/${discordId}`).remove();
  await setAuthDisabled(`discord_${discordId}`, false);

  return { ok: true, discordId };
});


export const adminKickMissionParticipant = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, playerId, seasonId: reqSeason } = request.data as { missionId?: string; playerId?: string; seasonId?: string };
  if (!missionId || !playerId) throw new HttpsError('invalid-argument', 'Missing parameters.');

  const db = getDatabase();
  const { seasonId, shell } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const missionSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = missionSnap.val() as GMMission;
  if (mission.state !== 'forming' && mission.state !== 'inprogress')
    throw new HttpsError('failed-precondition', 'Mission is not active.');

  const participant = mission.participants?.[playerId];
  if (!participant) throw new HttpsError('not-found', 'Participant not found.');

  const label   = gmMissionLabel(mission);
  const now     = Date.now();

  const updates: Record<string, unknown> = {
    [sp(seasonId, `missions/${missionId}/participants/${playerId}`)]:  null,
    [sp(seasonId, `players/${playerId}/activeMissions/${missionId}`)]: null,
    // Clear the secret hand/deck too — otherwise the orphan blocks the next seat.
    ...clearSeatSecrets(seasonId, missionId, playerId),
    // Forming casino only (no-op otherwise): the seat's gambit leaves with it.
    ...revertSeatGambitUpdates(seasonId, missionId, mission, playerId, shell),
  };

  // The void/kick distinction — and the warning that comes with a kick — only
  // exists once a table is LIVE. Pulling someone off a still-forming casino table
  // is always no-fault: they forfeit everything they anted in, and that lost wager
  // is the whole penalty. Marking their record on top of it would punish twice for
  // a table that never even ran. (Non-casino missions have no wager to forfeit, so
  // they keep warning on any kick.)
  const noFault = mission.state === 'forming' && mission.type === 'casino';
  if (!noFault) {
    // A kick is the HARD consequence; status incidents are the soft nag counter.
    // Leaving them would fire the >=5 auto-warning again at completion, for a
    // world this player no longer occupies -- double jeopardy for one
    // abandonment (map plan decision 36). A no-fault removal never wrote one.
    updates[sp(seasonId, `missions/${missionId}/statusIncidents/${playerId}`)] = null;
    const warnRef = db.ref(sp(seasonId, `players/${playerId}/warnings`)).push();
    updates[sp(seasonId, `players/${playerId}/warnings/${warnRef.key}`)] = {
      timestamp: now,
      message:   `Removed from ${label} by admin.`,
      auto:      true,
    };
  }

  // Only a LIVE kick abandons anything — a forming removal reopens nothing.
  if (mission.state === 'inprogress') {
    updates[sp(seasonId, `missions/${missionId}/kickedPlayers/${playerId}`)] =
      { at: now, name: participant.playerName } satisfies KickRecord;
  }

  if (mission.state === 'forming') {
    // Reset the decay timer if this was the last participant.
    const remaining = Object.keys(mission.participants ?? {}).filter(id => id !== playerId);
    if (remaining.length === 0) {
      updates[sp(seasonId, `missions/${missionId}/firstJoinAt`)] = null;
    }
  } else if (mission.type === 'casino') {
    // A casino seat is reopened one card at a time. Each card is an independent
    // Archipelago slot with its own gold value, so bundling them into a single
    // claimable entry would force one replacement to take the whole hand — and
    // would throw away the per-card values, which survive nowhere else. Each entry
    // carries its card and its 1/lockedCount share of the pot; a slot this seat had
    // itself claimed is passed on with the fraction it arrived with.
    const { own, paired } = splitSeatCards(participant);
    const denom = seatLockedCount(participant, own);
    for (const { card, slot } of paired) {
      const fraction = slot.claimed
        ? (slot.claimedFraction ?? 0)
        : (denom > 0 ? 1 / denom : 0);
      const claimRef = db.ref(sp(seasonId, `missions/${missionId}/claimableSlots`)).push();
      updates[sp(seasonId, `missions/${missionId}/claimableSlots/${claimRef.key}`)] =
        makeClaimEntry(slot, card, fraction, participant, now);
    }
    const [logPath, logEntry] = casinoLogWrite(db, seasonId, missionId, {
      uid: playerId, playerName: participant.playerName, event: 'adminkick',
      game: mission.casinoGame, deckChoice: deckChoiceOf(participant), goldSwing: 0,
    });
    updates[logPath] = logEntry;
  } else {
    // inprogress, non-casino — preserve slot info as one claimable entry.
    const slotsToAdd: GMSlot[] = participant.slots?.length
      ? participant.slots.map(s => ({
          name: s.name, game: s.game,
          ...(s.bonusXP   ? { bonusXP:   s.bonusXP   } : {}),
          ...(s.bonusGold ? { bonusGold: s.bonusGold } : {}),
        }))
      : [{ name: '', game: '' }];
    const claimRef = db.ref(sp(seasonId, `missions/${missionId}/claimableSlots`)).push();
    updates[sp(seasonId, `missions/${missionId}/claimableSlots/${claimRef.key}`)] = slotsToAdd;
  }

  await db.ref().update(updates);
  // A kicked player is no longer the seat's owner — drop their submitted config.
  if (mission.type === 'casino') await deleteSeatYaml(seasonId, missionId, playerId);
  return { success: true };
});

export const adminForceDeploy = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');
  await requireAdmin(request.auth.uid);

  const { missionId, seasonId: reqSeason } = request.data as { missionId?: string; seasonId?: string };
  if (!missionId) throw new HttpsError('invalid-argument', 'Missing missionId.');

  const db          = getDatabase();
  const { seasonId } = await resolveWriteSeason(request.auth.uid, reqSeason, db);
  const missionSnap = await db.ref(sp(seasonId, `missions/${missionId}`)).get();
  if (!missionSnap.exists()) throw new HttpsError('not-found', 'Mission not found.');
  const mission = missionSnap.val() as GMMission;
  if (mission.state !== 'forming')
    throw new HttpsError('failed-precondition', 'Mission is not forming.');

  await deployMission(seasonId, missionId, mission, Date.now());
  return { success: true };
});


// ── syncPlayerProfile ─────────────────────────────────────────────────────────
// Callable by the player themselves (or admin targeting any uid via targetUid).
// Performs a full audit of completed tiles and missionsHistory to set the exact
// tile count, mission count, and game list on the player's profile — replacing
// incremental counts that may have been missed due to Cloud Function failures.

export const syncPlayerProfile = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { targetUid, seasonId: reqSeason } = request.data as { targetUid?: string; seasonId?: string };
  const callerUid = request.auth.uid;
  const db = getDatabase();

  const config   = await getConfig(db);
  const seasonId = reqSeason || config.activeSeasonId;
  const isAdmin  = config.adminId === callerUid;

  let uid = callerUid;
  if (targetUid && targetUid !== callerUid) {
    if (!isAdmin) throw new HttpsError('permission-denied', 'Admin only.');
    uid = targetUid;
  }
  // A non-admin may only sync their own profile for the active season.
  if (!isAdmin && seasonId !== config.activeSeasonId)
    throw new HttpsError('permission-denied', 'Season not available.');

  const playerSnap = await db.ref(sp(seasonId, `players/${uid}`)).get();
  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  const player = playerSnap.val() as PlayerRecord;

  const [tilesSnap, historySnap] = await Promise.all([
    db.ref(sp(seasonId, 'tiles')).get(),
    db.ref(sp(seasonId, 'missionsHistory')).get(),
  ]);

  let tileCount = 0;
  const gameNames = new Set<string>();

  if (tilesSnap.exists()) {
    const tiles = tilesSnap.val() as Record<string, { state: string; adventurers?: Record<string, AdvEntry> }>;
    for (const tile of Object.values(tiles)) {
      if (tile.state !== 'complete') continue;
      let playerWasHere = false;
      for (const adv of Object.values(tile.adventurers ?? {})) {
        if (adv.owner !== uid) continue;
        playerWasHere = true;
        for (const slot of normalizeArray(adv.slots)) {
          if (slot.game?.trim()) gameNames.add(normalizeGameName(slot.game));
        }
      }
      if (playerWasHere) tileCount++;
    }
  }

  // Split exactly the way onMissionComplete does — on the MISSION's type, not on
  // the season's shell, because a map season can run casino tables too. A casino
  // table counts towards `handsPlayed`; everything else towards `missions`.
  let missionCount = 0;
  let handsPlayed  = 0;
  if (historySnap.exists()) {
    const missions = historySnap.val() as Record<string, GMMission>;
    for (const mission of Object.values(missions)) {
      if (mission.state !== 'complete') continue;
      const participant = mission.participants?.[uid];
      if (!participant) continue;
      if (mission.type === 'casino') handsPlayed++; else missionCount++;
      for (const slot of normalizeArray(participant.slots as GMSlot[] | Record<string, GMSlot> | undefined)) {
        if (slot.game?.trim()) gameNames.add(normalizeGameName(slot.game));
      }
    }
  }

  const base = `profiles/players/${uid}`;
  const updates: Record<string, unknown> = {
    [`${base}/id`]:            uid,
    [`${base}/displayName`]:   player.displayName,
    [`${base}/discordHandle`]: player.discordHandle ?? null,
    [`${base}/avatarHash`]:    player.avatarHash    ?? null,
    [`${base}/joinedAt`]:      player.joinedAt      ?? null,
  };

  // A casino-only season's event record is deliberately gold/handsPlayed/games
  // (see docs/profile-site-handoff.md §2b) — writing xp/tiles/missions into it
  // would invent fields the profile site is documented not to expect, and this
  // audit is the repair path for exactly those casino counters, so it has to
  // produce the same shape the trigger does.
  const shell: SeasonShell = seasonInfo(config, seasonId)?.shell ?? 'map';
  if (shell !== 'casino') {
    updates[`${base}/events/${seasonId}/xp`]       = player.xp ?? 0;
    updates[`${base}/events/${seasonId}/tiles`]    = tileCount;
    updates[`${base}/events/${seasonId}/missions`] = missionCount;
  }
  if (handsPlayed > 0 || shell === 'casino') {
    updates[`${base}/events/${seasonId}/gold`]        = player.gold ?? 0;
    updates[`${base}/events/${seasonId}/handsPlayed`] = handsPlayed;
  }

  // Set-once, like both triggers. This used to write unconditionally, which let
  // an audit run in a later season stomp the event a player first scored in.
  const firstEvent = (await db.ref(`${base}/firstEvent`).get()).val() as string | null;
  if (!firstEvent && (tileCount > 0 || missionCount > 0 || handsPlayed > 0)) {
    updates[`${base}/firstEvent`] = seasonId;
  }

  for (const g of gameNames) {
    updates[`${base}/events/${seasonId}/games/${gameKey(g)}`] = true;
  }

  if (player.discordHandle) {
    updates[`profiles/handleIndex/${handleKey(player.discordHandle)}`] = uid;
  }

  await db.ref().update(updates);
  return { tileCount, missionCount, handsPlayed, gameCount: gameNames.size };
});


// ── onMissionComplete ─────────────────────────────────────────────────────────
// Mirrors onTileComplete: fires when a completed mission is archived to
// missionsHistory and updates participant profiles with XP snapshot, mission
// count, games from slots, and identity fields.

export const onMissionComplete = onValueCreated(
  'seasons/{seasonId}/missionsHistory/{missionId}',
  async (event) => {
    const mission = event.data.val() as GMMission | null;
    if (!mission || mission.state !== 'complete') return;

    const seasonId = event.params.seasonId;
    const db = getDatabase();

    // Purge the table's secret subtree. Deploy only drops the draw DECK now — the
    // dealt hands survive so a host-denied seat can re-select its cards while in
    // progress — so settlement is where the pool finally dies. Unconditional and
    // ahead of the draft guard: a playtest season's hands need clearing too, and
    // `completeMission` (client-side) can't do it — the leaves are `.write: false`.
    await db.ref(secret(seasonId, `missions/${event.params.missionId}`)).remove();

    // The room's per-slot telemetry dies with it too. tickSlotStatuses only ever
    // prunes a LIVE room's samples, so a settled table's last 14 days would
    // otherwise sit in `roomTelemetry/` forever. The peek only reads live worlds.
    await db.ref(`roomTelemetry/${seasonId}/missions/${event.params.missionId}`).remove();

    // Never write real player history from a draft season being playtested.
    if (await isDraftSeason(seasonId, db)) return;

    const participantIds = Object.keys(mission.participants ?? {});
    if (participantIds.length === 0) return;

    const playersSnap = await db.ref(sp(seasonId, 'players')).get();
    const players = playersSnap.val() as Record<string, PlayerRecord> | null;

    // Batch-read firstEvent for all participants to avoid overwriting an earlier claim.
    const firstEventSnaps = await Promise.all(
      participantIds.map(uid => db.ref(`profiles/players/${uid}/firstEvent`).get()),
    );
    const firstEventMap = new Map(
      participantIds.map((uid, i) => [uid, firstEventSnaps[i].val() as string | null]),
    );

    const profileUpdates: Record<string, unknown> = {};

    for (const [playerId, participant] of Object.entries(mission.participants ?? {})) {
      const player = players?.[playerId];
      if (!player) continue;

      const base = `profiles/players/${playerId}`;

      // Identity — kept current on every mission completion.
      profileUpdates[`${base}/id`]            = playerId;
      profileUpdates[`${base}/displayName`]   = player.displayName;
      profileUpdates[`${base}/discordHandle`] = player.discordHandle ?? null;
      profileUpdates[`${base}/avatarHash`]    = player.avatarHash    ?? null;
      profileUpdates[`${base}/joinedAt`]      = player.joinedAt      ?? null;

      if (!firstEventMap.get(playerId)) {
        profileUpdates[`${base}/firstEvent`] = seasonId;
      }

      if (mission.type === 'casino') {
        // Casino season records gold + handsPlayed (this season's "missions
        // completed"). A folded seat never reaches here (removed at fold), so
        // every archived casino participant played. See profile-site-handoff.
        profileUpdates[`${base}/events/${seasonId}/gold`]        = player.gold ?? 0;
        profileUpdates[`${base}/events/${seasonId}/handsPlayed`] = ServerValue.increment(1);
      } else {
        // XP — snapshot of the player's current total (already includes this mission's reward).
        profileUpdates[`${base}/events/${seasonId}/xp`] = player.xp ?? 0;
        // Missions — separate counter from tiles.
        profileUpdates[`${base}/events/${seasonId}/missions`] = ServerValue.increment(1);
      }

      // Games — collect from this participant's slots, same encoding as onTileComplete.
      for (const slot of normalizeArray(participant.slots)) {
        if (slot.game?.trim()) {
          profileUpdates[`${base}/events/${seasonId}/games/${gameKey(slot.game)}`] = true;
        }
      }

      if (player.discordHandle) {
        profileUpdates[`profiles/handleIndex/${handleKey(player.discordHandle)}`] = playerId;
      }

      // Auto profile warning for repeated status-report Problems on this mission.
      const incidents = mission.statusIncidents?.[playerId] ?? 0;
      if (incidents >= STATUS_INCIDENT_WARN_THRESHOLD) {
        const wKey = db.ref(sp(seasonId, `players/${playerId}/warnings`)).push().key!;
        profileUpdates[sp(seasonId, `players/${playerId}/warnings/${wKey}`)] = {
          timestamp: Date.now(),
          message: `${gmMissionLabel(mission)}: ${incidents} status incidents.`,
          auto: true,
        };
      }
    }

    if (Object.keys(profileUpdates).length > 0) {
      await db.ref().update(profileUpdates);
    }
  },
);

// ── Scheduled tick: auto-deploy cohorts when decay meets fill count ───────────

export const tickGuildmasterMissions = onSchedule('every 15 minutes', async () => {
  const db  = getDatabase();
  const now = Date.now();

  // Scheduled functions have no season param, so fan out over every live
  // season plus drafts (so alphas can playtest mission deploy).
  const seasons = await tickableSeasons(db, true);

  for (const { seasonId } of seasons) {
    // Every pass below acts on FORMING tables only (gmShouldDeploy refuses any
    // other state), so fetch just those — `.indexOn: ["state"]` in the rules.
    const snap = await db.ref(sp(seasonId, 'missions')).orderByChild('state').equalTo('forming').get();
    if (!snap.exists()) continue;
    const missions = snap.val() as Record<string, GMMission>;

    // Casino pass: auto-stand-down any seated player whose startBy deadline has expired.
    // This runs before the deploy pass so freed seats are visible to shouldDeploy.
    const standDownUpdates: Record<string, unknown> = {};
    for (const [id, m] of Object.entries(missions)) {
      if (m.type !== 'casino' || m.state !== 'forming') continue;
      let anyRemoved = false;
      for (const [uid, p] of Object.entries(m.participants ?? {})) {
        if (p.startBy && now > p.startBy && !p.played) {
          standDownUpdates[sp(seasonId, `missions/${id}/participants/${uid}`)] = null;
          standDownUpdates[sp(seasonId, `players/${uid}/activeMissions/${id}`)] = null;
          delete m.participants[uid];
          anyRemoved = true;
        }
      }
      if (anyRemoved && Object.keys(m.participants ?? {}).length === 0) {
        standDownUpdates[sp(seasonId, `missions/${id}/firstJoinAt`)] = null;
        m.firstJoinAt = null;
      }
    }
    if (Object.keys(standDownUpdates).length > 0) {
      await db.ref().update(standDownUpdates);
    }

    // Hold 'Em pass: deal the shared community once a table is full (against its
    // decayed max) with every seat hole-locked, in case decay — not a hole-lock —
    // was what closed the gap. maybeDrawCommunity re-reads and is idempotent.
    for (const [id, m] of Object.entries(missions)) {
      if (m.type === 'casino' && m.casinoGame === 'holdem' && m.state === 'forming' && !m.community) {
        await maybeDrawCommunity(db, seasonId, id, now);
      }
    }

    // Deploy pass: check all mission types — the finale included, with no arm of
    // its own. Its deadline closes the seat cap (gmCurrentMaxSlots), which makes
    // the table read as full, and gmShouldDeploy then deploys it once every seat
    // has locked in. So the finale deploys when its last player finishes, NOT when
    // its clock runs out, and a straggler holds it open until the host acts.
    //
    // Order still matters: the startBy sweep above has already run and written, so
    // the roster this closes on is the SWEPT one. A player who enlisted and never
    // pulled the arm is gone inside the hour (D2 keeps that clock running for the
    // finale), which is why the only seats that can hold a closed finale open are
    // players who actually spun.
    for (const [id, m] of Object.entries(missions)) {
      if (gmShouldDeploy(m, now)) {
        await deployMission(seasonId, id, m, now);
      }
    }
  }
});

// ── Scheduled: weekly gold floor top-up ──────────────────────────────────────
//
// Any player below CASINO_GOLD_FLOOR is set UP TO it (never additive, so the
// economy doesn't inflate) — a safety net so a busted player can keep playing.
// Runs on LIVE seasons only (active/closing), never drafts.
//
// The top-up is the ONLY place gold enters the economy from outside a table, so
// each grant is written to the casino audit log — without it the audit can't
// see gold being pumped in via the perpetual-floor free roll.
//
// Cron: Saturdays 06:00 America/Chicago. `timeZone` is required — without it
// onSchedule anchors to UTC.
export const weeklyGoldTopUp = onSchedule(
  { schedule: '0 6 * * 6', timeZone: 'America/Chicago' },
  async () => {
    const db  = getDatabase();
    const now = Date.now();

    // Live seasons only — a draft season's economy is throwaway.
    const seasons = await tickableSeasons(db, false);

    for (const { seasonId, shell } of seasons) {
      if (shell !== 'casino') continue; // the floor is a casino-season mechanic
      const playersSnap = await db.ref(sp(seasonId, 'players')).get();
      if (!playersSnap.exists()) continue;
      const players = playersSnap.val() as Record<string, { displayName?: string; gold?: number }>;

      // The top-up helps players who are falling behind — not ones doing so well
      // they hold a seat at a live table (pooled claims let a player be on several
      // in-progress tables at once). Anyone seated at an in-progress table this
      // week is skipped, whether their claim there is still held or already freed.
      const missionsSnap = await db.ref(sp(seasonId, 'missions')).get();
      const onLiveTable = new Set<string>();
      if (missionsSnap.exists()) {
        for (const m of Object.values(missionsSnap.val() as Record<string, GMMission>)) {
          // ⚠️ THE FINALE DOES NOT COUNT. This exclusion reads a live seat as
          // evidence the player is doing well enough not to need the floor — which
          // is sound for a table they paid an ante to sit at and spent a claim on.
          // The finale is free, costs no claim, and every player is invited, so a
          // seat there is evidence of nothing. It also runs to the end of the
          // season, so counting it would strike the floor from everyone who
          // entered, permanently — and hit hardest exactly the busted players the
          // finale exists to welcome back.
          if (m.type === 'casino' && m.state === 'inprogress' && !isFinale(m)) {
            for (const uid of Object.keys(m.participants ?? {})) onLiveTable.add(uid);
          }
        }
      }

      const updates: Record<string, unknown> = {};
      for (const [uid, p] of Object.entries(players)) {
        if (onLiveTable.has(uid)) continue; // seated at a live table — not falling behind
        const gold = p.gold ?? 0;
        if (gold >= CASINO_GOLD_FLOOR) continue;
        const granted = CASINO_GOLD_FLOOR - gold;
        updates[sp(seasonId, `players/${uid}/gold`)] = CASINO_GOLD_FLOOR;
        // Audit entry — the only visibility the admin has into outside gold inflow.
        const logRef = db.ref(sp(seasonId, 'goldTopUpLog')).push();
        updates[sp(seasonId, `goldTopUpLog/${logRef.key}`)] = {
          ts: now, uid, playerName: p.displayName ?? uid,
          granted, resultingBalance: CASINO_GOLD_FLOOR,
        };
      }
      if (Object.keys(updates).length > 0) {
        await db.ref().update(updates);
      }
    }
  },
);

function extractApSlotName(name: string): string {
  const m = name.match(/\(([^)]+)\)$/);
  return m ? m[1].trim() : name;
}

// A slot name ending in `{NUMBER}` is a collision guard the player wrote so the room
// would still generate: AP expands the token to nothing for the first such slot and
// to a digit for each one after it. Resolve it to the name the room really has, but
// ONLY when exactly one candidate matches — 2+ are genuinely ambiguous and are left
// for the admin to map by hand. Mirrors resolveNumberedSlotName in
// src/lib/archipelagoApi.ts.
function resolveNumberedSlotName(name: string, apNames: Iterable<string>): string | null {
  if (!/\{NUMBER\}$/i.test(name)) return null;
  const base = name.replace(/\{NUMBER\}$/i, '');
  if (!base) return null;
  const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d*$`);
  const matches = Array.from(new Set(apNames)).filter(n => re.test(n));
  return matches.length === 1 ? matches[0] : null;
}

// ── Scheduled tick: auto-sync slot statuses from Cheesetracker ───────────────

export const tickSlotStatuses = onSchedule('every 15 minutes', async () => {
  const db = getDatabase();

  type CheeseGame = {
    name: string; tracker_status: string; checks_done: number; checks_total: number;
    last_activity?: string | null; last_checked?: string | null;
  };

  async function getCheeseGames(cheeseId: string): Promise<CheeseGame[] | null> {
    const res = await fetch(`https://cheesetrackers.theincrediblewheelofchee.se/api/tracker/${cheeseId}`);
    if (!res.ok) return null;
    const data = await res.json() as { games?: CheeseGame[] };
    return data.games ?? null;
  }

  const parseTs = (v?: string | null): number | null => {
    if (!v) return null;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  };

  // In-Progress is gated on `last_activity` (the STRONG server-verified play signal),
  // NOT checks_done: `collect` mechanics can inflate a check count without the player
  // ever launching the game, so checks alone don't prove they've played. `last_checked`
  // is only a weak manual self-report and doesn't qualify a slot as In-Progress.
  // Done/Goaled/100% still take priority (terminal). Mirrors deriveSlotStatus in
  // src/lib/archipelagoApi.ts.
  function deriveStatus(g: CheeseGame): SlotStatus | null {
    const isGoal = g.tracker_status === 'goal_completed';
    const is100  = g.checks_total > 0 && g.checks_done === g.checks_total;
    if (isGoal && is100)             return 'Done';
    if (isGoal)                      return 'Goaled';
    if (is100)                       return '100%';
    if (parseTs(g.last_activity) != null) return 'In-Progress';
    return null;
  }

  // name → { lastChecked, lastActivity } (ms epoch or null), for stamping every slot.
  function buildTimeMap(games: CheeseGame[]): Map<string, { lastChecked: number | null; lastActivity: number | null }> {
    return new Map(games.map(g => [
      extractApSlotName(g.name),
      { lastChecked: parseTs(g.last_checked), lastActivity: parseTs(g.last_activity) },
    ]));
  }

  // Should this room still be polled? `Done` is the ONLY final status: a `100%`
  // slot has every check but has not finished its goal yet (the normal pre-goal
  // state), and a `Goaled` slot still becomes `Done` when its post-goal release
  // lands. Treating either as finished froze a room the moment its last
  // In-Progress slot ticked over — until then the stale slot was only ever
  // updated as a passenger on some other slot's sync.
  function hasActiveSlots(slots: Array<{ status?: SlotStatus }>): boolean {
    return slots.some(s => s.status !== 'Done');
  }

  const updates: Record<string, unknown> = {};

  // One clock for the whole run, so every sample written by this tick shares a key.
  const runNow = Date.now();

  // ── Room-pace sampling ──────────────────────────────────────────────────────
  // The Cheese payload we already hold answers a question the per-slot checks
  // cannot: is the ROOM going to finish? Sum it and keep a small time series, so
  // the status report can judge pace over a fixed window no matter when the host
  // last ran a report. Mirrors ROOM_SAMPLE_* in src/lib/statusReport.ts, which is
  // the only reader — a change to the spacing or retention must be made in both.
  const ROOM_SAMPLE_MIN_HOURS       = 6;
  const ROOM_SAMPLE_RETENTION_HOURS = 336;  // 14d — must exceed the report's window

  function sampleRoomProgress(
    basePath: string,
    existing: Record<string, { done?: number; total?: number }> | undefined,
    games: CheeseGame[],
  ): void {
    // Raw counts, never a percentage: `checks_total` moves as slots connect and
    // as cards are voided, and only the raw pair can tell those apart later.
    let done = 0, total = 0;
    for (const g of games) { done += g.checks_done || 0; total += g.checks_total || 0; }
    if (total <= 0) return;   // nothing tracked yet — a sample here says nothing

    const stamps = Object.keys(existing ?? {}).map(Number).filter(n => Number.isFinite(n));
    const newest = stamps.length ? Math.max(...stamps) : null;
    if (newest != null && runNow - newest < ROOM_SAMPLE_MIN_HOURS * 3_600_000) return;

    updates[`${basePath}/${runNow}`] = { done, total };
    const cutoff = runNow - ROOM_SAMPLE_RETENTION_HOURS * 3_600_000;
    for (const ts of stamps) if (ts < cutoff) updates[`${basePath}/${ts}`] = null;
  }

  // ── Per-slot sampling ───────────────────────────────────────────────────────
  // The same payload, kept per slot for the admin Report tab's room peek. This
  // does NOT live under `seasons/` on purpose: `subscribeToGame` streams that
  // whole node to every player, and per-slot history is ~7x the room totals to
  // serve one admin page, read one world at a time. It lives in the top-level
  // `roomTelemetry/` tree instead, fetched on demand.
  //
  // Keys are the TRACKER's slot names (`extractApSlotName`), which is what a
  // resolved `{NUMBER}` name equals — an unresolved one matches nothing and
  // correctly shows no history rather than someone else's.
  //
  // ⚠️ READ ONLY THIS ROOM, AND ONLY BY KEY QUERY. This used to `.get()` the whole
  // `roomTelemetry/{seasonId}` tree once per run to learn the timestamp keys —
  // every sample of every room, 96 times a day, and finished rooms were never
  // pruned (only a live room reaches this function), so it grew with every table
  // settled. At 1.33 MB a tick it was the single largest download in the project.
  // Now a run reads one sample per live room (`limitToLast(1)`, for spacing) and,
  // only when it actually writes, the expired samples it is about to delete.
  // Sample keys are 13-digit ms stamps — too big for RTDB's 32-bit integer key
  // ordering, so they sort as strings, which at equal length is numeric order.
  // Finished rooms are cleared by onMissionComplete / onTileComplete.
  async function sampleSlotProgress(basePath: string, games: CheeseGame[]): Promise<void> {
    const slots: Record<string, { d: number; t: number }> = {};
    for (const g of games) {
      const t = g.checks_total || 0;
      if (t <= 0) continue;   // not connected yet — no row beats a row of zeroes
      slots[apSlotKey(extractApSlotName(g.name))] = { d: g.checks_done || 0, t };
    }
    if (Object.keys(slots).length === 0) return;

    const ref = db.ref(basePath);
    const latest: number[] = [];
    (await ref.orderByKey().limitToLast(1).get()).forEach(c => { latest.push(Number(c.key)); });
    const newest = latest.find(n => Number.isFinite(n)) ?? null;
    if (newest != null && runNow - newest < ROOM_SAMPLE_MIN_HOURS * 3_600_000) return;

    updates[`${basePath}/${runNow}`] = slots;
    // Strictly older than the cutoff, as before: endAt is inclusive, hence the -1.
    const cutoff = runNow - ROOM_SAMPLE_RETENTION_HOURS * 3_600_000;
    (await ref.orderByKey().endAt(String(cutoff - 1)).get()).forEach(c => {
      if (c.key) updates[`${basePath}/${c.key}`] = null;
    });
  }

  // Stamp a slot's activity timestamps into `updates`, but only the fields that
  // actually changed — avoids rewriting unchanged leaves every 15-minute tick.
  function stampSlotTimes(
    basePath: string,
    slot: { lastChecked?: number | null; lastActivity?: number | null },
    t: { lastChecked: number | null; lastActivity: number | null } | undefined,
  ): void {
    if (!t) return;
    if (t.lastChecked  !== (slot.lastChecked  ?? null)) updates[`${basePath}/lastChecked`]  = t.lastChecked;
    if (t.lastActivity !== (slot.lastActivity ?? null)) updates[`${basePath}/lastActivity`] = t.lastActivity;
  }

  // The names to sync a slot list against: a `{NUMBER}` name resolves to the one the
  // room actually generated (and is adopted permanently, so the token stops needing
  // resolution); everything else, including an ambiguous token, stays as written.
  function resolveSlotNames(
    slots: Array<{ name: string }>,
    apNames: string[],
    basePath: (i: number) => string,
  ): string[] {
    return slots.map((s, i) => {
      const real = resolveNumberedSlotName(s.name, apNames);
      if (real) updates[`${basePath(i)}/name`] = real;
      return real ?? s.name;
    });
  }

  type RawAdv = { busy?: boolean; busyTile?: string | null };

  // Fan out over live + draft seasons (scheduled functions have no season param).
  const seasons = await tickableSeasons(db, true);
  for (const { seasonId } of seasons) {
    const playersSnap = await db.ref(sp(seasonId, 'players')).get();
    const rawPlayers = (playersSnap.exists() ? playersSnap.val() : {}) as Record<string, { adventurers?: Record<string, RawAdv>; activeMissions?: Record<string, true>; restricted?: boolean }>;
    // A RESTRICTED player is exempt from BOTH early-release blocks below: their
    // adventurer / mission claim is held until the world itself resolves (the tile
    // or mission completing frees it), rather than the moment their own slots go
    // terminal. Inlined here the same way `deriveStatus` is — the client mirror is
    // `releasesClaimsEarly` in src/lib/gameLogic.ts.
    const releasesEarly = (pid: string) => rawPlayers[pid]?.restricted !== true;

    // ── Tiles ──────────────────────────────────────────────────────────────
    const tilesSnap = await db.ref(sp(seasonId, 'tiles')).get();
    if (tilesSnap.exists()) {
      const tiles = tilesSnap.val() as Record<string, Tile>;
      for (const [coord, tile] of Object.entries(tiles)) {
        if (tile.state !== 'inprogress') continue;
        const advs         = Object.values(tile.adventurers ?? {});
        const isBifurcated = tile.traits?.['bifurcated'] !== undefined;

        for (const roomNum of [1, 2] as const) {
          if (roomNum === 2 && !isBifurcated) continue;
          const cheeseId = roomNum === 1 ? tile.cheese : tile.cheese2;
          if (!cheeseId) continue;
          const roomAdvs    = isBifurcated ? advs.filter(a => (a.room ?? 1) === roomNum) : advs;
          const allPubSlots = tile.publicSlots ?? [];
          const roomPubSlots = isBifurcated
            ? allPubSlots.filter(s => !s.room || s.room === roomNum)
            : allPubSlots;
          const roomSlots = [...roomAdvs.flatMap(a => a.slots ?? []), ...roomPubSlots];
          if (!hasActiveSlots(roomSlots)) continue;
          const games = await getCheeseGames(cheeseId);
          if (!games) continue;
          const progKey = roomNum === 1 ? 'roomProgress' : 'roomProgress2';
          sampleRoomProgress(sp(seasonId, `tiles/${coord}/${progKey}`), tile[progKey], games);
          await sampleSlotProgress(`roomTelemetry/${seasonId}/tiles/${coord}/${roomNum}`, games);
          const apNames = games.map(g => extractApSlotName(g.name));
          const statusMap = new Map(games.flatMap(g => {
            const s = deriveStatus(g);
            return s ? [[extractApSlotName(g.name), s] as [string, SlotStatus]] : [];
          }));
          const timeMap = buildTimeMap(games);
          for (const adv of roomAdvs) {
            const slots = adv.slots ?? [];
            const advBase = (i: number) => sp(seasonId, `tiles/${coord}/adventurers/${adv.advId}/slots/${i}`);
            const names = resolveSlotNames(slots, apNames, advBase);
            for (let i = 0; i < slots.length; i++) {
              const newStatus = statusMap.get(names[i]);
              if (newStatus && slots[i].status !== newStatus) {
                updates[`${advBase(i)}/status`] = newStatus;
              }
              stampSlotTimes(advBase(i), slots[i], timeMap.get(names[i]));
            }
            if (
              slots.length > 0 &&
              slots.every((s, i) => {
                const resolved = statusMap.get(names[i]) ?? s.status;
                return resolved === 'Done' || resolved === '100%' || resolved === 'Goaled';
              }) &&
              rawPlayers[adv.owner]?.adventurers?.[adv.advId]?.busyTile === coord &&
              releasesEarly(adv.owner)
            ) {
              updates[sp(seasonId, `players/${adv.owner}/adventurers/${adv.advId}/busy`)]     = false;
              updates[sp(seasonId, `players/${adv.owner}/adventurers/${adv.advId}/busyTile`)] = null;
            }
          }
          for (let i = 0; i < allPubSlots.length; i++) {
            const ps = allPubSlots[i];
            if (isBifurcated && ps.room && ps.room !== roomNum) continue;
            const psBase = sp(seasonId, `tiles/${coord}/publicSlots/${i}`);
            const psName = resolveSlotNames([ps], apNames, () => psBase)[0];
            const newStatus = statusMap.get(psName);
            if (newStatus && ps.status !== newStatus) {
              updates[`${psBase}/status`] = newStatus;
            }
            stampSlotTimes(psBase, ps, timeMap.get(psName));
          }
        }
      }
    }

    // ── Missions ─────────────────────────────────────────────────────────────
    // Only live rooms are synced, so fetch only those (`.indexOn: ["state"]`).
    const missionsSnap = await db.ref(sp(seasonId, 'missions')).orderByChild('state').equalTo('inprogress').get();
    if (missionsSnap.exists()) {
      const missions = missionsSnap.val() as Record<string, GMMission>;
      for (const [missionId, mission] of Object.entries(missions)) {
        if (mission.state !== 'inprogress' || !mission.cheese) continue;
        const allSlots = Object.values(mission.participants ?? {}).flatMap(p => p.slots ?? []);
        if (!hasActiveSlots(allSlots)) continue;
        const games = await getCheeseGames(mission.cheese);
        if (!games) continue;
        sampleRoomProgress(sp(seasonId, `missions/${missionId}/roomProgress`), mission.roomProgress, games);
        await sampleSlotProgress(`roomTelemetry/${seasonId}/missions/${missionId}`, games);
        const apNames = games.map(g => extractApSlotName(g.name));
        const statusMap = new Map(games.flatMap(g => {
          const s = deriveStatus(g);
          return s ? [[extractApSlotName(g.name), s] as [string, SlotStatus]] : [];
        }));
        const timeMap = buildTimeMap(games);
        for (const [pid, p] of Object.entries(mission.participants ?? {})) {
          const slots = p.slots ?? [];
          const slotBase = (i: number) => sp(seasonId, `missions/${missionId}/participants/${pid}/slots/${i}`);
          const names = resolveSlotNames(slots, apNames, slotBase);
          for (let i = 0; i < slots.length; i++) {
            const newStatus = statusMap.get(names[i]);
            if (newStatus && slots[i].status !== newStatus) {
              updates[`${slotBase(i)}/status`] = newStatus;
            }
            stampSlotTimes(slotBase(i), slots[i], timeMap.get(names[i]));
          }
          // Pooled claims: once all a participant's slots are terminal and they
          // still hold this mission's claim, release it so the claim returns to
          // the pool — the mission analogue of the tile adventurer-free block
          // above. The participant record stays; only the claim is freed.
          if (
            slots.length > 0 &&
            slots.every((s, i) => {
              const resolved = statusMap.get(names[i]) ?? s.status;
              return resolved === 'Done' || resolved === '100%' || resolved === 'Goaled';
            }) &&
            rawPlayers[pid]?.activeMissions?.[missionId] &&
            releasesEarly(pid)
          ) {
            updates[sp(seasonId, `players/${pid}/activeMissions/${missionId}`)] = null;
          }
        }
      }
    }
  }

  if (Object.keys(updates).length > 0) {
    await db.ref().update(updates);
  }
});

// ── kmkClaimTrial ─────────────────────────────────────────────────────────────
// Atomically claims a KMK trial: Incomplete → Pending.
// Rejects disabled players, locked areas, one-per-area violations, and already-claimed tasks.
export const kmkClaimTrial = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { listId, areaId, taskId } =
    request.data as { listId?: string; areaId?: string; taskId?: string };
  if (!listId || !areaId || !taskId)
    throw new HttpsError('invalid-argument', 'Missing listId, areaId, or taskId.');

  const uid = request.auth.uid;
  const db  = getDatabase();

  // KMK is global, but disabled-status and displayName come from the player's
  // ACTIVE-season record.
  const { activeSeasonId } = await getConfig(db);
  const playerSnap = await db.ref(sp(activeSeasonId, `players/${uid}`)).get();
  if (!playerSnap.exists()) throw new HttpsError('not-found', 'Player not found.');
  const player = playerSnap.val() as { displayName: string; disabled?: boolean };
  if (player.disabled) throw new HttpsError('permission-denied', 'Account restricted.');

  // Load the whole area: check locked + one-per-area in one read.
  // Also serves as the pre-read fallback for the transaction's null-on-first-invocation probe.
  type RawTask = { trial: string; desc: string; order: number; status: string; playerId?: string | null; playerName?: string | null; claimedAt?: number | null };
  const areaSnap = await db.ref(`kmkEvents/${listId}/areas/${areaId}`).get();
  if (!areaSnap.exists()) throw new HttpsError('not-found', 'Area not found.');
  const area = areaSnap.val() as { locked: boolean; tasks?: Record<string, RawTask> };
  if (area.locked) throw new HttpsError('failed-precondition', 'Area is locked.');

  // One-per-area: player may not hold a Pending or Verifying trial in the same area.
  const tasks = area.tasks ?? {};
  const hasActive = Object.values(tasks).some(
    t => t.playerId === uid && (t.status === 'Pending' || t.status === 'Verifying'),
  );
  if (hasActive) throw new HttpsError('failed-precondition', 'You already have an active trial in this area.');

  const taskData = tasks[taskId];
  if (!taskData) throw new HttpsError('not-found', 'Trial not found.');

  // Transaction: claim only if still Incomplete (guards against simultaneous claims).
  let abortReason = 'Trial is no longer available.';

  const { committed } = await db.ref(`kmkEvents/${listId}/areas/${areaId}/tasks/${taskId}`)
    .transaction((current: RawTask | null) => {
      const task = current ?? taskData; // use pre-read on null probe; server retries if stale
      if (task.status !== 'Incomplete') { abortReason = 'Trial is no longer available.'; return undefined; }
      return { ...task, status: 'Pending', playerId: uid, playerName: player.displayName, claimedAt: Date.now() };
    });

  if (!committed) throw new HttpsError('failed-precondition', abortReason);
  return { success: true };
});

// ── fetchCheesetracker ────────────────────────────────────────────────────────
// Proxies the POST to cheesetrackers.theincrediblewheelofchee.se, which does
// not set CORS headers and therefore cannot be called directly from the browser.
export const fetchCheesetracker = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { trackerId } = request.data as { trackerId?: string };
  if (!trackerId) throw new HttpsError('invalid-argument', 'Missing trackerId.');

  const url = `https://archipelago.gg/tracker/${trackerId}`;
  const res = await fetch('https://cheesetrackers.theincrediblewheelofchee.se/api/tracker', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw new HttpsError('internal', `Cheesetracker API error: ${res.status}`);
  const data = await res.json() as { tracker_id: string };
  return { tracker_id: data.tracker_id };
});

// ── fetchCheeseDetails ────────────────────────────────────────────────────────
// Proxies the GET to cheesetrackers.theincrediblewheelofchee.se for full
// tracker data so slot statuses can be auto-updated from game completion.
export const fetchCheeseDetails = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Not signed in.');

  const { cheeseId } = request.data as { cheeseId?: string };
  if (!cheeseId) throw new HttpsError('invalid-argument', 'Missing cheeseId.');

  const res = await fetch(`https://cheesetrackers.theincrediblewheelofchee.se/api/tracker/${cheeseId}`);
  if (!res.ok) throw new HttpsError('internal', `Cheesetracker API error: ${res.status}`);
  const data = await res.json() as {
    games?: Array<{
      name: string; game: string; tracker_status: string;
      checks_done: number; checks_total: number;
      last_activity?: string | null; last_checked?: string | null;
    }>;
  };
  return {
    games: (data.games ?? []).map(g => ({
      name: g.name,
      game: g.game ?? '',
      tracker_status: g.tracker_status,
      checks_done: g.checks_done,
      checks_total: g.checks_total,
      // ISO timestamps (or null). last_activity: STRONG server activity; last_checked: WEAK self-report.
      last_activity: g.last_activity ?? null,
      last_checked: g.last_checked ?? null,
    })),
  };
});

// S2 challenge joins — see src/challengeJoin.ts (map plan 0.5.2).
export { joinChallenge, claimChallengeSlot } from "./challengeJoin";
