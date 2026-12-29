import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { ref, onValue, get } from 'firebase/database';
import { httpsCallable } from 'firebase/functions';
import { auth, db, functions } from '../firebase/config';
import { setCurrentSeason, sRef, ownHandPath, ownHolePath, ownBoardPath } from '../firebase/season';
import type { GMMission, GMParticipant, CasinoStats, CasinoDeckChoice, CasinoSeatPeek, PlayerFeats, AdvSlot } from '../types';
import type { DeckCard, CasinoGame, CardTypeKey } from '../lib/casinoData';
import {
  DECK_VARIANTS, DECK_VARIANT_ORDER, deckSizeFor, deckChoiceOf, isFinale, CASINO_GAMES, CARD_TYPES, seatSpend,
  FINALE_BOARD_CARDS, finaleRowIndices,
} from '../lib/casinoData';
import { holdemPool } from '../lib/casinoEngine';
import { type GambitCard, GAMBIT_DEFS_BY_ID } from '../lib/casinoGambits';
import { handStake, handStakeFromSlots, applyDeckBoost, repickPool } from '../lib/casinoSlots';
import { finaleBoardCost, finaleBoardRefusal } from '../lib/finaleStars';
import FinaleBoard from './FinaleBoard';
import {
  parseApYaml, checkWorldCount, checkProgressionBalancing, checkBlanketTargets,
  checkBannedGames,
  checkYamlLimits, summarizeLimitFindings, type PbFinding,
} from '../lib/apYaml';
import { getPlayerFeatIds, yamlLimitsForFeats } from '../lib/gameLogic';
import { uploadCasinoYaml, MAX_YAML_BYTES } from '../firebase/casinoYaml';
import { CASINO_START_STATS, DRAGOS_LIST_URL, nameColorValue } from '../lib/constants';
import { seatTally, estimatedSeatShare, finaleEntryClosed } from '../lib/missionLogic';
import { CardFace } from './CardFace';
import { GambitCardFace } from './GambitCardFace';
import { PotDisplay, Seat, ChallengePanel, PokerReadout, BlackjackGauge, ResultRow } from './TableComponents';
import { DeckPreview } from './DeckPreview';
import { YamlRulesLightbox } from './YamlRulesLightbox';

// ── Types ─────────────────────────────────────────────────────────────────────

// The game is NOT chosen here any more — each table is pinned to one game via
// `mission.casinoGame` (the multi-table model). What used to be the `choose`
// phase is now `ante`: read the table you sat at, then pay in.
type Phase =
  | 'loading'
  | 'error'
  | 'deckselect'
  | 'ante'
  | 'play'      // single sitting in progress: Five Card Draw · Seven Card Stud · Blackjack
  | 'holdwait'  // Hold 'Em sitting 1 done — waiting on the shared community reveal
  | 'holdplay'  // Hold 'Em sitting 2 — build the best five, or fold
  | 'folded'
  | 'gambit'
  | 'manifest'  // name the game you'll play for each committed card (Slot Fill)
  | 'locked'
  | 'deployed'
  // ── The Finale (casinoGame === 'finale') ──────────────────────────────────
  | 'armed'     // deck locked in, the arm is there to pull
  | 'spinning'  // reels settling one at a time, left to right (presentation only)
  | 'reroll'    // the one free reroll: up to three REELS (columns)
  | 'rowpick'   // take exactly one row, or fold
  | 'keep';     // drop any of that row's five, floor of one

// Phases owned by local interaction. The Firebase-derived effect must not yank
// the player out of one of these mid-hand. `holdwait` is deliberately NOT here:
// it exists precisely to be pushed forward by the server's community reveal.
//
// All four finale phases ARE local: the server deals the whole board up front, so
// the spin, the reroll choice, the row choice and the keep set are interaction on
// data that has already landed. A mission tick must not throw the player out of
// any of them.
const LOCAL_PHASES: Phase[] = [
  'deckselect', 'play', 'holdplay', 'folded', 'gambit', 'manifest',
  'spinning', 'reroll', 'rowpick', 'keep',
];

/**
 * Where a seat with a deck but no cards yet belongs.
 *
 * ⚠️ The finale ARMS; every other table ANTES. This is one function because it was
 * briefly two: the derive effect forked on the finale and `chooseDeck` hardcoded
 * `'ante'`, so picking a deck at the finale dropped the player on the ordinary
 * buy-in screen with a "Deal me in" button wired to `dealCasinoHand` — which
 * `mustCasinoSeat` refuses outright ("The finale is played at its own machine").
 * Whether it self-corrected was a race: the local setPhase only loses to the
 * mission subscription if that tick happens to land after it.
 */
function openingPhase(game: CasinoGame | null | undefined): Phase {
  return game === 'finale' ? 'armed' : 'ante';
}

/**
 * Where a step BACK from the manifest lands.
 *
 * ⚠️ The finale has NO gambit step — the host hand-picks the room's odds, so there
 * is nothing to draw and `dealGambitOffer` refuses the seat outright. Sending it
 * to `gambit` stranded the player on a screen whose only forward action errors,
 * and THAT screen's own "← Back to cards" then dropped them on `play`: the
 * ordinary commit screen, cards priced in card gold rather than stars, with a Fold
 * wired to `casinoFold` (which also refuses). Two dead ends in a row, reached by
 * pressing Back twice.
 *
 * The finale's flow is rowpick → keep → manifest, so back is the kept row.
 */
function backFromManifest(game: CasinoGame | null | undefined): Phase {
  return game === 'finale' ? 'keep' : 'gambit';
}

const GAME_BLURB: Record<CasinoGame, string> = {
  five_card_draw:
    'Five cards, one hand. Mark any you would rather not play — reroll them once for a ' +
    'fresh draw, or just leave them out. Commit the games you like (fewer than five is fine).',
  seven_card_stud:
    'Seven cards, dealt at once. Commit up to five — at least two go unplayed, and you may drop ' +
    'more than two if you only want the cards you like.',
  finale:
    'One last Archipelago, on a slot machine. Pull the arm for a 3×5 board, respin up to three ' +
    'reels once for free, then take a single row — and keep only the cards you are willing to ' +
    'play. Stars run INVERSE to how often the season picked a card, so the overlooked pay most.',
  holdem:
    'Two hole cards now. Once every seat is in, five shared cards are revealed — then pay the ' +
    'play-on to commit up to five of your seven (dropping as many as you like), or fold and ' +
    'walk away from your ante.',
  blackjack:
    'Push your luck. Draw from two cards up to six — every card is another game you commit to. ' +
    'You may discard at most one before you lock; at six cards you must discard exactly one.',
};

// Card-type visuals for the Slot-Fill badges: suit from CARD_TYPES, hue mirroring
// CardFace's TYPE_META.
const CARD_HUE: Record<CardTypeKey, number> = { wild: 75, broad: 200, platform: 295, franchise: 30, narrow: 150 };

interface ManifestVal { name: string; game: string }

// ── URL params ────────────────────────────────────────────────────────────────

function getParams() {
  const q = new URLSearchParams(window.location.search);
  return {
    missionId:    q.get('missionId') ?? '',
    missionLabel: q.get('mission')   ?? 'A Night at the Casino',
    // The table is a standalone Vite entry with no SeasonProvider, so the season
    // is passed in by the landing. Falls back to config/activeSeasonId; the
    // explicit param is what lets an alpha user open a table in a DRAFT season.
    seasonId:     q.get('seasonId')  ?? '',
  };
}

// ── Closing the table tab ─────────────────────────────────────────────────────

/**
 * Firefox only honours `window.close()` on a tab that a *script* opened
 * (`window.open`); the table is reached through a plain `target="_blank"` link,
 * so the close is silently ignored there and the button looks dead. Chrome is
 * lenient and closes it. Try the close anyway, then fall back to sending the tab
 * back to the main app so the player is never stranded on the table.
 */
function closeTable() {
  window.close();
  setTimeout(() => { if (!window.closed) window.location.href = '/'; }, 150);
}

// ── Clock ─────────────────────────────────────────────────────────────────────

// A seat's countdown is only shown inside its last 15 minutes. Both the seat
// status below and the tick-rate gate read this, so the window and the clock
// that renders it cannot drift apart.
const DEADLINE_WARN_MS = 900_000;

// Outside that window nothing on screen moves faster than the decay cap (hours),
// so a 1 Hz re-render of the whole table was pure waste — and not free: every
// re-render gives the compositor another chance to re-blend the cards' noise
// overlay, which is what was warming players' machines. Tick fast only in the
// window, entering it one slow tick early so the countdown appears at a clean
// 15:00 rather than however far into the window the slow tick happened to land.
const TICK_FAST_MS = 1_000;
const TICK_SLOW_MS = 30_000;

// ── Seat status helper ────────────────────────────────────────────────────────

// `seatOpen` is false for a seat decay has closed — an unfillable slot, which is
// not the same as an open one nobody has taken yet.
function seatStatus(p: GMParticipant | null | undefined, isMe: boolean, now: number, seatOpen = true) {
  if (!p) return seatOpen ? ('empty' as const) : ('closed' as const);
  if (p.played) return 'locked' as const;
  if (isMe) return 'playing' as const;
  if (p.holeLocked) return 'playing' as const;   // Hold 'Em: in, waiting on the reveal
  if (p.startBy && now > p.startBy - DEADLINE_WARN_MS) return 'deadline' as const; // warn in last 15 min
  return 'waiting' as const;
}

function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(ss)}`;
}

// Which gambit each seat played, read back off the PUBLIC audit log. The seat
// record doesn't keep it, but casinoLog does — so the reveal can name it.
function gambitsBySeat(m: GMMission | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of Object.values(m?.casinoLog ?? {})) {
    if (e.event === 'gambit' && e.gambitDefId) out[e.uid] = e.gambitDefId;
  }
  return out;
}

// ── Main component ────────────────────────────────────────────────────────────

export function CasinoTable() {
  const params = useMemo(() => getParams(), []);
  const { missionId, missionLabel } = params;

  const [uid, setUid]             = useState<string | null>(null);
  const [mission, setMission]     = useState<GMMission | null>(null);
  const [seasonReady, setSeasonReady] = useState(false);
  const [resolvedSeasonId, setResolvedSeasonId] = useState('');
  const [shell, setShell]         = useState<'map' | 'casino'>('casino');
  // Read from seasonSecrets/, never from the mission — see the subscription below.
  const [secretHand, setSecretHand]   = useState<DeckCard[] | null>(null);
  const [secretHole, setSecretHole]   = useState<DeckCard[] | null>(null);
  const [secretBoard, setSecretBoard] = useState<DeckCard[] | null>(null);
  // Which row the finale seat took. Local until lock-in writes it (WS-E).
  const [finaleRow, setFinaleRow]     = useState<1 | 2 | 3 | null>(null);
  // Live name-color per seated player (subscribed by uid), so a mid-mission change
  // is reflected on the table just like on the landing.
  const [nameColors, setNameColors]   = useState<Record<string, string | null>>({});
  const [phase, setPhase]         = useState<Phase>('loading');
  const [hand, setHand]           = useState<DeckCard[]>([]);
  // Two DIFFERENT selection models, one per game family:
  //  · `reject` — Five Card Draw only: cards to REROLL (they are replaced, not dropped).
  //  · `keep`   — the subsetSelect games: the cards to COMMIT, capped at pickMax.
  const [reject, setReject]       = useState<Set<number>>(new Set());
  const [keep, setKeep]           = useState<Set<number>>(new Set());
  const [rerolled, setRerolled]   = useState(false);
  const [stood, setStood]         = useState(false);
  const [spent, setSpent]         = useState(0);
  const [gOffer, setGOffer]       = useState<GambitCard[]>([]);
  const [gPick, setGPick]         = useState<string | null>(null);
  // Slot Fill (Manifest): the game (+ optional slot name) named for each committed
  // card, keyed by card uid; plus the attached YAML text and its parse warnings.
  const [manifest, setManifest]   = useState<Record<number, ManifestVal>>({});
  const [yamlText, setYamlText]   = useState<string | null>(null);
  const [yamlInfo, setYamlInfo]   = useState<{ name: string; docs: number; filled: number } | null>(null);
  const [yamlWarn, setYamlWarn]   = useState<string[]>([]);
  const [pbFindings, setPbFindings] = useState<PbFinding[]>([]);
  const [feats, setFeats] = useState<PlayerFeats | null>(null);
  // Manifest drag-reorder: the row being dragged, and the row it would land on.
  const [dragRow, setDragRow]     = useState<number | null>(null);
  const [dropRow, setDropRow]     = useState<number | null>(null);
  // A config file being dragged over the attach box (depth counts nested enter/leave).
  const [yamlDragOver, setYamlDragOver] = useState(false);
  const yamlDragDepth = useRef(0);
  // True while re-editing an already-locked config (forming self-tweak, or after a
  // host denial): reuses the Manifest phase, but Submit resubmits instead of locking.
  const [resubmitting, setResubmitting] = useState(false);
  // Hold 'Em only: true while deliberately back on the reveal to choose a different
  // five after playing on. `playedOn` is already true server-side by then, so this
  // is what keeps the derive effect from pushing the seat straight back forward.
  const [rePicking, setRePicking]       = useState(false);
  const [flash, setFlash]         = useState('');
  const [busy, setBusy]           = useState(false);
  const [now, setNow]             = useState(() => Date.now());
  const [potBump, setPotBump]     = useState(false);
  const [preferredDeck, setPreferredDeck] = useState<CasinoDeckChoice>('purist');
  const [previewDeck, setPreviewDeck]     = useState<CasinoDeckChoice | null>(null);
  const [showYamlRules, setShowYamlRules] = useState(false);

  const prevPot = useRef<number | null>(null);
  const yamlInputRef = useRef<HTMLInputElement>(null);

  // Tick for countdown timers. Two-speed: see TICK_FAST_MS. The deadline set is
  // reduced to a string first so an unrelated mission update (a pot cut, another
  // seat locking in) doesn't restart the clock.
  const deadlineKey = Object.values(mission?.participants ?? {})
    .map(p => p.startBy ?? 0)
    .sort((a, b) => a - b)
    .join(',');
  const deadlines = useMemo(
    () => deadlineKey.split(',').map(Number).filter(t => t > 0),
    [deadlineKey],
  );

  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      // One slow tick of lead-in, so we are already at 1 Hz when the window opens.
      const fast = deadlines.some(
        d => t >= d - DEADLINE_WARN_MS - TICK_SLOW_MS && t <= d,
      );
      timer = window.setTimeout(tick, fast ? TICK_FAST_MS : TICK_SLOW_MS);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [deadlines]);

  // Auth subscription
  useEffect(() => {
    if (!auth) return;
    return onAuthStateChanged(auth, user => {
      setUid(user?.uid ?? null);
      if (!user) setPhase('error');
    });
  }, []);

  // Resolve which season this table belongs to, and publish it to the path
  // helpers. Everything below waits on this — sRef() throws until it has run.
  // The shell comes with it: a casino season's XP is inert (gambit XP is paid
  // out as gold instead), so the challenge panel must not advertise XP there.
  useEffect(() => {
    if (!db) return;
    let cancelled = false;
    (async () => {
      let sid = params.seasonId;
      if (!sid) {
        const snap = await get(ref(db, 'config/activeSeasonId'));
        sid = (snap.val() as string | null) ?? '';
      }
      if (cancelled) return;
      if (!sid) { setPhase('error'); return; }

      // Drafts are readable only by admin/alpha — exactly who can open a draft
      // table — so a failed read here just means "not a draft"; default to casino.
      const listed = await get(ref(db, `config/seasonList/${sid}/shell`));
      let sh = listed.val() as 'map' | 'casino' | null;
      if (!sh) {
        const draft = await get(ref(db, `config/draftSeasons/${sid}/shell`)).catch(() => null);
        sh = (draft?.val() as 'map' | 'casino' | null) ?? 'casino';
      }
      if (cancelled) return;

      setShell(sh);
      setCurrentSeason(sid);
      setResolvedSeasonId(sid);
      setSeasonReady(true);
    })();
    return () => { cancelled = true; };
  }, [params.seasonId]);

  // Mission subscription
  useEffect(() => {
    if (!db || !missionId || !seasonReady) return;
    return onValue(sRef(db, `missions/${missionId}`), snap => {
      const m = snap.exists() ? (snap.val() as GMMission) : null;
      setMission(m);
      if (!m) { setPhase('error'); return; }

      // Detect pot bump for animation
      const pot = m.pot ?? 0;
      if (prevPot.current !== null && pot > prevPot.current) {
        setPotBump(true);
        setTimeout(() => setPotBump(false), 520);
      }
      prevPot.current = pot;
    });
  }, [missionId, seasonReady]);

  // The player's OWN hand — the one secret a client may read.
  //
  // It lives in seasonSecrets/, NOT on the mission, because RTDB read rules
  // cascade downward: the season tree is world-readable, so anything stored
  // inside it is public. Keeping the hand (and the draw deck) on the mission is
  // exactly what leaked them to every visitor under the old `game/` tree.
  // See docs/season-architecture-plan.md.
  useEffect(() => {
    if (!db || !uid || !missionId || !seasonReady) return;
    return onValue(ref(db, ownHandPath(missionId, uid)), snap => {
      setSecretHand(snap.exists() ? (snap.val() as DeckCard[]) : null);
    });
  }, [uid, missionId, seasonReady]);

  // Hold 'Em only: the seat's hole cards, kept past play-on so a forming resubmit
  // can rebuild the pool (hole + public community) to re-select from.
  useEffect(() => {
    if (!db || !uid || !missionId || !seasonReady) return;
    return onValue(ref(db, ownHolePath(missionId, uid)), snap => {
      setSecretHole(snap.exists() ? (snap.val() as DeckCard[]) : null);
    });
  }, [uid, missionId, seasonReady]);

  // The Finale only: this seat's 3×5 board, row-major. A secret for the same
  // reason as `hand` — the season tree is world-readable, and a board on the
  // mission would show every player everyone else's spin.
  useEffect(() => {
    if (!db || !uid || !missionId || !seasonReady) return;
    return onValue(ref(db, ownBoardPath(missionId, uid)), snap => {
      setSecretBoard(snap.exists() ? (snap.val() as DeckCard[]) : null);
    });
  }, [uid, missionId, seasonReady]);

  // Live name-color for each seated player (narrow per-uid subs, so a gold/pot tick
  // doesn't re-fire them). Re-subscribes when the set of seated players changes.
  const seatUidsKey = useMemo(
    () => Object.keys(mission?.participants ?? {}).sort().join(','),
    [mission?.participants],
  );
  useEffect(() => {
    if (!db || !seasonReady) return;
    const database = db;
    const uids = seatUidsKey ? seatUidsKey.split(',') : [];
    const unsubs = uids.map(pid =>
      onValue(sRef(database, `players/${pid}/nameColor`), snap => {
        setNameColors(m => ({ ...m, [pid]: (snap.val() as string | null) ?? null }));
      }),
    );
    return () => unsubs.forEach(u => u());
  }, [seatUidsKey, seasonReady]);

  // Player's remembered deck preference — seeds the picker's default highlight.
  useEffect(() => {
    if (!db || !uid || !seasonReady) return;
    return onValue(sRef(db, `players/${uid}/preferredDeckChoice`), snap => {
      setPreferredDeck((snap.val() as CasinoDeckChoice | null) ?? 'purist');
    });
  }, [uid, seasonReady]);

  // Player's feats — three of them raise this player's YAML settings caps, so the
  // rules lightbox and the attach-time screening below both need them. A casino
  // season has no feats and this simply stays null (base caps), but a casino table
  // can also run inside a MAP season, where a Picky player's six exclusions are
  // legitimate — screening them against the base 2 would cry wolf every time.
  useEffect(() => {
    if (!db || !uid || !seasonReady) return;
    return onValue(sRef(db, `players/${uid}/feats`), snap => {
      setFeats((snap.val() as PlayerFeats | null) ?? null);
    });
  }, [uid, seasonReady]);

  const yamlLimits = useMemo(() => yamlLimitsForFeats(getPlayerFeatIds(feats ?? undefined)), [feats]);

  const game = mission?.casinoGame ?? null;
  const cfg  = game ? CASINO_GAMES[game] : null;

  // Derive phase from Firebase state (only when not in an active local phase).
  // Also handles session recovery when the player reloads mid-hand.
  //
  // This deliberately mirrors an external subscription (the mission) into the
  // local phase machine: server-driven phases (deployed, locked, the Hold 'Em
  // reveal) and page-reload recovery both require setting phase in response to
  // Firebase changes — the one setState-in-effect pattern the rule sanctions but
  // can't recognize here, so it's scoped off for this effect only.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!uid || !mission || !game || !cfg) return;
    const seat = mission.participants?.[uid];

    // A settled table always wins — even if the player is mid-resubmit.
    if (mission.state === 'complete') { setResubmitting(false); setPhase('deployed'); return; }
    // Actively re-editing a locked config: hold the Manifest view against mission
    // ticks (a subscription update would otherwise force locked/deployed and boot us).
    if (resubmitting) return;
    if (mission.state === 'inprogress') { setPhase('deployed'); return; }
    if (seat?.played) { setPhase('locked'); return; }

    // Hold 'Em: once the play-on has COMMITTED server-side, the reveal is a dead
    // end — its play-on button is one the server will now reject, and its only
    // other action is a fold that forfeits the ante and the seat. So push forward
    // even though `holdplay` is a LOCAL phase: that early return is what strands a
    // seat when anything after the committed play-on throws (the gambit fetch used
    // to sit there). A deliberate re-pick is the one exception — see startRePick.
    if (game === 'holdem' && seat?.playedOn && !rePicking
        && phase === 'holdplay' && secretHand?.length) {
      setHand(secretHand);
      setKeep(new Set(secretHand.map(c => c.uid)));
      setSpent(seatSpend('holdem', { playedOn: true }));
      setPhase('gambit');
      return;
    }

    if (LOCAL_PHASES.includes(phase)) return;

    // ── The Finale ──────────────────────────────────────────────────────────
    // It has NO gambit phase, so the recovery immediately below does not apply to
    // it and must not be allowed to run. A board already dealt resumes at the
    // reroll — or straight at the row pick when the reroll is spent, since
    // `finaleRerolled` is per BOARD and a rebuy clears it.
    if (game === 'finale') {
      if (secretBoard?.length) {
        setPhase(seat?.finaleRerolled?.length ? 'rowpick' : 'reroll');
      } else {
        setPhase(seat?.deckChoice == null ? 'deckselect' : openingPhase(game));
      }
      return;
    }

    // Recovery: the gambit was already played but the seat isn't locked (a reload
    // after the gambit committed) — resume at the Slot Fill step, where Submit
    // skips the already-played gambit and locks.
    if (seat?.gambitPlayed && secretHand?.length) {
      setHand(secretHand);
      setKeep(new Set(secretHand.map(c => c.uid)));
      setPhase('manifest');
      return;
    }

    if (game === 'holdem') {
      // Sitting 2 already paid for: the server narrowed the secret hand to the
      // cards chosen, so the only thing left is the gambit → lock flow.
      if (seat?.playedOn && secretHand?.length) {
        // At the gambit step but not yet resolved — the offer is fetched from the
        // server by the effect below (idempotent, so a reload returns the same 3).
        setHand(secretHand);
        setKeep(new Set(secretHand.map(c => c.uid)));
        setSpent(seatSpend('holdem', { playedOn: true }));
        setGOffer([]);
        setGPick(null);
        setPhase('gambit');
        return;
      }
      if (seat?.holeLocked) {
        setSpent(seatSpend('holdem'));
        if (mission.community?.length && secretHand?.length) {
          // The reveal has landed — open sitting 2 with the whole pool selected.
          // Built from the persisted `hole` (identical to `hand` at this point,
          // but the one field a re-pick can rely on) through the shared assembler,
          // so every screen agrees on which uid means which card.
          const pool = holdemPool(secretHole ?? secretHand, mission.community);
          setHand(pool);
          setKeep(new Set(pool.map(c => c.uid)));
          setPhase('holdplay');
        } else {
          setPhase('holdwait');
        }
        return;
      }
    } else if (secretHand?.length) {
      // Recovery: a single-sitting hand in progress after a page reload.
      setHand(secretHand);
      setKeep(new Set(secretHand.map(c => c.uid)));
      setReject(new Set());
      setRerolled(seat?.rerolled ?? false);
      setStood(secretHand.length >= cfg.maxDraw);
      setSpent(seatSpend(game, { rerolled: seat?.rerolled }));
      setPhase('play');
      return;
    }

    // Nothing dealt yet — pick a deck the first time, otherwise take the table's
    // opening step (the finale arms instead of anteing — see `openingPhase`).
    setPhase(seat?.deckChoice == null ? 'deckselect' : openingPhase(game));
    // `secretHand` MUST be a dep: it arrives from its own seasonSecrets
    // subscription, which can resolve after the mission does. Without it, a
    // player reloading mid-hand would never have their hand restored.
    // `phase` is deliberately omitted — including it would re-run this effect on
    // every phase change and loop. `resubmitting` and `rePicking` ARE deps: the
    // guards above read them, so the effect must see their current values when a
    // mission tick fires.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, mission, secretHand, secretHole, secretBoard, game, cfg, resubmitting, rePicking]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Callables. The resolved seasonId is injected into every payload so the
  // server writes to the right season — essential when an alpha user is
  // playtesting a table in a draft season.
  const call = useCallback(<T, R>(name: string) => {
    return async (data: T): Promise<R> => {
      if (!functions) throw new Error('Firebase not configured.');
      const fn = httpsCallable<T & { seasonId: string }, R>(functions, name);
      const res = await fn({ ...data, seasonId: resolvedSeasonId });
      return res.data;
    };
  }, [resolvedSeasonId]);

  const doFlash = (msg: string) => { setFlash(msg); setTimeout(() => setFlash(''), 4000); };

  // Every action shares the same shape: block double-clicks, surface the server's
  // own message on failure (it is the authority on gold, seat state and timing).
  async function run(fn: () => Promise<void>, fallback: string) {
    setBusy(true);
    try { await fn(); }
    catch (e) { doFlash((e as { message?: string })?.message ?? fallback); }
    finally { setBusy(false); }
  }

  // ── Host view (admin only) ──────────────────────────────────────────────────
  //
  // The host can already see what each seat COMMITTED (`lockedCards` is public and
  // maps 1:1 to the public slots). What they cannot see is the rest of the pool —
  // the cards a seat was dealt and left out — because it lives in seasonSecrets/,
  // which is owner-read only with no admin exception (see database.rules.json: a
  // read grant there would cascade to every seat's hand). So the reveal goes
  // through an admin callable, on demand rather than as a live subscription.
  //
  // It matters most right before a deny: those uncommitted cards are exactly the
  // alternative games the seat could re-pick if their config is sent back.
  const [adminId, setAdminId]     = useState<string | null>(null);
  const [peekOn, setPeekOn]       = useState(false);
  const [peekSeats, setPeekSeats] = useState<Record<string, CasinoSeatPeek>>({});
  const [peekBusy, setPeekBusy]   = useState(false);

  // config/adminId is world-readable (it is a single uid), so this needs no
  // callable. Held as the id rather than a boolean so signing out can't leave a
  // stale `true` behind — host-ness is derived from the CURRENT uid below.
  useEffect(() => {
    if (!db) return;
    let cancelled = false;
    get(ref(db, 'config/adminId'))
      .then(snap => { if (!cancelled) setAdminId((snap.val() as string | null) ?? null); })
      .catch(() => { /* not readable → not the host; leave it null */ });
    return () => { cancelled = true; };
  }, []);

  const isHost = !!uid && adminId === uid;

  const loadPeek = useCallback(async () => {
    if (!missionId) return;
    setPeekBusy(true);
    try {
      const res = await call<{ missionId: string }, { seats: CasinoSeatPeek[] }>('adminGetCasinoHands')({ missionId });
      setPeekSeats(Object.fromEntries(res.seats.map(s => [s.uid, s])));
    } catch (e) {
      setFlash((e as { message?: string })?.message ?? 'Could not read the seats.');
      setTimeout(() => setFlash(''), 4000);
      setPeekOn(false);
    } finally {
      setPeekBusy(false);
    }
  }, [call, missionId]);

  // What the reveal is a snapshot OF: who is seated, who has locked in, how many
  // cards each committed, and whether the Hold 'Em community has landed. Any of
  // those moving makes the shown pool stale, so re-read rather than leave the host
  // looking at a hand that has since changed.
  const peekKey = useMemo(
    () => Object.entries(mission?.participants ?? {})
      .map(([id, p]) => `${id}:${p?.played ? 1 : 0}:${p?.lockedCards?.length ?? 0}`)
      .sort()
      .join('|') + `#${mission?.community?.length ?? 0}`,
    [mission?.participants, mission?.community],
  );

  useEffect(() => {
    if (!peekOn) return;
    // Reading the seats is a fetch against an external system (the callable), not
    // derived state — but it flips `peekBusy` before its first await, which is what
    // the rule sees. Scoped off for this one call.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadPeek();
  }, [peekOn, peekKey, loadPeek]);

  // ── Derived state ────────────────────────────────────────────────────────

  const pot      = mission?.pot ?? 0;
  const stats    = (mission?.casinoStats ?? CASINO_START_STATS) as CasinoStats;
  const allSeats = Object.values(mission?.participants ?? {});

  // The raw PICK — what the deck picker highlights as current, and what decides
  // whether the player has chosen at all. Deliberately not the stamp below.
  const seatDeckChoice   = uid ? (mission?.participants?.[uid]?.deckChoice ?? null) : null;
  // What the cards in front of this seat are PRICED off, which is a different
  // question once a finale board has been dealt: `deckChoiceOf` prefers the
  // `finaleDeck` the deal stamped. Everything that previews a payout reads this, so
  // what the player is quoted is what settlement will pay.
  const effectiveDeckChoice: CasinoDeckChoice = deckChoiceOf(mission?.participants?.[uid ?? ''] ?? {});
  // The gambit is one-shot and never reopens, so it's what decides where a step
  // BACKWARD rejoins the flow: before it, the gambit screen; after it, Slot Fill.
  const gambitPlayed = uid ? mission?.participants?.[uid]?.gambitPlayed === true : false;

  // What actually gets committed:
  //  · Five Card Draw — everything you DIDN'T mark. A mark means "reroll or drop":
  //    you may reroll the marked cards once, or just leave them out and commit the
  //    rest (fewer than five is fine — you commit the games you like).
  //  · subsetSelect games (Stud / Hold 'Em / Blackjack) — the cards you kept.
  const committedCards = useMemo(() => {
    if (!cfg) return [];
    if (game === 'five_card_draw') return hand.filter(c => !reject.has(c.uid));
    return cfg.subsetSelect ? hand.filter(c => keep.has(c.uid)) : hand;
  }, [hand, keep, reject, cfg, game]);

  const overPick = cfg ? committedCards.length > cfg.pickMax : false;
  const canCommit = committedCards.length > 0 && !overPick;

  // Blackjack is push-your-luck: a seat may drop AT MOST one card (mandatory at
  // the six-card cap), so its keep-floor is handLength−1. Every other game keeps
  // a free ≤pickMax subset (floor 1). Keeping fewer than the floor is blocked, so
  // you can't cherry-pick a six-card Blackjack hand down to the two you like.
  const minKeep = game === 'blackjack' ? Math.max(1, hand.length - 1) : 1;

  // Seats the pot is expected to split across. While forming that's the DECAYED
  // max (open seats still count — a closed one never will); once the table is
  // running only the seats that actually played can win a share.
  const potSeats = !mission
    ? 0
    : mission.state === 'forming'
      // seatTally, not the raw cap: a seat already taken will split the pot even if
      // decay has since dropped the cap below the fill count.
      ? Math.max(1, seatTally(mission, now).max)
      : Math.max(1, allSeats.filter(p => p.played).length);

  // The pot term in the play readout's Reward − Entry + Pot = Net line, and the
  // same figure the pot chip quotes.
  const potShare = estimatedSeatShare(pot, potSeats);

  // Fill empty seats up to baseMax. All baseMax seats stay drawn so decay is
  // visible, but any seat past the max is closed, not open — mirrors the seat pips
  // on the landing shell. `seatTally` floors the max at the fill count (a table can
  // decay past full while waiting to lock in) and collapses to the fill count once
  // the table is running, so every unfilled seat then reads as closed.
  const baseMax  = mission?.baseMax ?? 6;
  const tally    = mission ? seatTally(mission, now) : null;
  const openMax  = tally?.max ?? baseMax;
  const seatEntries: [string, GMParticipant | null][] =
    Object.entries(mission?.participants ?? {});
  while (seatEntries.length < baseMax) seatEntries.push([`__empty_${seatEntries.length}`, null]);

  const lockedHand = ['gambit', 'manifest', 'locked'].includes(phase) ? committedCards : [];
  const seatGambits = useMemo(() => gambitsBySeat(mission), [mission]);

  // ── Actions ───────────────────────────────────────────────────────────────

  const chooseDeck = (choice: CasinoDeckChoice) => run(async () => {
    await call<object, unknown>('setCasinoDeckChoice')({ missionId, deckChoice: choice });
    // Never a bare 'ante' — see `openingPhase`. The finale has no buy-in step, and
    // its deal is a different callable entirely.
    setPhase(openingPhase(game));
  }, 'Failed to set deck. Try again.');

  // Sit in. The table dictates the game, so this takes no game argument — Hold 'Em
  // buys 2 hole cards and waits; everything else deals its whole pool at once.
  const doAnte = () => run(async () => {
    if (!game || !cfg) return;
    if (game === 'holdem') {
      await call<object, { hole: DeckCard[] }>('dealHoldemHole')({ missionId });
      setSpent(seatSpend('holdem'));
      setPhase('holdwait');
      return;
    }
    const res = await call<object, { hand: DeckCard[] }>('dealCasinoHand')({ missionId });
    setHand(res.hand);
    setKeep(new Set(res.hand.map(c => c.uid)));   // start holding everything; drop down to pickMax
    setReject(new Set());
    setRerolled(false);
    setStood(false);
    setSpent(seatSpend(game));
    setPhase('play');
  }, 'Failed to deal. Try again.');

  const doReroll = () => run(async () => {
    if (!game) return;
    const res = await call<object, { hand: DeckCard[] }>('casinoDraw')({
      missionId, action: 'reroll', rejectUids: [...reject],
    });
    setHand(res.hand);
    setKeep(new Set(res.hand.map(c => c.uid)));
    setReject(new Set());
    setRerolled(true);
    setSpent(seatSpend(game, { rerolled: true }));
  }, 'Reroll failed. Try again.');

  const doHit = () => run(async () => {
    const res = await call<object, { hand: DeckCard[] }>('casinoDraw')({ missionId, action: 'hit' });
    setHand(res.hand);
    setKeep(new Set(res.hand.map(c => c.uid)));   // a drawn card is committed until dropped
    if (cfg && res.hand.length >= cfg.maxDraw) setStood(true);   // nothing left to draw
  }, 'Draw failed. Try again.');

  // Hold 'Em sitting 2: pay the play-on and hand the server the ≤5 cards to build
  // from. It writes them back as the seat's hand, and the normal gambit → lock
  // flow takes over from there.
  const doPlayOn = () => run(async () => {
    const res = await call<object, { hand: DeckCard[] }>('holdemPlayOn')({
      missionId, selectedUids: [...keep],
    });
    setHand(res.hand);
    setKeep(new Set(res.hand.map(c => c.uid)));
    setSpent(seatSpend('holdem', { playedOn: true }));
    setRePicking(false);
    // Advance BEFORE drawing the gambit. The play-on is committed and PAID the
    // moment that call returns, so anything after it that can throw must not be
    // able to strand the seat back on the reveal — which is where it lands with
    // its hand already narrowed to the five it just committed, facing a play-on
    // the server will now reject and a fold that would forfeit the ante. The
    // gambit offer is fetched by the recovery effect below (idempotent), and a
    // failure there is now retried on a screen the player can actually leave.
    //
    // A re-pick that comes back AFTER the gambit was played rejoins the flow at
    // the Slot Fill step — the gambit never reopens, so the gambit screen would
    // just be an empty offer with a Continue button.
    setPhase(gambitPlayed ? 'manifest' : 'gambit');
  }, 'Play-on failed. Try again.');

  // Re-pick: go back to the reveal and choose a different five out of the same
  // seven. Free — the play-on bought the sitting, not one particular five — and
  // available until the seat locks in, which is where the resubmit path takes
  // over. `rePicking` is what stops the derive effect pushing us straight back to
  // the gambit, since `playedOn` is already true server-side.
  const startRePick = () => {
    setHand(holdemPool(secretHole ?? [], mission?.community ?? []));
    setKeep(new Set(committedCards.map(c => c.uid)));
    setRePicking(true);
    setPhase('holdplay');
  };

  // Back out of a re-pick with the committed five untouched. Nothing was written,
  // so this only has to restore the local view of the seat's stored hand and drop
  // the player back at the step they came from.
  const cancelRePick = () => {
    const held = secretHand ?? [];
    setHand(held);
    setKeep(new Set(held.map(c => c.uid)));
    setRePicking(false);
    setPhase(gambitPlayed ? 'manifest' : 'gambit');
  };

  // ── The Finale ──────────────────────────────────────────────────────────────
  //
  // Each handler COMMITS to the server, then sets the phase, and does nothing in
  // between. That is the rule the Hold 'Em play-on learned the hard way: anything
  // that can throw between a committed call and the phase advance strands the
  // player on a screen whose only remaining action the server now refuses.

  /** The seat's star snapshot and fold history, both frozen on the mission. */
  const finaleStarMap = useMemo(() => mission?.finaleStars ?? {}, [mission?.finaleStars]);
  // The drops the player made on their kept row, re-derived from the parent's own
  // `keep` set so a step back from the manifest can restore the keep screen —
  // FinaleBoard unmounts there and loses its copy. See `Props.initialRow`.
  const finaleDroppedUids = useMemo(() => {
    if (game !== 'finale' || finaleRow == null) return [];
    const board = secretBoard ?? [];
    return finaleRowIndices(finaleRow)
      .map(i => board[i])
      .filter((c): c is DeckCard => !!c)
      .filter(c => !keep.has(c.uid))
      .map(c => c.uid);
  }, [game, finaleRow, secretBoard, keep]);
  const finaleFolds   = uid ? mission?.finalePlays?.[uid]?.folds ?? 0 : 0;
  const finaleRebuy   = finaleBoardCost({ folds: finaleFolds });
  const finaleRerolled = uid ? mission?.participants?.[uid]?.finaleRerolled ?? null : null;
  // The shared predicate, off the ticking `now` — never a second `Date.now() >=`.
  // It changes nothing a seated player may DO (the deadline closes entry, not
  // play), but it decides whether a fold is recoverable, which three pieces of the
  // board's copy promise. See `dealFinaleBoard`.
  const finaleClosed = !!mission && finaleEntryClosed(mission, now);
  // Whether the arm itself is dead, decided by the rule the CALLABLE uses rather
  // than re-derived here: a first board is still dealt after the close, so only a
  // rebuy is blocked. Re-deriving it as `closed && rebuy > 0` would be a second
  // copy of a rule that has already been got wrong once.
  const finaleArmBlocked = !!mission && finaleBoardRefusal(
    { folds: finaleFolds }, mission.finaleClosesAt, now,
  ) !== null;

  const doFinaleArm = () => run(async () => {
    await call<object, { board: DeckCard[] }>('dealFinaleBoard')({ missionId });
    setPhase('spinning');
  }, 'Could not spin the reels.');

  // The board is already dealt and stored when the animation ends, so this is
  // pure presentation handing over to the next decision. After a REROLL the same
  // settle runs again, and `finaleRerolled` is what tells the two apart.
  const doFinaleSpinDone = () => setPhase(finaleRerolled?.length ? 'rowpick' : 'reroll');

  const doFinaleReroll = (reels: number[]) => run(async () => {
    await call<object, { board: DeckCard[] }>('rerollFinaleReels')({ missionId, reels });
    // Re-run the settle on the new cards; `finaleRerolled` is now set, so when it
    // finishes the player lands on the row pick rather than back here.
    setPhase('spinning');
  }, 'Could not reroll those reels.');

  const doFinaleFold = () => run(async () => {
    await call<object, { folds: number }>('foldFinaleBoard')({ missionId });
    // Back to the arm, which now shows the rebuy price.
    setPhase('armed');
  }, 'Could not fold the board.');

  /**
   * Hand the kept cards to the manifest step, which every other table already
   * uses: `committedCards` is `hand` filtered by `keep`, so seeding both is what
   * makes the finale's chosen row look like any other committed hand.
   *
   * The manifest's submit routes to `lockFinaleResult` for a finale seat (see
   * `doSubmitManifest`) — NOT `lockCasinoResult`, which refuses a finale outright
   * and would price the row off card gold rather than stars.
   */
  const doFinaleCommit = (row: 1 | 2 | 3, keepUids: number[]) => {
    const board = secretBoard ?? [];
    const chosen = keepUids
      .map(u => board.find(c => c.uid === u))
      .filter((c): c is DeckCard => !!c);
    if (chosen.length === 0) return;
    setFinaleRow(row);
    setHand(chosen);
    setKeep(new Set(chosen.map(c => c.uid)));
    setPhase('manifest');
  };

  // Folding after a Hold 'Em reveal EMPTIES the seat for good — it isn't the
  // single-sitting fold, which leaves you seated and free to redeal.
  const doHoldemFold = () => run(async () => {
    await call<object, unknown>('holdemFold')({ missionId });
    setHand([]);
    setKeep(new Set());
    setPhase('folded');
  }, 'Fold failed. Try again.');

  const doFold = () => run(async () => {
    await call<object, unknown>('casinoFold')({ missionId });
    setHand([]);
    setKeep(new Set());
    setReject(new Set());
    setRerolled(false);
    setStood(false);
    setSpent(0);
    setPhase('folded');
  }, 'Fold failed. Try again.');

  // Fetch this seat's gambit offer from the SHARED, server-authoritative deck.
  // Idempotent, so the deck depletes only once even across reloads. The negative
  // -guard and the random-3 draw both happen server-side now.
  const dealGambit = async () => {
    const res = await call<object, { offer: GambitCard[] }>('dealGambitOffer')({ missionId });
    setGOffer(res.offer);
    setGPick(null);
  };

  const toGambit = () => run(async () => { await dealGambit(); setPhase('gambit'); },
    'Could not draw your gambits. Try again.');

  // The offer ON SCREEN is the one stored on the seat, not the callable's reply.
  // The seat's `gambitOffer` is the only set `playCasinoGambit` accepts, and it is
  // public, so the subscription is the authority. The reply is a fallback for the
  // instant before the mission tick lands. This is what keeps two devices on one
  // seat agreeing: a second client that raced the first used to show its own draw
  // until a refresh (the server now refuses the race too — see dealGambitOffer).
  const seatOfferIds = uid ? mission?.participants?.[uid]?.gambitOffer : undefined;
  const offer = useMemo<GambitCard[]>(() => {
    if (!seatOfferIds?.length) return gOffer;
    // Same uid shape the server mints, so React keys match the reply's.
    return seatOfferIds
      .map((id, i) => {
        const d = GAMBIT_DEFS_BY_ID[id];
        return d ? { ...d, uid: `gam_${uid}_${i}` } : null;
      })
      .filter((c): c is GambitCard => c !== null);
  }, [seatOfferIds, gOffer, uid]);
  // A pick only counts while it is still in the standing offer.
  const pickValid = gPick == null || offer.some(c => c.defId === gPick);

  // Recovery: landed on the gambit step without the offer (a reload, or straight
  // off a play-on) — fetch it. Idempotent server-side, so this never re-draws or
  // double-depletes the shared deck. This is now the ONLY path that draws the
  // offer: doPlayOn deliberately advances the phase and leaves the fetch here, so
  // a failed draw is retried on a screen the player can leave rather than
  // stranding a committed seat back on the reveal.
  //
  // The rule can't see that every setState here is behind an await — the fetch's
  // own writes follow one, and doFlash runs inside a .catch callback — so it is
  // scoped off for this effect the same way the derive effect above scopes it.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (phase !== 'gambit' || offer.length > 0) return;
    if (uid && mission?.participants?.[uid]?.gambitPlayed) return;  // resolved — lock directly
    void dealGambit().catch(e => doFlash((e as { message?: string })?.message ?? 'Could not draw your gambits. Try again.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // ── Slot Fill (Manifest) ────────────────────────────────────────────────────

  // Move a committed card's named game (+ slot name) up or down among the manifest
  // rows — so an out-of-order YAML import (Hollow Knight landing on a Puzzle card)
  // can be realigned to the right card without editing the file.
  const moveManifest = (index: number, dir: -1 | 1) => {
    const a = committedCards[index];
    const b = committedCards[index + dir];
    if (!a || !b) return;
    setManifest(m => ({
      ...m,
      [a.uid]: m[b.uid] ?? { name: '', game: '' },
      [b.uid]: m[a.uid] ?? { name: '', game: '' },
    }));
  };

  // Same remap by dragging: lift the value at `from` out of the committed order and
  // drop it at `to`, sliding everything between it along one row (unlike the ↑/↓
  // swap, a long drag doesn't scramble the rows it passes over).
  const dropManifest = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0) return;
    if (from >= committedCards.length || to >= committedCards.length) return;
    setManifest(m => {
      const vals = committedCards.map(c => m[c.uid] ?? { name: '', game: '' });
      const [moved] = vals.splice(from, 1);
      vals.splice(to, 0, moved);
      const next = { ...m };
      committedCards.forEach((c, i) => { next[c.uid] = vals[i]; });
      return next;
    });
  };

  // A file dropped anywhere but the attach box would otherwise make the browser
  // navigate to it, blowing away the un-submitted hand. Swallow those page-wide.
  useEffect(() => {
    const swallow = (e: DragEvent) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
      e.preventDefault();
    };
    window.addEventListener('dragover', swallow);
    window.addEventListener('drop', swallow);
    return () => {
      window.removeEventListener('dragover', swallow);
      window.removeEventListener('drop', swallow);
    };
  }, []);

  // Attach a YAML: parse in-browser, prefill the manifest in committed order, and
  // surface broken-file / wrong-world-count / randomized warnings (non-blocking).
  const onPickYaml = (file: File | null) => {
    if (!file) { setYamlText(null); setYamlInfo(null); setYamlWarn([]); setPbFindings([]); return; }
    // Reject oversized files up front (the upload + storage rule enforce it too).
    if (file.size >= MAX_YAML_BYTES) {
      setYamlText(null); setYamlInfo(null); setPbFindings([]);
      setYamlWarn([`That file is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Configs must be under 1 MB.`]);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      const { slots: parsed, errors } = parseApYaml(text);
      setManifest(m => {
        const next = { ...m };
        committedCards.forEach((c, i) => {
          const p = parsed[i];
          if (p) next[c.uid] = { name: p.name || (m[c.uid]?.name ?? ''), game: p.game || (m[c.uid]?.game ?? '') };
        });
        return next;
      });
      // World-count mismatch is derived in render as a hard block (below), not a
      // soft warning here — a too-many-worlds file would otherwise fill every card
      // and slip past the submit gate.
      const warn = [...errors];
      if (parsed.some(p => p.randomized))
        warn.push('One or more games are a weighted / randomized choice — your host resolves the actual game from your config.');
      // Screen progression_balancing: reject-level findings become a hard submit
      // block (below), warn-level ones surface as notices. Host sees both on download.
      setPbFindings(checkProgressionBalancing(text));
      setYamlText(text);
      setYamlInfo({ name: file.name, docs: parsed.length, filled: Math.min(parsed.length, committedCards.length) });
      setYamlWarn(warn);
    };
    reader.readAsText(file);
  };

  // Drop a config straight onto the attach box. Only file drags count — a manifest
  // row being dragged past the box must not arm it — and the depth counter keeps the
  // highlight steady as the cursor crosses the box's own children.
  const dragHasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

  const onYamlDragEnter = (e: React.DragEvent) => {
    if (busy || !dragHasFiles(e)) return;
    e.preventDefault();
    yamlDragDepth.current += 1;
    setYamlDragOver(true);
  };
  const onYamlDragOver = (e: React.DragEvent) => {
    if (busy || !dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onYamlDragLeave = (e: React.DragEvent) => {
    if (busy || !dragHasFiles(e)) return;
    yamlDragDepth.current = Math.max(0, yamlDragDepth.current - 1);
    if (yamlDragDepth.current === 0) setYamlDragOver(false);
  };
  const onYamlDrop = (e: React.DragEvent) => {
    if (busy || !dragHasFiles(e)) return;
    e.preventDefault();
    yamlDragDepth.current = 0;
    setYamlDragOver(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length === 0) return;
    // Reject multi-file and non-config drops outright rather than silently picking
    // one — onPickYaml overwrites the warning list, so a "used the first one" note
    // wouldn't survive the parse anyway.
    if (files.length > 1) {
      setYamlWarn(['Drop a single config file — one .yaml holds all of your worlds.']);
      return;
    }
    const file = files[0];
    if (!/\.(ya?ml|txt)$/i.test(file.name)) {
      setYamlWarn([`"${file.name}" isn't a config file — attach a .yaml, .yml, or .txt.`]);
      return;
    }
    onPickYaml(file);
  };

  const mySeat     = uid ? mission?.participants?.[uid] : undefined;
  const yamlDenied = mySeat?.yamlDenied === true;
  // A locked player may re-select their cards on a resubmit while the table is still
  // FORMING (a self-initiated tweak) or, once it is live, ONLY when the host has
  // DENIED their config — a denied player rebuilding their YAML may be unable to
  // source a game for a card, so they can drop it or swap in one they passed on.
  // The pool is the full dealt hand for single-sitting games, or the persisted hole
  // cards + the PUBLIC community for Hold 'Em (its sitting 2 is a subset-select just
  // like Seven Card Stud). It is only ever a RE-selection: the draw deck is cleared
  // at deploy, so there is no reroll/hit/redraw, and the gambit is never re-openable.
  // The pool survives until the table settles, when onMissionComplete purges it.
  // The finale re-selects from the ROW it took — NOT the whole board. The row
  // choice is not re-pickable: a re-pick means "keep a different subset of the row
  // you took", so offering the other ten cards would let a denied player quietly
  // trade up to a better row. `finaleRow` is stamped on the seat at lock, which is
  // what makes this pool recoverable after a reload.
  const finaleRowPool: DeckCard[] = useMemo(() => {
    const board = secretBoard ?? [];
    const row   = mySeat?.finaleRow;
    if (!row || board.length < FINALE_BOARD_CARDS) return [];
    return finaleRowIndices(row).map(i => board[i]).filter(Boolean);
  }, [secretBoard, mySeat?.finaleRow]);

  const rawResubmitPool: DeckCard[] = game === 'finale'
    ? finaleRowPool
    : game === 'holdem'
      ? holdemPool(secretHole ?? [], mission?.community ?? [])
      : (secretHand ?? []);
  // Cards the host has struck off this seat are out of the pool — the SAME rule
  // `resubmitCasinoYaml` applies, so we never offer a card the server will refuse
  // (and, after a kick, one that is already live as somebody else's claimable
  // slot). See `GMParticipant.removedCardUids`.
  const resubmitPool: DeckCard[] = repickPool(rawResubmitPool, mySeat);
  const canChangeCards = !!mySeat?.played
    && (mission?.state === 'forming' || (mission?.state === 'inprogress' && yamlDenied))
    && (game === 'finale' ? finaleRowPool.length > 0
        : game === 'holdem' ? (secretHole?.length ?? 0) > 0 && (mission?.community?.length ?? 0) > 0
                            : (secretHand?.length ?? 0) > 0);

  // Hold 'Em re-pick: a seat that has played on may still swap which five of its
  // seven it commits, free, right up until it locks in — after which the resubmit
  // path above owns card changes. Mirrors what the server allows (mustCasinoSeat
  // already rejects a locked seat and a table past `forming`), plus a pool check:
  // a seat dealt before `hole` was persisted has nothing to re-select FROM, and
  // offering it would drop them onto the reveal missing their two hole cards.
  const canRePick = game === 'holdem'
    && !!mySeat?.playedOn && !mySeat?.played
    && mission?.state === 'forming'
    && (secretHole?.length ?? 0) > 0
    && (mission?.community?.length ?? 0) > 0;

  // The gambit step's way back to the cards. For Hold 'Em AFTER the play-on that is
  // a RE-PICK, not a step back: the seat's hand has been narrowed to the five it
  // committed, so walking into `holdplay` without rebuilding the pool lands the
  // player on the reveal showing only those five — every one captioned as a hole
  // card, with a play-on the server will reject. That was the dead end. When the
  // pool can't be rebuilt there is no safe way back, so the button is hidden.
  const showBackToCards = game !== 'holdem' || !mySeat?.playedOn || canRePick;
  const backToCards = () => {
    if (game === 'holdem' && mySeat?.playedOn) { if (canRePick) startRePick(); return; }
    setPhase(game === 'finale' ? 'keep' : game === 'holdem' ? 'holdplay' : 'play');
  };

  const manifestReady = committedCards.filter(c => (manifest[c.uid]?.game ?? '').trim().length > 0).length;
  // A new attach is REQUIRED for an initial submit and for a denied resubmit (the
  // host deleted the old file). A forming self-resubmit keeps the stored file, so a
  // reorder-only pass with no new attach is allowed. Every slot must still be named.
  const attachRequired = !resubmitting || yamlDenied;
  // A wrong world count is a HARD block: too many worlds would fill every card and
  // slip past the manifestReady gate. Only checkable when a config was attached this
  // session (yamlInfo present); a reorder-only resubmit keeps its already-valid file.
  const countErr = yamlInfo ? checkWorldCount(yamlInfo.docs, { count: committedCards.length }) : null;
  // Progression Balancing screening (only for a config attached this session).
  // Reject-level findings are a HARD block; warn-level are non-blocking notices.
  const pbBlock = pbFindings.filter(f => f.severity === 'reject');
  const pbWarn  = pbFindings.filter(f => f.severity === 'warn');
  // A hint or priority aimed at Everything / Everywhere — also a HARD block, and
  // unlike the caps below there is no exception to grant, so it never reaches the
  // host as a notice. DERIVED rather than stamped at attach (pbFindings is state,
  // and its three reset sites are three chances to leave a stale block on screen);
  // every one of those sites also clears yamlText, so deriving cannot go stale.
  const blanketBlock = useMemo(() => (yamlText ? checkBlanketTargets(yamlText) : []), [yamlText]);
  // Keymaster's Keep and Manuals — a HARD block, derived for the same reason.
  const bannedBlock = useMemo(() => (yamlText ? checkBannedGames(yamlText) : []), [yamlText]);
  // Settings-cap overages, one row per setting. DERIVED rather than stamped at
  // attach: `feats` loads asynchronously, so a file attached before it arrives
  // would otherwise stay screened against the base caps and accuse a Picky player
  // of an overage they are allowed. Deliberately absent from canSubmit — there is
  // no hard cap here, only a flag the host reads on download.
  const capSummary = useMemo(
    () => summarizeLimitFindings(yamlText ? checkYamlLimits(yamlText, yamlLimits) : []),
    [yamlText, yamlLimits],
  );
  const canSubmit = manifestReady === committedCards.length && (yamlText != null || !attachRequired)
    && !countErr && pbBlock.length === 0 && blanketBlock.length === 0 && bannedBlock.length === 0
    // A finale lock is scoped by the row the seat took, so a missing row is
    // unsubmittable. Only reachable by reloading mid-manifest — which sends the
    // player back to the row pick anyway — so this is the belt, not the mechanism.
    && (game !== 'finale' || finaleRow != null);

  // Submit: store the YAML (owner-scoped), then either lock (initial) or resubmit
  // (already-locked). The per-card manifest is keyed by card uid, so reordering the
  // games among cards is captured regardless of the committed order.
  const doSubmit = () => run(async () => {
    if (yamlText && uid) await uploadCasinoYaml(resolvedSeasonId, missionId, uid, yamlText);
    const manifestPayload = Object.fromEntries(committedCards.map(c => [String(c.uid), {
      game: (manifest[c.uid]?.game ?? '').trim(),
      name: (manifest[c.uid]?.name ?? '').trim(),
    }]));

    if (resubmitting) {
      // Send the (possibly re-selected) committed cards so the server can re-lock
      // and recompute the reward; omit when card-change isn't allowed (YAML only).
      await call<object, unknown>('resubmitCasinoYaml')({
        missionId, manifest: manifestPayload,
        ...(canChangeCards ? { keepUids: committedCards.map(c => c.uid) } : {}),
      });
      setResubmitting(false);
      doFlash('Config resubmitted to your host.');
      setPhase(mission?.state === 'forming' ? 'locked' : 'deployed');
      return;
    }

    // The finale has its own lock: no gambit to resolve first, the reward is priced
    // in stars rather than card gold, and the selection is bounded by the row the
    // seat took. `lockCasinoResult` would refuse it outright (it requires a gambit).
    if (game === 'finale') {
      await call<object, { goldSwing: number }>('lockFinaleResult')({
        missionId, row: finaleRow, keepUids: committedCards.map(c => c.uid), manifest: manifestPayload,
      });
      setPhase('locked');
      return;
    }

    if (!gambitPlayed) {
      // Never quietly skip a gambit the player chose: if the standing offer moved
      // under them, send them back to choose again rather than lock in without it.
      if (!pickValid) {
        setGPick(null);
        setPhase('gambit');
        throw new Error('Your gambit offer changed — please choose again.');
      }
      await call<object, unknown>('playCasinoGambit')({ missionId, gambitDefId: gPick ?? null });
    }
    await call<object, { goldSwing: number }>('lockCasinoResult')({
      missionId, keepUids: committedCards.map(c => c.uid), manifest: manifestPayload,
    });
    setPhase('locked');
  }, 'Submit failed. Please try again.');

  // Reopen a locked config in the Manifest view so the player can reorder games or
  // attach an updated file. When card-change is allowed, the FULL dealt hand is
  // loaded (with the current commit pre-selected) so "← Change cards" can re-select;
  // otherwise only the committed cards are loaded. Seeds the manifest from the
  // current slots so a YAML-only tweak loses nothing.
  const startResubmit = () => {
    // ⚠️ OWN CARDS ONLY, paired by index exactly as the server's `splitSeatCards`
    // does. A CLAIMED card came off ANOTHER player's deck, and `DeckCard.uid` is a
    // per-deck index from 0 — the same collision `COMMUNITY_UID_BASE` exists to
    // prevent within one pool — so a claimed card's uid can coincide with one of
    // this seat's own. Seeding the selection and the manifest off the whole of
    // `lockedCards` therefore pre-selects the wrong card and stamps the claimed
    // card's game onto an own one, which is what the server then writes.
    //
    // Claimed slots are not this player's to re-name in any case: they arrived
    // complete from a live room, and `resubmitCasinoYaml` carries them through
    // untouched on BOTH paths (the card re-pick re-appends them after the picked
    // hand; the config-only path skips every `claimed` slot by index).
    const seatSlots = (mySeat?.slots ?? []).filter((x): x is AdvSlot => !!x);
    const ownPairs = (mySeat?.lockedCards ?? [])
      .filter((c): c is DeckCard => !!c)
      .map((card, i) => ({ card, slot: seatSlots[i] }))
      .filter(pair => !pair.slot?.claimed);
    const cards = ownPairs.map(p => p.card);
    const fullHand = canChangeCards ? resubmitPool : cards;
    setHand(fullHand);
    const committed = new Set(cards.map(c => c.uid));
    if (game === 'five_card_draw') {
      // FCD commits the un-rejected cards, so reject everything NOT currently committed.
      setReject(new Set(fullHand.filter(c => !committed.has(c.uid)).map(c => c.uid)));
      setKeep(new Set());
    } else {
      setKeep(committed);
      setReject(new Set());
    }
    // No re-drawing on a resubmit — the hand is fixed, only the commit is re-picked.
    // stood=true so Blackjack shows its commit button (its draw phase is over).
    setStood(true);
    // Restore the row from the SEAT record — the local copy is gone after a reload,
    // and both `lockFinaleResult` and the re-pick pool are scoped by it.
    setFinaleRow(mySeat?.finaleRow ?? null);
    const seeded: Record<number, ManifestVal> = {};
    ownPairs.forEach(({ card, slot }) => {
      seeded[card.uid] = { name: slot?.name ?? '', game: slot?.game ?? '' };
    });
    setManifest(seeded);
    setYamlText(null); setYamlInfo(null); setYamlWarn([]); setPbFindings([]);
    setResubmitting(true);
    setPhase('manifest');
  };

  // Play-phase forward: initial flow deals the gambit; a resubmit skips straight
  // to the Manifest (the gambit is locked and never re-openable).
  const advanceFromPlay = () => { if (resubmitting) setPhase('manifest'); else toGambit(); };

  const cancelResubmit = () => {
    setResubmitting(false);
    setPhase(mission?.state === 'forming' ? 'locked' : 'deployed');
  };

  const toggle = (set: Set<number>, uidKey: number) => {
    const next = new Set(set);
    if (next.has(uidKey)) next.delete(uidKey); else next.add(uidKey);
    return next;
  };

  // ── Render ───────────────────────────────────────────────────────────────

  const HAND_W = 108;
  const GAMB_W = 130;

  // Post-lock config resubmit: allowed while the table is still FORMING (a
  // self-initiated tweak) or whenever the host has DENIED this seat's config.
  // "Reopen my slots" drops back into the Manifest view (startResubmit) so games can
  // be reordered or an updated file attached. Shown in locked (forming) + deployed.
  const canResubmit = !!mySeat?.played && mission?.state !== 'complete'
    && (mission?.state === 'forming' || yamlDenied);
  const resubmitBlock = canResubmit ? (
    <div className={`cz-resubmit${yamlDenied ? ' denied' : ''}`}>
      <div className="cz-resub-head">
        {yamlDenied
          ? <><b>⛔ Your config was denied</b><span>{mySeat?.yamlDeniedReason || 'Your host asked you to fix and resubmit your Archipelago config.'}</span></>
          : <><b>Need to tweak a setting or the order?</b><span>Reopen your slots to reorder games or attach an updated config while the table is still forming.</span></>}
      </div>
      <button className="cz-btn" disabled={busy} onClick={startResubmit}>
        {yamlDenied ? 'Fix & resubmit config' : 'Reopen my slots'}
      </button>
    </div>
  ) : null;

  if (phase === 'loading') {
    return (
      <div className="cz-root">
        <div className="cz-center"><span className="cz-spin">✦</span>Loading the table…</div>
      </div>
    );
  }

  if (phase === 'error' || !mission || !uid || !game || !cfg) {
    return (
      <div className="cz-root">
        <div className="cz-center">
          {!uid
            ? 'You must be signed in to play.'
            : mission && !mission.casinoGame
              ? 'This table has no game assigned.'
              : 'Mission not found or unavailable.'}
          <button className="cz-btn" onClick={closeTable}>Close</button>
        </div>
      </div>
    );
  }

  const reveal = mission.release !== 'special' && mission.collect !== 'special'
    ? { releaseOn: mission.release === 'on', collectOn: mission.collect === 'on' }
    : null;

  return (
    <div className="cz-root">
      {/* ── Header ── */}
      <div className="cz-top">
        <div className="cz-brand">
          <span className="cz-kick">RPelago Casino</span>
          {/* The finale runs once — a table number implies a second one. Same
              reasoning as `missionDisplayLabel` and its server mirror. */}
          <h1>{cfg.label}{!isFinale(mission) && (
            <span className="cz-kick"> · Table {mission.series}</span>
          )}</h1>
        </div>
        <div className="cz-top-right">
          {seatDeckChoice && (phase === 'ante' || phase === 'folded') && (
            <button className="cz-btn ghost cz-deck-badge" onClick={() => setPhase('deckselect')} disabled={busy}>
              Deck: {DECK_VARIANTS[seatDeckChoice].label}
            </button>
          )}
          {/* ⚠️ The finale has NO pot and must never grow one — a nonzero pot
              switches the whole weighted split back on (see `freshFinaleTable`),
              so a standing "0g · ≈0g/player" advertises the one thing that must
              not happen. What a board pays is said on the board itself and on the
              landing card, so this corner simply stays empty. */}
          {!isFinale(mission) && <PotDisplay amount={pot} bump={potBump} seats={potSeats} />}
        </div>
      </div>

      {/* ⚠️ Every clause of the ordinary line is false at the finale: entry is
          free, nothing feeds a pot, and there is no pot to split. The seat count
          survives the fork because it still means something — `seatTally` floors
          the max at the fill count, so for an uncapped finale it reads as "of the
          players who entered". */}
      <div className="cz-room-tag" title={tally?.title}>
        {mission.state === 'forming'
          ? (isFinale(mission)
              ? `${allSeats.filter(p => p?.played).length}/${openMax} who entered have locked in · free to enter, no pot · the stars you keep set your gold`
              : `${allSeats.filter(p => p?.played).length}/${openMax}${tally?.over ? '*' : ''} seats played · 40% of every entry feeds the pot · non-folded players split it`)
          : mission.state === 'inprogress'
            ? (isFinale(mission)
                ? 'Cards are locked in · your worlds are live — play them out in Archipelago · your gold settles from the stars you kept'
                : 'Cards are locked in · your worlds are live — play them out in Archipelago · the pot pays out when the table settles')
            : (isFinale(mission)
                ? 'This table has settled · your gold has been paid out'
                : 'This table has settled · the pot has been paid out')}
      </div>

      {/* ── Host view: reveal every seat's cards (admin only) ── */}
      {isHost && (
        <div className="cz-hostbar">
          <span className="cz-hostbar-tag">Host</span>
          <button className="cz-hostbar-btn" disabled={peekBusy} onClick={() => setPeekOn(v => !v)}>
            {peekBusy && !peekOn ? 'Reading…' : peekOn ? 'Hide seat cards' : '👁 Reveal seat cards'}
          </button>
          {peekOn && (
            <button className="cz-hostbar-btn" disabled={peekBusy} title="Re-read the seats"
                    onClick={() => void loadPeek()}>{peekBusy ? '…' : '↻'}</button>
          )}
          <span className="cz-hostbar-note">
            Every seat's cards, committed and not — the uncommitted ones are what they could still
            pick if you send a config back. Only you can see this.
          </span>
        </div>
      )}

      {/* ── Seat rail ── */}
      <div className={`cz-rail${peekOn ? ' peeking' : ''}`}>
        {seatEntries.map(([id, p], i) => {
          const isMe   = id === uid;
          const status = seatStatus(p, isMe, now, i < openMax);
          const stake  = p?.played ? (p.goldSwing ?? handStakeFromSlots(p.slots)) : undefined;
          const sbLeft = p?.startBy ? p.startBy - now : 0;
          return (
            <Seat
              key={id}
              name={p?.playerName ?? null}
              playerId={id}
              avatarHash={p?.avatarHash}
              nameColor={nameColorValue(nameColors[id])}
              status={isMe && phase !== 'locked' && phase !== 'deployed' ? 'playing' : status}
              isMe={isMe}
              stake={stake}
              startByLabel={status === 'deadline' && sbLeft > 0 ? fmtCountdown(sbLeft) : undefined}
              peek={peekOn && p ? (peekSeats[id] ?? null) : null}
            />
          );
        })}
      </div>

      {/* ── Challenge panel ── */}
      <ChallengePanel
        stats={stats}
        open={mission.casinoOpenStats ?? null}
        roll={phase === 'deployed' ? reveal : null}
        showXp={shell !== 'casino'}
      />

      {/* ── Felt stage ── */}
      <div className="cz-felt">
        <div className="cz-felt-rim" />
        <div className="cz-stage">

          {/* DECKSELECT */}
          {phase === 'deckselect' && (
            <>
              <div className="cz-stage-title">Choose your deck</div>
              <div className="cz-stage-note">
                This filters which cards you can draw for every hand you play at this table
                this cohort. Change it again any time you aren't mid-hand via the Deck badge above.
              </div>
              <div className="cz-choices">
                {DECK_VARIANT_ORDER.map(key => {
                  const v = DECK_VARIANTS[key];
                  const highlightKey = seatDeckChoice ?? preferredDeck;
                  const isHighlighted = key === highlightKey;
                  return (
                    <div key={key} className="cz-choice">
                      <button className="cz-choice-select" onClick={() => chooseDeck(key)} disabled={busy}>
                        <div className="cz-choice-name">
                          {v.label}
                          {isHighlighted && (
                            <span className="cz-choice-cost">{seatDeckChoice ? 'current' : 'last played'}</span>
                          )}
                        </div>
                        <div className="cz-choice-desc">{v.blurb}</div>
                        <div className="cz-choice-desc">{deckSizeFor(key)} of {deckSizeFor('purist')} cards in play</div>
                      </button>
                      <button
                        type="button"
                        className="cz-choice-preview"
                        onClick={e => { e.stopPropagation(); setPreviewDeck(key); }}
                      >
                        Preview
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* ANTE — the table picks the game; this is just the buy-in */}
          {phase === 'ante' && (
            <>
              <div className="cz-stage-title">Your turn — {cfg.label}</div>
              <div className="cz-stage-note">{GAME_BLURB[game]}</div>
              <div className="cz-actions">
                <button className="cz-btn ghost" onClick={() => setPhase('deckselect')} disabled={busy}>← Change deck</button>
                <button className="cz-btn primary" onClick={doAnte} disabled={busy}>
                  {game === 'holdem'
                    ? `Ante ${cfg.ante}g · take two hole cards`
                    : `Ante ${cfg.ante}g · deal me in`}
                </button>
              </div>
              <div className="cz-stage-note">
                Every card you commit to is a game you will play this round — win its gold;
                the rarer the genre, the richer the reward.
                {cfg.reroll   && ` One reroll available for ${cfg.rerollCost}g.`}
                {cfg.playOn > 0 && ` Playing on after the reveal costs a further ${cfg.playOn}g.`}
              </div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* THE FINALE — arm, spin, reroll, take a row, keep what you will play.
              One component for all five phases: they share the machine, and
              splitting them would mean five copies of the 3×5 grid. */}
          {(phase === 'armed' || phase === 'spinning' || phase === 'reroll'
            || phase === 'rowpick' || phase === 'keep') && (
            <>
              <FinaleBoard
                phase={phase}
                board={secretBoard ?? []}
                stars={finaleStarMap}
                initialRow={finaleRow}
                initialDropped={finaleDroppedUids}
                deckChoice={effectiveDeckChoice}
                rebuyCost={finaleRebuy}
                entryClosed={finaleClosed}
                armBlocked={finaleArmBlocked}
                busy={busy}
                onArm={doFinaleArm}
                onSpinDone={doFinaleSpinDone}
                onReroll={doFinaleReroll}
                onSkipReroll={() => setPhase('rowpick')}
                onPickRow={() => setPhase('keep')}
                onBackToRows={() => setPhase('rowpick')}
                onFold={doFinaleFold}
                onCommit={doFinaleCommit}
              />
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* PLAY — one of the three single-sitting games */}
          {phase === 'play' && (
            <>
              <div className="cz-stage-title">
                {resubmitting ? 'Re-pick your cards' : cfg.label}
                {!resubmitting && game === 'five_card_draw' && rerolled ? ' · reroll spent' : ''}
                {!resubmitting && game === 'blackjack' ? ` · ${hand.length}/${cfg.maxDraw} drawn` : ''}
              </div>
              {resubmitting ? (
                <div className="cz-stage-note">
                  Choose which of your dealt cards to commit — drop one you've cooled on, or add one to be
                  bolder. Your gambit stays as it is; you'll re-attach your config after.
                </div>
              ) : (
                // The "up to N" ceiling reads as a quota to new players, so spell out
                // that dropping down to a single card is allowed (Blackjack aside).
                <div className="cz-stage-note">
                  {game === 'blackjack'
                    ? `Commit up to ${cfg.pickMax}. You may drop at most one card — and at ${cfg.maxDraw} you must drop exactly one.`
                    : `Commit up to ${cfg.pickMax} — that's a ceiling, not a quota. Drop as many as you like, down to a single card.`}
                </div>
              )}

              <div className="cz-hand">
                {hand.map(c => {
                  // FCD: a marked card is left out of the commit — rerolled once if
                  // you reroll, otherwise simply dropped. Other games mark to DROP.
                  const marked    = game === 'five_card_draw' && reject.has(c.uid);
                  const kept      = keep.has(c.uid);
                  const dropped   = cfg.subsetSelect && !kept;
                  // A kept card can only be dropped while doing so stays at/above
                  // the keep-floor (Blackjack: at most one discard); a dropped card
                  // can always be picked back up.
                  const canToggle = kept ? keep.size > minKeep : true;
                  const selectable = game === 'five_card_draw'
                    ? true
                    : (game !== 'blackjack' || stood) && canToggle;
                  return (
                    <div
                      key={c.uid}
                      className={`cz-card-slot${marked ? ' rejected' : ''}${dropped ? ' discarding' : ''}`}
                      onClick={() => {
                        if (busy) return;
                        if (game === 'five_card_draw') { setReject(r => toggle(r, c.uid)); return; }
                        if (!selectable) return;
                        setKeep(k => toggle(k, c.uid));
                      }}
                    >
                      {game === 'five_card_draw'
                        ? <span className={`cz-mark ${marked ? 'reject' : 'keep'}`}>{marked ? '✕' : '✓'}</span>
                        : dropped && <span className="cz-mark reject">✕</span>}
                      <CardFace card={c} look="plate" width={HAND_W} />
                      {(game === 'five_card_draw' || (game === 'blackjack' ? stood : true)) && (
                        <div className="cz-card-cap">
                          {game === 'five_card_draw'
                            ? (marked ? (rerolled ? 'dropped' : 'reroll or drop') : 'committed')
                            : dropped ? 'dropped' : selectable ? 'tap to drop' : 'committed'}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* The "best possible" gauge only means something when there is a
                  larger pool to whittle down; Five Card Draw commits all five. */}
              {cfg.subsetSelect && (
                <BlackjackGauge shownCards={committedCards} allCards={hand} deckChoice={effectiveDeckChoice} />
              )}
              <PokerReadout
                cards={committedCards}
                spent={spent}
                deckChoice={effectiveDeckChoice}
                potShare={potShare}
              />

              <div className="cz-actions">
                {resubmitting && (
                  <button className="cz-btn" onClick={() => setPhase('manifest')} disabled={busy}>← Back to config</button>
                )}
                {cfg.reroll && !resubmitting && (
                  <button className="cz-btn" onClick={doReroll} disabled={busy || rerolled || reject.size === 0}>
                    Reroll {reject.size > 0 ? `${reject.size} ` : ''}({cfg.rerollCost}g)
                  </button>
                )}
                {game === 'blackjack' && !stood && !resubmitting && (
                  <>
                    <button className="cz-btn" onClick={doHit} disabled={busy || hand.length >= cfg.maxDraw}>
                      Hit ({hand.length}/{cfg.maxDraw})
                    </button>
                    <button className="cz-btn primary" onClick={() => setStood(true)} disabled={busy}>Stand</button>
                  </>
                )}
                {(resubmitting || !(game === 'blackjack' && !stood)) && (
                  <button className="cz-btn primary" onClick={advanceFromPlay} disabled={busy || !canCommit}>
                    {overPick
                      ? `Drop ${committedCards.length - cfg.pickMax} to commit`
                      : resubmitting
                        ? `Use these ${committedCards.length} ${committedCards.length === 1 ? 'card' : 'cards'} →`
                        : `Commit ${committedCards.length} ${committedCards.length === 1 ? 'game' : 'games'} · ${applyDeckBoost(handStake(committedCards), effectiveDeckChoice)}g`}
                  </button>
                )}
                {!resubmitting && <button className="cz-btn danger" onClick={doFold} disabled={busy}>Fold</button>}
              </div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* HOLDWAIT — Hold 'Em sitting 1 is in; the reveal is a table-wide event */}
          {phase === 'holdwait' && (
            <>
              <div className="cz-stage-title">Hole cards locked</div>
              <div className="cz-stage-note">
                Your two cards are in and your ante has fed the pot. The five shared cards are
                dealt once every seat at this table is filled and locked — come back then to
                play on or fold. Nothing more is owed until you do.
              </div>
              {secretHand && secretHand.length > 0 && (
                <div className="cz-hand">
                  {secretHand.map(c => (
                    <div key={c.uid} className="cz-card-slot">
                      <CardFace card={c} look="plate" width={HAND_W} />
                      <div className="cz-card-cap">your hole card</div>
                    </div>
                  ))}
                </div>
              )}
              <div className="cz-ap-banner"><div className="cz-ap-icon">✦</div></div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* HOLDPLAY — Hold 'Em sitting 2: build the best five, or walk */}
          {phase === 'holdplay' && (
            <>
              <div className="cz-stage-title">
                {rePicking ? 'Change your five' : 'The reveal · build your best five'}
              </div>
              <div className="cz-stage-note">
                {rePicking
                  ? `Your play-on is already paid, so changing your mind is free: pick any ${cfg.pickMax} `
                    + 'of the same seven. Your gambit and your ante are untouched.'
                  : `Your two hole cards and the five shared cards are all in play. Commit up to `
                    + `${cfg.pickMax} — drop as many as you like, down to a single card — and play on for `
                    + `${cfg.playOn}g, or fold and forfeit the ${cfg.ante}g you're in for.`}
              </div>
              <div className="cz-hand">
                {hand.map(c => {
                  // From the persisted hole, NOT `secretHand` — after a play-on the
                  // hand IS the committed five, which would caption every card
                  // (community ones included) as a hole card.
                  const isHole  = !!(secretHole ?? secretHand)?.some(h => h.uid === c.uid);
                  const dropped = !keep.has(c.uid);
                  return (
                    <div
                      key={c.uid}
                      className={`cz-card-slot${dropped ? ' discarding' : ''}`}
                      onClick={() => !busy && setKeep(k => toggle(k, c.uid))}
                    >
                      {dropped && <span className="cz-mark reject">✕</span>}
                      <CardFace card={c} look="plate" width={HAND_W} />
                      <div className="cz-card-cap">
                        {dropped ? 'dropped' : isHole ? 'your hole card' : 'shared'}
                      </div>
                    </div>
                  );
                })}
              </div>
              <BlackjackGauge shownCards={committedCards} allCards={hand} deckChoice={effectiveDeckChoice} />
              {/* On a re-pick the play-on is already in `spent` — adding it again
                  would bill the seat twice in the readout. */}
              <PokerReadout
                cards={committedCards}
                spent={rePicking ? spent : spent + cfg.playOn}
                deckChoice={effectiveDeckChoice}
                potShare={potShare}
              />
              <div className="cz-actions">
                <button className="cz-btn primary" onClick={doPlayOn} disabled={busy || !canCommit}>
                  {overPick
                    ? `Drop ${committedCards.length - cfg.pickMax} to ${rePicking ? 'commit' : 'play on'}`
                    : rePicking
                      ? `Keep these ${committedCards.length} ${committedCards.length === 1 ? 'game' : 'games'} →`
                      : `Play on (${cfg.playOn}g) with ${committedCards.length} ${committedCards.length === 1 ? 'game' : 'games'}`}
                </button>
                {/* No Fold while re-picking: the seat has already paid on, so the
                    escape here is "leave it as it was", not "forfeit the ante". */}
                {rePicking
                  ? <button className="cz-btn" onClick={cancelRePick} disabled={busy}>Cancel</button>
                  : <button className="cz-btn danger" onClick={doHoldemFold} disabled={busy}>Fold</button>}
              </div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* FOLDED */}
          {phase === 'folded' && (
            <>
              <div className="cz-stage-title">You folded</div>
              <div className="cz-stage-note">
                {game === 'holdem'
                  ? "Your ante is forfeit — its share already fed the pot — and your seat at this table is gone. You're free to sit at another table."
                  : 'Your entry is forfeit — its share already fed the pot. You can ante in again for another hand, or give up your seat.'}
              </div>
              <div className="cz-actions">
                {game === 'holdem'
                  ? <button className="cz-btn ghost" onClick={closeTable}>Close table</button>
                  : <button className="cz-btn primary" onClick={() => { setFlash(''); setPhase('ante'); }} disabled={busy}>Try again</button>}
              </div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* GAMBIT */}
          {phase === 'gambit' && (() => {
            // Offer empty but gambit not yet resolved → it's still being drawn
            // from the shared server deck (or a reload is re-fetching it).
            const loadingOffer = offer.length === 0 && !gambitPlayed;
            return (
              <>
                <div className="cz-stage-title">Play a Gambit?</div>
                <div className="cz-stage-note">
                  You locked in {lockedHand.length} games worth {applyDeckBoost(handStake(lockedHand), effectiveDeckChoice)}g.
                  Choose one of these to bend the room's odds for everyone — or play none and lock in.
                </div>
                <div className="cz-gambit-offer">
                  {loadingOffer
                    ? <div className="cz-card-cap">Drawing your gambits from the deck…</div>
                    : offer.map(card => {
                        const selected = gPick === card.defId;
                        return (
                          <div
                            key={card.uid}
                            className={`cz-gambit-pick${selected ? ' selected' : ''}`}
                            onClick={() => !busy && setGPick(sel => sel === card.defId ? null : card.defId)}
                          >
                            <GambitCardFace card={card} width={GAMB_W} />
                            <div className="cz-card-cap">{selected ? 'selected' : 'tap to choose'}</div>
                          </div>
                        );
                      })}
                </div>
                <div className="cz-actions">
                  {showBackToCards && (
                    <button className="cz-btn ghost" onClick={backToCards} disabled={busy}>
                      {canRePick ? '← Change my five' : '← Back to cards'}
                    </button>
                  )}
                  <button className="cz-btn primary" onClick={() => setPhase('manifest')} disabled={busy || loadingOffer}>
                    {loadingOffer ? 'Drawing…' : offer.length === 0 ? 'Continue →' : gPick && pickValid ? 'Play this gambit & continue →' : 'Skip & continue →'}
                  </button>
                </div>
                <div className="cz-flash">{flash}</div>
              </>
            );
          })()}

          {/* MANIFEST — Slot Fill: name the game you'll play for each committed card */}
          {phase === 'manifest' && (
            <>
              {!resubmitting && (
                <div className="sf-steps">
                  {/* The finale has no gambit step (its odds are set by the host),
                      so showing a ticked "Gambit" would claim a step that never
                      happened. Its first step is the row it took. */}
                  <span className="done">✓ {game === 'finale' ? `Row ${finaleRow ?? '—'}` : 'Cards'}</span>
                  <span className="dot" />
                  {game !== 'finale' && <><span className="done">✓ Gambit</span><span className="dot" /></>}
                  <span className="now">Fill your slots</span><span className="dot" />
                  <span>Submit</span>
                </div>
              )}
              <div className="cz-stage-title">{resubmitting ? 'Reopen your slots' : 'Fill your slots'}</div>
              <div className="cz-stage-note">
                {resubmitting
                  ? (canChangeCards
                      ? 'Attach an updated config, re-map games by dragging a row or using the ↑/↓ arrows, or ← Change cards to re-pick which games you commit to. Your gambit is locked in and unchanged.'
                      : 'Attach an updated config, or drag a row (or use the ↑/↓ arrows) to re-map games to cards. Your committed cards and gambit are unchanged.')
                  : "Attach your Archipelago config below — we read each world's game and slot name and map them to your committed cards in order. Drag a row, or use ↑/↓, to line a game up with the right card. Your host reviews every submission."}
              </div>

              {/* Mission Manifest — per-card mapping (display-only, from the config) + YAML attach */}
              <div className="sf-panel">
                <div className="sf-panel-head">
                  <div className="sf-panel-title">Mission Manifest</div>
                  <button type="button" className="sf-help-btn" onClick={() => setShowYamlRules(true)}
                          title="YAML Rules" aria-label="Open YAML Rules">?</button>
                </div>
                <div className="sf-reminder">
                  Remember to <strong>test and generate your YAML</strong> before submitting. It should
                  generate between <strong>50 checks</strong> and <strong>2,000 checks</strong> in total across all {committedCards.length} game{committedCards.length === 1 ? '' : 's'}.
                </div>
                <div className="sf-reminder">
                  Please also check that your games are included in{' '}
                  <a href={DRAGOS_LIST_URL}
                     target="_blank" rel="noopener noreferrer">Drago's List</a>{' '}
                  on the 'Complete List' sheet as ready for Async or Sync before submitting. If they are{' '}
                  <em>not</em> included here, please ping <strong>@Brisbe</strong> in the channel with the game
                  you're wishing to get approved. Games not pre-approved may be initially denied until approval
                  can be finalized.
                </div>
                <div className="sf-manifest">
                  {committedCards.map((c, i) => {
                    const v  = manifest[c.uid];
                    const nm = v?.name?.trim();
                    const gm = v?.game?.trim();
                    return (
                      <div className={`sf-mrow${dragRow === i ? ' dragging' : ''}`
                             + (dropRow === i && dragRow !== null && dragRow !== i
                                 ? (dragRow < i ? ' drop-below' : ' drop-above') : '')}
                           key={c.uid} style={{ '--th': CARD_HUE[c.type] } as React.CSSProperties}
                           draggable={!busy}
                           onDragStart={e => {
                             if (busy) return;
                             e.dataTransfer.effectAllowed = 'move';
                             e.dataTransfer.setData('text/plain', String(i));
                             setDragRow(i);
                           }}
                           onDragOver={e => {
                             if (dragRow === null) return;
                             e.preventDefault();
                             e.dataTransfer.dropEffect = 'move';
                             if (dropRow !== i) setDropRow(i);
                           }}
                           onDrop={e => {
                             e.preventDefault();
                             const from = dragRow ?? Number(e.dataTransfer.getData('text/plain'));
                             if (Number.isFinite(from)) dropManifest(from, i);
                             setDragRow(null); setDropRow(null);
                           }}
                           onDragEnd={() => { setDragRow(null); setDropRow(null); }}>
                        <div className="sf-cat">
                          <span className="sf-suit">{CARD_TYPES[c.type].suit}</span>
                          <span className="sf-cat-txt">
                            <span className="sf-cat-type">{CARD_TYPES[c.type].label}</span>
                            <span className="sf-cat-name">{c.name}</span>
                          </span>
                        </div>
                        <div className="sf-mrow-map">
                          <span className={`sf-mline-slot${nm ? '' : ' empty'}`}>{nm || '(from config)'}</span>
                          <span className="sf-mline-arrow">→</span>
                          <span className={`sf-mline-game${gm ? '' : ' empty'}`}>{gm || 'awaiting config'}</span>
                        </div>
                        <div className="sf-move">
                          <span className="sf-grip" title="Drag to reorder" aria-hidden="true">⠿</span>
                          <div className="sf-movebtns">
                            <button className="sf-movebtn" title="Move up" disabled={busy || i === 0}
                                    onClick={() => moveManifest(i, -1)}>↑</button>
                            <button className="sf-movebtn" title="Move down" disabled={busy || i === committedCards.length - 1}
                                    onClick={() => moveManifest(i, 1)}>↓</button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className={`sf-yaml${yamlDragOver ? ' dragover' : ''}`}
                     onDragEnter={onYamlDragEnter} onDragOver={onYamlDragOver}
                     onDragLeave={onYamlDragLeave} onDrop={onYamlDrop}>
                  <div className="sf-yaml-head">
                    <span className="sf-yaml-lbl">Attach your config (.yaml) {attachRequired
                      ? <span className="req">✳ required</span>
                      : <span className="opt">— optional; keeps your current file</span>}</span>
                    <button type="button" className="cz-btn" onClick={() => yamlInputRef.current?.click()} disabled={busy}>Choose file</button>
                  </div>
                  <div className="sf-yaml-drop">{yamlDragOver ? '⇩ Release to attach this config' : 'or drag your .yaml file into this box'}</div>
                  <input ref={yamlInputRef} type="file" accept=".yaml,.yml,.txt" style={{ display: 'none' }}
                         onChange={e => onPickYaml(e.target.files?.[0] ?? null)} />
                  {yamlInfo && (
                    <div className={`sf-yaml-file${yamlInfo.filled ? '' : ' none'}`}>
                      {yamlInfo.filled
                        ? <>✓ {yamlInfo.name} — filled <b>{yamlInfo.filled}</b> slot{yamlInfo.filled === 1 ? '' : 's'} from {yamlInfo.docs} world{yamlInfo.docs === 1 ? '' : 's'}</>
                        : <>⚠ {yamlInfo.name} — no <code>name</code>/<code>game</code> fields found; check the file.</>}
                    </div>
                  )}
                  {countErr && (
                    <div className="sf-yaml-err">
                      ⛔ {countErr} Attach a config with exactly {committedCards.length} game{committedCards.length === 1 ? '' : 's'}.
                    </div>
                  )}
                  {pbBlock.map((f, i) => (
                    <div className="sf-yaml-err" key={`pbe${i}`}>⛔ {f.world}: {f.message}</div>
                  ))}
                  {bannedBlock.map((f, i) => (
                    <div className="sf-yaml-err" key={`bge${i}`}>⛔ {f.world}: {f.message}</div>
                  ))}
                  {blanketBlock.map((f, i) => (
                    <div className="sf-yaml-err" key={`bte${i}`}>⛔ {f.world}: {f.message}</div>
                  ))}
                  {yamlWarn.map((w, i) => <div className="sf-yaml-warn" key={i}>⚠ {w}</div>)}
                  {pbWarn.map((f, i) => (
                    <div className="sf-yaml-warn" key={`pbw${i}`}>⚠ {f.world}: {f.message}</div>
                  ))}
                  {/* Over-cap settings. Grouped in one box so a file over on two
                      settings across four worlds doesn't bury the rest of the
                      notices, and worded to make clear the submit still goes
                      through — these caps are waived by the host, not enforced. */}
                  {capSummary.length > 0 && (
                    <div className="sf-yaml-cap">
                      <div className="sf-yaml-cap-head">
                        ⚠ Over the YAML settings limits — you can still submit
                      </div>
                      {capSummary.map(s => (
                        <div className="sf-yaml-cap-row" key={s.key}>{s.message}</div>
                      ))}
                      <div className="sf-yaml-cap-foot">
                        If your host has not already approved this, please fix it or say so when you submit —
                        they see these flags on their side too.
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="sf-foot">
                <span className={`sf-ready${canSubmit ? ' go' : ''}`}>
                  {canSubmit ? '✓ ' : ''}<b>{manifestReady}</b>/{committedCards.length} slots ready
                  {attachRequired && !yamlText && <> · <span className="sf-ready-need">config required</span></>}
                  {countErr && <> · <span className="sf-ready-need">wrong game count</span></>}
                  {pbBlock.length > 0 && <> · <span className="sf-ready-need">progression balancing too high</span></>}
                  {bannedBlock.length > 0 && <> · <span className="sf-ready-need">game not allowed</span></>}
                  {blanketBlock.length > 0 && <> · <span className="sf-ready-need">Everything / Everywhere not allowed</span></>}
                </span>
                <div className="sf-foot-acts">
                  {resubmitting ? (
                    <>
                      {canChangeCards && (
                        <button className="cz-btn" disabled={busy}
                          onClick={() => setPhase(game === 'finale' ? 'keep' : 'play')}>
                          ← Change cards
                        </button>
                      )}
                      <button className="cz-btn" disabled={busy} onClick={cancelResubmit}>Cancel</button>
                    </>
                  ) : (
                    <button className="cz-btn" disabled={busy} onClick={() => setPhase(backFromManifest(game))}>← Back</button>
                  )}
                  <button className="cz-btn primary" disabled={busy || !canSubmit} onClick={doSubmit}>
                    {busy ? 'Submitting…' : resubmitting ? 'Resubmit to guildmaster →' : 'Submit to guildmaster →'}
                  </button>
                </div>
              </div>
              <div className="cz-flash">{flash}</div>
            </>
          )}

          {/* LOCKED — waiting for others */}
          {phase === 'locked' && (
            <>
              <div className="cz-stage-title">You're locked in</div>
              {/* The finale has no cohort waiting to fill, and "the mission
                  deploys" is the state machine's word rather than anything a
                  player can act on — it is the host building the room that they
                  are actually waiting for. */}
              <div className="cz-stage-note">
                {isFinale(mission)
                  ? <>Your row is committed. Everyone who entered still has to lock in;
                     your host builds the Archipelago room once the last of them has.</>
                  : <>Your hand is committed. Waiting for the other seats to lock in.
                     Once everyone has played, the mission deploys.</>}
              </div>
              <div className="cz-ap-banner"><div className="cz-ap-icon">✦</div></div>
              {resubmitBlock}
            </>
          )}

          {/* DEPLOYED — reveal */}
          {phase === 'deployed' && (
            <>
              <div className="cz-stage-title">{missionLabel} · Results</div>
              {resubmitBlock}
              {reveal && (
                <div className="cz-roll-banner">
                  <span className={`cz-roll ${reveal.releaseOn ? 'on' : 'off'}`}>
                    Release {reveal.releaseOn ? 'ON' : 'OFF'}
                  </span>
                  <span className={`cz-roll ${reveal.collectOn ? 'on' : 'off'}`}>
                    Collect {reveal.collectOn ? 'ON' : 'OFF'}
                  </span>
                </div>
              )}
              <div className="cz-results">
                {Object.entries(mission.participants ?? {}).map(([id, p]) => (
                  <ResultRow
                    key={id}
                    name={p.playerName}
                    playerId={id}
                    avatarHash={p.avatarHash}
                    nameColor={nameColorValue(nameColors[id])}
                    isMe={id === uid}
                    played={!!p.played}
                    stake={p.goldSwing ?? handStakeFromSlots(p.slots)}
                    gambit={seatGambits[id] ? (GAMBIT_DEFS_BY_ID[seatGambits[id]] ?? null) : null}
                  />
                ))}
              </div>
              <div className="cz-stage-note" style={{ marginTop: '0.5rem' }}>
                {/* No pot share at the finale — its pot is 0 and must stay that way. */}
                {isFinale(mission)
                  ? 'Your gold is credited when the admin marks this mission complete.'
                  : 'Gold payouts (hand reward + pot share) are credited when the admin marks this mission complete.'}
              </div>
              <div className="cz-actions">
                <button className="cz-btn ghost" onClick={closeTable}>Close table</button>
              </div>
            </>
          )}

        </div>
      </div>

      {previewDeck && <DeckPreview choice={previewDeck} onClose={() => setPreviewDeck(null)}
                                  stars={game === 'finale' ? finaleStarMap : undefined} />}
      {showYamlRules && <YamlRulesLightbox onClose={() => setShowYamlRules(false)} limits={yamlLimits} />}
    </div>
  );
}
