import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { useGameState } from '../../contexts/GameStateContext';
import { useIsAdmin, useSeason } from '../../contexts/SeasonContext';
import { useToast } from '../../contexts/ToastContext';
import SettingsPanel from '../SettingsPanel';
import HelpModal from '../HelpModal';
import LoginModal from '../LoginModal';
import PrivacyModal from '../PrivacyModal';
import ProfileLink from '../ProfileLink';
import PhasePanel, { TableSlotsBoard, GameChip, MercWork } from './PhasePanel';
import { seatGames, type SeatGame } from './seatGames';
import { useLastSettled } from './useLastSettled';
import OddsTrio from './OddsTrio';
import { DeckPreview } from '../../casino/DeckPreview';
import { CASINO_GAMES, CASINO_GAME_ORDER, COAT_TABLE_TYPES, COAT_TYPES_REQUIRED, DECK_VARIANTS, DECK_VARIANT_ORDER, deckSizeFor, isFinale, seatSpend, FINALE_GAME, type CasinoGame } from '../../lib/casinoData';
import { FINALE_BASE_GOLD, FINALE_GOLD_PER_STAR, FINALE_MIN_GOLD, FINALE_MAX_GOLD, FINALE_REBUY_GOLD } from '../../lib/finaleStars';
import { CASINO_START_GOLD, NAME_COLORS, nameColorValue } from '../../lib/constants';
import type { CasinoDeckChoice } from '../../types';
import { awaitingRoom, roomGoalProgress, currentMaxSlots, msToNextDecay, missionDisplayLabel, missionClockOrigin, casinoSeatPaid, fmtDayClock, fmtDur, seatTally, finaleEntryClosed, findFinale } from '../../lib/missionLogic';
import { missionClaimCapacity } from '../../lib/gameLogic';
import { claimableCount } from '../../lib/slotHelpers';
import { toRoman } from '../../lib/constants';
import type { GMMission, ActivityEntry, Player, TriState } from '../../types';
import '../../casino/themes.css';
import './landing.css';

// Short relative-time label for the activity feed ("just now", "4m", "2h", "3d").
function fmtAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 45)    return 'just now';
  if (s < 3600)  return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}


// ── View persistence (Lounge cozy / Floor sleek) ─────────────────────────────
const VIEW_KEY = 'rpelago.casino.view';
type View = 'lounge' | 'floor';
function loadView(): View {
  try { const v = localStorage.getItem(VIEW_KEY); if (v === 'lounge' || v === 'floor') return v; } catch { /* ignore */ }
  return 'lounge';
}

const seatHue = (i: number): number => [75, 200, 295, 30, 150, 260, 340, 110][i % 8];

// Seat pips: ALL baseMax seats are drawn, so decay is visible — seats past the
// (decayed) max show as closed, and the last still-open seat pulses when a decay
// step is pending. Mirrors the map's mission pips.
function SeatPips({ m, now }: { m: GMMission; now: number }) {
  const baseMax  = m.baseMax;
  // Display max, not the raw cap — a full table that kept decaying while waiting
  // for its seats to lock in must not draw an occupied seat as closed.
  const tally    = seatTally(m, now);
  const maxSeats = tally.max;
  const seats    = Object.values(m.participants ?? {});
  const filled   = seats.length;
  const played   = seats.filter(p => p.played).length;
  const decaying = !tally.over && msToNextDecay(m, now) != null;

  const pips: ReactNode[] = [];
  for (let i = 0; i < baseMax; i++) {
    if (i >= maxSeats) { pips.push(<span key={i} className="rl-pip closed" />); continue; }
    const last = i === maxSeats - 1;
    const cls  = i < played ? 'rl-pip'
      : i < filled ? 'rl-pip unplayed'
      : `rl-pip empty${decaying && last ? ' decaying' : ''}`;
    pips.push(<span key={i} className={cls} style={{ '--ph': seatHue(i) } as React.CSSProperties} />);
  }
  return <div className="rl-pips">{pips}</div>;
}

/**
 * The finale's entry clock — what SeatPips and DecayNote together are to an
 * ordinary table. A finale is time-limited rather than seat-limited: it has no
 * cap to draw pips against (`baseMax` is 0) and nothing decays, so the deadline
 * is the only thing on its card that moves on its own.
 *
 * Three readings, one per phase. ⚠️ The middle one is the easy mistake: entry
 * closing does NOT deploy the table, so this must not say the finale has started
 * or ended — the seats already in are still choosing a row and attaching configs,
 * and a player reading 'closed' needs to understand it as 'too late to enter',
 * not 'over'. The third covers a half-written finale with no deadline at all,
 * which `finaleEntryClosed` deliberately treats as never closing rather than as
 * closing at once — so the card says so instead of silently reading as open.
 */
function FinaleEntryNote({ m, now }: { m: GMMission; now: number }) {
  const at = m.finaleClosesAt;
  if (at == null) return <span className="rl-decay closed">No closing time set yet</span>;
  // The shared predicate, not a second `now >= at` — it is what the server gate,
  // the cap and the admin panel all read, so the card can never disagree with them.
  if (finaleEntryClosed(m, now)) {
    return <span className="rl-fin-clock closed">Entry closed — the seats already in are locking theirs in</span>;
  }
  const left = at - now;
  return (
    <span className={`rl-fin-clock${left <= 86_400_000 ? ' soon' : ''}`}>
      Entry closes in {fmtDur(left)}
    </span>
  );
}

// One-line decay status: how long until the next seat closes, or how many have.
function DecayNote({ m, now }: { m: GMMission; now: number }) {
  const tally  = seatTally(m, now);
  // Once the cap has slipped under the fill count there is no seat left to close,
  // so the countdown would be a lie — report the table as full instead.
  const next   = tally.over ? null : msToNextDecay(m, now);
  const closed = m.baseMax - tally.max;
  if (tally.over) return <span className="rl-decay closed">Full at {tally.max} — decay closed the rest</span>;
  if (next != null) return <span className="rl-decay">Next seat closes in {fmtDur(next)}</span>;
  if (closed > 0)   return <span className="rl-decay closed">{closed} seat{closed === 1 ? '' : 's'} closed to decay</span>;
  return null;
}

// ── Table card ────────────────────────────────────────────────────────────────
/**
 * Gold a seat needs before sitting down. Play-on counts: a Hold 'Em seat that
 * antes in and then can't cover the second sitting is forced to fold, forfeiting
 * the ante. Reroll is genuinely optional, so it stays out.
 */
function seatBuyIn(game: CasinoGame): number {
  return seatSpend(game, { playedOn: true });
}

interface TableCardProps {
  m: GMMission;
  now: number;
  seatedHere: boolean;
  locked: boolean;
  lockLabel: string;
  /** Gold a seat must have on hand to see the game through — see `seatBuyIn`. */
  buyIn: number;
  canAfford: boolean;
  /**
   * Finale only: this player has already locked a row, so they may never enter
   * again (`mission.finalePlays`, one play each). The server refuses it with
   * `finale-already-played`, and nothing else on the card can tell — the seat is
   * gone, the table is free, and no claim is held — so without this the card
   * offers a button that can only fail.
   */
  spent?: boolean;
  onSit: (m: GMMission) => void;
}

function TableCard({ m, now, seatedHere, locked, lockLabel, buyIn, canAfford, spent, onSit }: TableCardProps) {
  const game    = (m.casinoGame ?? 'five_card_draw') as CasinoGame;
  const cfg     = CASINO_GAMES[game];
  const finale  = isFinale(m);
  // `full` gates the seat button and must use the real cap; everything shown to
  // the player reads off the tally, which can't fall below the seats already taken.
  const tally   = seatTally(m, now);
  const seats   = Object.values(m.participants ?? {});
  const filled  = seats.length;
  const played  = seats.filter(p => p.played).length;
  // Needs NO finale arm, which is the point of closing the cap rather than
  // deploying: `currentMaxSlots` is Infinity while entry is open (never full) and
  // the seated count once it closes (always full). Only the WORDING forks below,
  // exactly as `enlistInMission`'s refusal does.
  const full    = filled >= currentMaxSlots(m, now);
  const ante    = cfg.ante;

  // The finale is free and borrows no claim, so neither the gold gate nor the
  // all-claims-in-use lock can shut it (the caller already forces `locked` false).
  // The deadline and one-play-each are the only two things that can.
  const takeable = finale ? !full && !spent : !locked && !full && canAfford;

  return (
    <div className={`rl-tcard${seatedHere ? ' seated-here' : ''}${locked && !seatedHere ? ' locked' : ''}`}>
      {/* No family tag: the title already names the game. */}
      <div className="rl-tcard-felt">
        <div className="rl-tcard-name">
          {cfg.label}
          {finale
            // The finale has NO POT and must never grow one (a nonzero pot switches
            // the whole weighted split back on — see `freshFinaleTable`), so the
            // figure every other card leads with would read a flat 0g. What a player
            // is actually choosing between is a board's worth, so print that instead.
            ? <span className="rl-pot">
                <span className="n">{FINALE_BASE_GOLD}</span>
                <span className="u">g + {FINALE_GOLD_PER_STAR}g a ★</span>
                <span className="s">{FINALE_MIN_GOLD}–{FINALE_MAX_GOLD}g a board</span>
              </span>
            : <span className="rl-pot">
                <span className="n">{m.pot ?? 0}</span><span className="u">g pot</span>
                {/* What one seat can expect: the pot split across the seats still in. */}
                <span className="s">≈{Math.floor((m.pot ?? 0) / Math.max(1, tally.max))}g ea</span>
              </span>}
        </div>
        {/* Status pill sits on the cohort line, matching the live cards. */}
        <div className="rl-tcard-room rl-room-status">
          {/* It runs once, so it has no cohort number to show — "Cohort I" implies
              a second one is coming. Same reasoning as `sit`'s flash label. */}
          <span>{finale ? 'The season closer · free · once · no claim' : `Cohort ${toRoman(m.series)}`}</span>
          {seatedHere
            ? <span className="rl-badge seated">Your seat</span>
            : full
              // "Table full" is a lie about a table with no seat cap, and the one
              // that would mislead most: it reads as "someone beat you to it".
              ? <span className="rl-badge open">{finale ? 'Entry closed' : 'Table full'}</span>
              : <span className="rl-badge ready">{finale ? 'Open to everyone' : 'Taking seats'}</span>}
        </div>
      </div>
      <div className="rl-tcard-body">
        {/* No cap ⇒ no pips (`baseMax` is 0, so SeatPips would draw an empty rail)
            and nothing to decay. The deadline takes both their places. */}
        {finale
          ? <FinaleEntryNote m={m} now={now} />
          : <><SeatPips m={m} now={now} /><DecayNote m={m} now={now} /></>}
        {/* The finale's Release and Collect are the host's FINAL PICK, not odds to
            roll (D1), so it shows the decided flags the in-progress cards show.
            `casinoStats` holds them as 100/0 purely so the roll would reproduce the
            pick if it ever ran — rendering that through OddsTrio would advertise a
            100% chance of something already certain. */}
        {finale
          ? <RollFlags m={m} />
          : m.casinoStats && <OddsTrio stats={m.casinoStats} open={m.casinoOpenStats} />}
        <div className="rl-tcard-stats">
          {/* `tally.label` is already "N seated" for a finale, which would read as
              "Entered: 7 seated" — so the number alone under its own heading. */}
          <div className="rl-mini" title={tally.title}><span className="rl-mini-lbl">{finale ? 'Entered' : 'Seats'}</span><span className="rl-mini-val">{finale ? filled : tally.label}</span></div>
          <div className="rl-mini"><span className="rl-mini-lbl">Played</span><span className="rl-mini-val">{played}</span></div>
          <div className="rl-mini"><span className="rl-mini-lbl">{finale ? 'Entry' : 'Ante'}</span><span className="rl-mini-val gold">{finale ? 'Free' : `${ante}g`}</span></div>
        </div>
        {/* `casinoEntryCosts` already states the finale's rebuy here, which is how
            it reaches the player BEFORE they open the table. A zero reads as Free
            rather than "0g" — nothing else in the rotation has a free cost line. */}
        <div className="rl-entry">
          {(m.entryCosts ?? []).map((c, i) => <span key={i}>{c.label} <b>{c.gold === 0 ? 'Free' : `${c.gold}g`}</b></span>)}
        </div>
        {finale && (
          // The inverse star scale is the one mechanic nobody guesses, so it is said
          // out loud on every surface that offers the table (plan §2) — here, in the
          // Games modal, and in the help section.
          <p className="rl-fin-note">
            It costs you <b>no claim</b>, so enter however many tables you are already holding.
            Pull the arm for a 3×5 board, take <b>one row</b>, and keep as many of its five cards
            as you are willing to play. Each card is worth 1–5 ★ set <b>inverse</b> to how often
            the season picked it, so the games fewer people chose pay the most. Fold the board and a
            fresh one costs {FINALE_REBUY_GOLD}g.
          </p>
        )}
        <div className="rl-tcard-foot rl-foot-end">
          {seatedHere
            ? <span className="rl-time">You're seated here</span>
            : finale
              ? (spent
                  // One play each, and it is spent. A disabled button would invite
                  // a retry; say what happened instead.
                  ? <span className="rl-time">You've played the finale</span>
                  : <button className="rl-btn primary" disabled={!takeable} onClick={() => onSit(m)}
                      title={full ? 'Entry to the finale has closed' : undefined}>
                      {full ? 'Entry closed' : 'Enter the finale'}
                    </button>)
              : <button className="rl-btn primary" disabled={!takeable} onClick={() => onSit(m)}
                  title={locked ? lockLabel : !canAfford ? `Need ${buyIn}g to play this table through` : full ? 'Table full' : undefined}>
                  {locked ? lockLabel : !canAfford ? 'Not enough gold' : 'Take a seat'}
                </button>}
        </div>
      </div>
    </div>
  );
}

// ── In-progress table card ─────────────────────────────────────────────────────
// A read-only companion to TableCard for tables that have already deployed. Where
// TableCard sells an open seat, this one just reports how the room is doing — its
// slots-goaled meter mirrors the Board view's Completion, so a forming-table grid
// and a live-table grid read as one shelf.


// Once a table deploys, Release/Collect have actually ROLLED — so an in-progress
// card shows the resolved On/Off outcome, not the pre-deploy % chance the forming
// cards advertise. Hint stays a cost %, mirroring the Board view's Telemetry.
const rollFlag = (t: TriState): { txt: string; cls: string } =>
  t === 'on' ? { txt: 'On', cls: 'on' } : t === 'off' ? { txt: 'Off', cls: 'off' } : { txt: 'to roll', cls: 'pending' };

function RollFlags({ m }: { m: GMMission }) {
  const rel = rollFlag(m.release);
  const col = rollFlag(m.collect);
  return (
    <div className="rl-odds">
      <div className="rl-odd" style={{ '--oh': 200 } as React.CSSProperties}>
        <span className="rl-odd-lbl">Release</span>
        <span className={`mp-roll ${rel.cls}`}>{rel.txt}</span>
      </div>
      <div className="rl-odd" style={{ '--oh': 295 } as React.CSSProperties}>
        <span className="rl-odd-lbl">Collect</span>
        <span className={`mp-roll ${col.cls}`}>{col.txt}</span>
      </div>
      <div className="rl-odd" style={{ '--oh': 30 } as React.CSSProperties}>
        <span className="rl-odd-lbl">Hint</span>
        <span className="rl-odd-val">{m.hint}<small>%</small></span>
      </div>
    </div>
  );
}

// Elapsed matches the Board view: from the room link going up, not from deploy.
// Shared with the live-table sort so the cards descend in the order of the number
// each one prints. Undefined while a table is still awaiting its room.
const liveClockFrom = (m: GMMission): number | undefined => m.linkedAt ?? (m.link ? m.deployedAt : undefined);

function ProgressCard({ m, now, onOpen }: { m: GMMission; now: number; onOpen: (m: GMMission) => void }) {
  const game  = (m.casinoGame ?? 'five_card_draw') as CasinoGame;
  const cfg   = CASINO_GAMES[game];
  // ⚠️ The read-only twin of `TableCard`, and it needs the SAME finale forks — it
  // went in without them and rendered `0g pot` and `Cohort I` on the season closer,
  // both of which every other finale surface is careful never to say. A card that
  // only appears once the table is live is easy to miss while building one that is
  // all about sitting down.
  const finale = isFinale(m);
  const seats = Object.values(m.participants ?? {}).length;
  const { goaled, total } = roomGoalProgress(m);
  const pct  = total ? Math.round((goaled / total) * 100) : 0;
  const done = total > 0 && goaled === total;
  // Slots a player vacated. Anyone can take one over for free, so it's the single
  // most actionable thing on this card — it earns a badge of its own.
  const open = claimableCount(m);
  const clockFrom = liveClockFrom(m);
  const elapsed   = clockFrom ? fmtDayClock((now - clockFrom) / 1000) : '—';
  // Deployed but no room yet — not "live", and its progress meter is a certain zero.
  const pending   = awaitingRoom(m);

  return (
    <div className={`rl-tcard rl-tcard-live${pending ? ' rl-tcard-pending' : ''}`} role="button" tabIndex={0}
         title="View this table's slots"
         onClick={() => onOpen(m)}
         onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(m); } }}>
      {/* No family tag here: the card's title is the game, so "Blackjack" over
          "Blackjack" is the same word twice. The status pill rides the cohort
          line instead of the foot — it says exactly what "· live" used to. */}
      <div className="rl-tcard-felt">
        <div className="rl-tcard-name">
          {cfg.label}
          {/* No pot, and it must stay that way — a nonzero one switches the whole
              weighted split back on (see `freshFinaleTable`), so `0g pot` is not just
              uninformative, it advertises the thing that must not happen. Print what
              a board is worth instead, exactly as the entry card does. */}
          {finale
            ? <span className="rl-pot">
                <span className="n">{FINALE_BASE_GOLD}</span>
                <span className="u">g + {FINALE_GOLD_PER_STAR}g a ★</span>
                <span className="s">{FINALE_MIN_GOLD}–{FINALE_MAX_GOLD}g a board</span>
              </span>
            : <span className="rl-pot"><span className="n">{m.pot ?? 0}</span><span className="u">g pot</span></span>}
        </div>
        <div className="rl-tcard-room rl-room-status">
          {/* "Cohort I" promises a second one. Same reasoning as `missionDisplayLabel`
              and its server mirror. */}
          <span>{finale ? 'The season closer' : `Cohort ${toRoman(m.series)}`}</span>
          {pending
            ? <span className="rl-badge pending">Awaiting room</span>
            : <span className="rl-badge live"><span className="rl-live-dot" />In progress</span>}
        </div>
      </div>
      <div className="rl-tcard-body">
        {pending ? (
          <div className="rl-pending-mini">
            <span className="rl-pending-icon">⏳</span>
            {/* The finale closed its entry rather than filling up, so "seats are
                locked in" describes the wrong event — nobody was racing for a seat. */}
            <span>{finale
              ? 'Entry has closed and every seat locked in. Waiting on the host to build the room.'
              : 'Seats are locked in. Waiting on the host to generate this table.'}</span>
          </div>
        ) : (
          <div className="mp-complete-wrap">
            <div className="mp-complete">
              <span className="big">{goaled}</span><span className="of">/ {total}</span>
              <span className="lab">slots goaled · {pct}%</span>
            </div>
            <div className={`mp-meter${done ? ' done' : ''}`}><div className="mp-meter-fill" style={{ width: `${pct}%` }} /></div>
          </div>
        )}
        <RollFlags m={m} />
        <div className="rl-tcard-stats">
          <div className="rl-mini"><span className="rl-mini-lbl">Seats</span><span className="rl-mini-val">{seats}</span></div>
          <div className="rl-mini"><span className="rl-mini-lbl">Elapsed</span><span className="rl-mini-val">{elapsed}</span></div>
        </div>
        <div className="rl-tcard-foot">
          {open > 0 && (
            <span className="rl-badge open-slots" title="A seat was vacated here — you can take over the slot for free">
              ⚐ {open} open slot{open === 1 ? '' : 's'}
            </span>
          )}
          <span className="rl-tcard-view">View slots →</span>
        </div>
      </div>
    </div>
  );
}

// ── Nav modals (compact, real data) ───────────────────────────────────────────
function Modal({ title, tag, onClose, children, wide }: { title: string; tag: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="rl-overlay" onClick={onClose}>
      <div className={`rl-modal${wide ? ' rl-modal-wide' : ''}`} onClick={e => e.stopPropagation()}>
        <button className="rl-modal-close" onClick={onClose} aria-label="Close">✕</button>
        <div className="rl-modal-name">{title}</div>
        <div className="rl-modal-tag">{tag}</div>
        {children}
      </div>
    </div>
  );
}

/**
 * Tonight's tables. Iterates CASINO_GAME_ORDER — the ROTATION — plus the finale,
 * and only when the host has actually opened it.
 *
 * ⚠️ The finale is deliberately NOT in the rotation, and must not be added to it
 * to get it listed here (that array drives respawn, the series counters and
 * `minCasinoAnte`). This modal answers *what can I sit down at tonight*, so a
 * permanent entry would advertise a one-off table in every season, including
 * seasons where it does not exist — hence the flag rather than a longer array.
 */
function GamesModal({ finale, onClose }: { finale: boolean; onClose: () => void }) {
  // Same deck preview the table offers, brought to the landing so a player can see
  // exactly what's in each deck before ever sitting down. Rendered as a sibling of
  // the Modal so its lightbox (z-index 120) stacks above this modal's overlay.
  const [previewDeck, setPreviewDeck] = useState<CasinoDeckChoice | null>(null);
  return (
    <>
      <Modal title="The Games" tag="Tonight's Tables" onClose={onClose}>
        {[...CASINO_GAME_ORDER, ...(finale ? [FINALE_GAME] : [])].map(g => {
          const c   = CASINO_GAMES[g];
          const fin = g === FINALE_GAME;
          // The finale's ante/reroll/play-on are all 0, so the generic line would
          // read "0g ante" — true and useless. Its one charge is the fold rebuy.
          const cost = fin
            ? `Free · ${FINALE_REBUY_GOLD}g rebuy after a fold`
            : [`${c.ante}g ante`, c.reroll ? `${c.rerollCost}g reroll` : '', c.playOn ? `${c.playOn}g play-on` : '']
              .filter(Boolean).join(' · ');
          return (
            <div key={g} style={{ borderTop: '1px solid var(--border)', padding: '0.7rem 0' }}>
              <div className="rl-spread" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span className="rl-mini-val gold">{c.label}</span>
                <span className="rl-mini-val">{cost}</span>
              </div>
              <div className="rl-muted">
                {fin
                  ? <>Take <b>one row</b> of five from a 3×5 board and keep the cards you will play. Each pays {FINALE_GOLD_PER_STAR}g a ★ over a {FINALE_BASE_GOLD}g base, and a card's ★ run <b>inverse</b> to how often the season picked it.</>
                  : <>Commit up to {c.pickMax} cards{c.sittings === 2 ? ' · two sittings (hole cards, then community reveal)' : ''}.</>}
              </div>
            </div>
          );
        })}

        <div className="rl-modal-subhead" style={{ marginTop: '1.1rem' }}>The Decks</div>
        <p className="rl-muted" style={{ margin: '0 0 0.2rem' }}>
          Every table is dealt from one of these decks — you pick yours when you sit down. Preview what's in each.
        </p>
        {DECK_VARIANT_ORDER.map(key => {
          const v = DECK_VARIANTS[key];
          return (
            <div key={key} style={{ borderTop: '1px solid var(--border)', padding: '0.7rem 0' }}>
              <div className="rl-spread" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.6rem' }}>
                <span className="rl-mini-val gold">{v.label}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.7rem' }}>
                  <span className="rl-mini-val">{deckSizeFor(key)} / {deckSizeFor('purist')} cards</span>
                  <button className="rl-btn" onClick={() => setPreviewDeck(key)}>Preview</button>
                </div>
              </div>
              <div className="rl-muted">{v.blurb}</div>
            </div>
          );
        })}
      </Modal>
      {previewDeck && <DeckPreview choice={previewDeck} onClose={() => setPreviewDeck(null)} />}
    </>
  );
}

interface ProfileStats { gold: number; net: number; tablesPlayed: number; biggestWin: number; history: HistoryRow[]; }

// One settled table the player sat at — the casino answer to the map profile's
// per-challenge history. There is no `completedChallenges` record to read here:
// a casino-only season pays in gold, so `completeMission` skips the whole XP block
// that writes those entries (see db.ts). The history is therefore derived from
// `missionsHistory`, which the shell already holds.
interface HistoryRow {
  id:      string;
  label:   string;
  /**
   * When the table STARTED — `missionClockOrigin`, the same instant the mission
   * card's Elapsed clock counts from. Deliberately not the settle date: only
   * tables archived since `completedAt` was added carry one, so dating by the end
   * would silently mix real end dates with start-date fallbacks for every older
   * row. A start date is available on every row that has ever existed.
   */
  at:      number;
  casino:  boolean;
  /** False for a pure claimant — they took over a live slot without ever playing a hand. */
  played:  boolean;
  hand:    number;
  pot:     number;
  entries: number;
  net:     number;
  games:   SeatGame[];
}

const fmtDate = (ts: number) =>
  new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

function HistoryList({ rows }: { rows: HistoryRow[] }) {
  if (rows.length === 0) {
    return <p className="rl-muted" style={{ margin: 0 }}>You haven't seen a table through to settlement yet.</p>;
  }
  return (
    <div className="rl-hist">
      {rows.map(r => (
        <div key={r.id} className="rl-hist-row">
          <div className="rl-hist-head">
            <span className="rl-hist-title">{r.label}</span>
            {r.casino && r.played && (
              <span className={`st-net ${r.net > 0 ? 'pos' : r.net < 0 ? 'neg' : 'even'}`}>
                {r.net > 0 ? `+${r.net}` : r.net < 0 ? `−${Math.abs(r.net)}` : '±0'}<small>g</small>
              </span>
            )}
            {/* A pure claimant took over a live slot without ever anteing, so there
                is no hand, no pot share and nothing to net out — say why the row
                has no money on it rather than printing a misleading ±0. */}
            {r.casino && !r.played && <span className="rl-hist-tag">Claimed slot</span>}
          </div>
          <div className="rl-hist-sub">
            <span>{fmtDate(r.at)}</span>
            {r.casino && r.played && (
              <span className="rl-hist-break">
                Hand {r.hand}g <span className="rl-hist-dot">·</span> Pot +{r.pot}g <span className="rl-hist-dot">·</span> Entries −{r.entries}g
              </span>
            )}
          </div>
          {r.games.length > 0 && (
            <div className="rl-hist-chips">{r.games.map((g, i) => <GameChip key={i} g={g} />)}</div>
          )}
        </div>
      ))}
    </div>
  );
}

function ProfStat({ label, value, tone }: { label: string; value: ReactNode; tone?: 'pos' | 'neg' }) {
  return (
    <div className={`rl-prof-stat${tone ? ` rl-prof-stat--${tone}` : ''}`}>
      <div className="rl-mini-lbl">{label}</div>
      <div className="rl-prof-statval" style={tone ? { color: `var(--${tone})` } : undefined}>{value}</div>
    </div>
  );
}

function ProfileModal({ name, uid, player, stats, onSetColor, onSignOut, onClose }: {
  name: string; uid: string; player: Player | undefined; stats: ProfileStats;
  onSetColor: (colorId: string | null) => void; onSignOut: () => void; onClose: () => void;
}) {
  const { gold, net, tablesPlayed, biggestWin, history } = stats;
  const hasCoat  = (player?.inventory?.['coat_of_many_colors'] ?? 0) > 0;
  const done     = player?.casinoGamesCompleted ?? {};
  // Counted over COAT_TABLE_TYPES (the rotation plus the finale), not the
  // rotation — the finale is a route to the Coat like any other table type.
  const doneCount = COAT_TABLE_TYPES.filter(g => done[g]).length;

  return (
    <Modal title={name || 'Your Profile'} tag="At the Casino" onClose={onClose}>
      <div className="rl-prof-namerow">
        <span className="rl-prof-name" style={{ color: nameColorValue(player?.nameColor) }}>
          {(name || 'Player').toUpperCase()}
        </span>
        <ProfileLink uid={uid} />
      </div>

      <div className="rl-prof-grid">
        <ProfStat label="Gold on hand" value={<>{gold}<small>g</small></>} />
        <ProfStat label="This season" tone={net >= 0 ? 'pos' : 'neg'}
              value={<>{net >= 0 ? '+' : '−'}{Math.abs(net)}<small>g</small></>} />
        <ProfStat label="Tables played" value={tablesPlayed} />
        <ProfStat label="Biggest win" tone={biggestWin > 0 ? 'pos' : undefined}
              value={biggestWin > 0 ? <>+{biggestWin}<small>g</small></> : '—'} />
      </div>

      <div className="rl-prof-sec">
        <div className="rl-prof-sec-head">Name Color</div>
        {hasCoat ? (
          <div className="rl-prof-swatches">
            {NAME_COLORS.map(nc => (
              <button key={nc.id} title={nc.label} style={{ backgroundColor: nc.value }}
                className={`rl-prof-swatch${(player?.nameColor ?? 'default') === nc.id ? ' on' : ''}`}
                onClick={() => onSetColor(nc.id === 'default' ? null : nc.id)} />
            ))}
          </div>
        ) : (
          <div className="rl-prof-coat">
            <p className="rl-muted" style={{ margin: 0 }}>
              Complete a table of <b>any {COAT_TYPES_REQUIRED} of the {COAT_TABLE_TYPES.length} table types</b> to earn
              the <b>Coat of Many Colors</b> and unlock name colors.
            </p>
            <div className="rl-prof-coatprog">
              {/* One pip per TYPE — five of them — against a requirement of four, so
                  a player can see they have a spare route. The count is clamped
                  because a player who plays all five would otherwise read 5/4. */}
              {COAT_TABLE_TYPES.map(g => (
                <span key={g} className={`rl-prof-coatpip${done[g] ? ' on' : ''}`} title={CASINO_GAMES[g].label}>
                  {done[g] ? '✓' : '·'}
                </span>
              ))}
              <span className="rl-mini-lbl" style={{ marginLeft: '0.4rem' }}>
                {Math.min(doneCount, COAT_TYPES_REQUIRED)}/{COAT_TYPES_REQUIRED}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className="rl-prof-sec">
        <div className="rl-prof-sec-head">
          Your Nights at the Tables
          {history.length > 0 && <span className="rl-hist-count">{history.length}</span>}
        </div>
        <HistoryList rows={history} />
      </div>

      <button className="rl-btn rl-full" style={{ marginTop: '1.1rem' }} onClick={onSignOut}>
        Sign Out
      </button>
    </Modal>
  );
}

function FeedModal({ entries, now, onClose }: { entries: ActivityEntry[]; now: number; onClose: () => void }) {
  const sorted = [...entries].sort((a, b) => b.timestamp - a.timestamp);
  return (
    <Modal title="The Floor Report" tag="Recent Happenings" onClose={onClose}>
      {sorted.length === 0
        ? <p className="rl-muted">Nothing has stirred at the tables yet.</p>
        : <div className="rl-feed">
            {sorted.map(e => (
              <div key={e.id} className="rl-feed-row">
                <span className="rl-feed-ico">{e.icon || '•'}</span>
                <span className="rl-feed-msg">{e.message}</span>
                <span className="rl-feed-time">{fmtAgo(e.timestamp, now)}</span>
              </div>
            ))}
          </div>}
    </Modal>
  );
}

// ── The landing shell ─────────────────────────────────────────────────────────
//
// Serves two seasons' worth of duty:
//
//  • a CASINO season, where it IS the app (App renders it in place of the map); and
//  • the Casino DISTRICT of a map season (S2, map plan §1.9), where `onBack`
//    returns the player to the board.
//
// Decision 18 says the district "swaps the landing view" — so App returns this
// component EARLY, above its own Header / PlayerHUD / SettingsPanel, rather than
// embedding a panel inside the map page. That is not a stylistic preference:
//
//  1. This is a full-page shell. It owns a brand bar, a gold readout, the view
//     toggle, SettingsPanel, the ⚙ ADMIN link and the Help / Login / Privacy
//     modals — every one of which the map page also renders. Nested, they double.
//  2. The casino palette is coupled to `body`. Every theme block in themes.css is
//     `body.casino-scope.theme-*`, and SettingsPanel puts `theme-*` on body too, so
//     both classes must sit on the SAME element. Scoping the tokens to a wrapper
//     div would mean rewriting all 19 selectors — the live casino's whole palette —
//     and the alternative, setting body.casino-scope under the map's header, repaints
//     that header in felt tones.
//
// So the plan's `CasinoLanding` extraction was dropped. There is nothing to extract
// once the district owns the page: the difference is this one prop.
interface Props {
  /** Supplied only by the map-season district; absent when this is the whole app. */
  onBack?: () => void;
}

export default function CasinoShell({ onBack }: Props = {}) {
  const { user, signOut } = useAuth();
  const { gameState, enlistInMission, standDownFromMission, setNameColor, activityLog } = useGameState();
  const { addToast } = useToast();
  const isAdmin = useIsAdmin();
  const { season } = useSeason();
  // `onBack` is the district tell, and the only thing that varies with it is chrome:
  // the back control, the brand kick, and which help sections apply.
  const inDistrict = !!onBack;
  const [view, setView] = useState<View>(loadView);
  const [modal, setModal] = useState<null | 'profile' | 'games' | 'feed'>(null);
  // In-progress table whose slot overview is open, held by id so the modal tracks
  // the table's live status as seats goal out.
  const [slotsId, setSlotsId] = useState<string | null>(null);
  const [helpOpen, setHelpOpen]       = useState(false);
  const [loginOpen, setLoginOpen]     = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(() => window.location.hash === '#privacy');
  const [now, setNow] = useState(() => Date.now());
  const [sitFlash, setSitFlash] = useState<string | null>(null);

  // Aggregate admin-attention count for the ⚙ ADMIN badge, mirroring the tab
  // badges in AdminDashboard (challenges + all missions, casino or not).
  const adminWarnCount = isAdmin && gameState ? (() => {
    const tileWarn = Object.values(gameState.tiles ?? {}).filter(tile => {
      const advCount = Object.keys(tile.adventurers ?? {}).length;
      if (tile.state === 'available') return tile.required > 0 && advCount >= tile.required;
      if (tile.state === 'inprogress') {
        if (!tile.link) return true;
        const advs = Object.values(tile.adventurers ?? {});
        return advs.length > 0 && advs.every(adv => {
          const slots = adv.slots ?? [];
          return slots.length > 0 && slots.every(s => s.status === 'Done' || s.status === 'Goaled');
        });
      }
      return false;
    }).length;
    const missionWarn = Object.values(gameState.missions ?? {}).filter(m => {
      if (m.state === 'complete') return false;
      const filled = Object.keys(m.participants ?? {}).length;
      const max = currentMaxSlots(m, now);
      if (m.state === 'forming') return filled > 0 && max > 0 && filled >= max;
      if (m.state === 'inprogress') {
        if (!m.link) return true;
        const parts = Object.values(m.participants ?? {});
        return parts.length > 0 && parts.every(p => {
          const slots = p.slots ?? [];
          return slots.length > 0 && slots.every(s => s.status === 'Done' || s.status === 'Goaled');
        });
      }
      return false;
    }).length;
    return tileWarn + missionWarn;
  })() : 0;

  // The casino token layer (casino/themes.css) is scoped to `.casino-scope` so it
  // never repaints the map's themes. Apply it — and the player's saved theme — for
  // the duration of the casino landing, then release it on unmount.
  //
  // useLayoutEffect, not useEffect: this must land BEFORE paint, or the first
  // frame renders with every casino token (--felt, --panel, …) undefined.
  // (Theme selection itself is owned by the shared SettingsPanel below.)
  useLayoutEffect(() => {
    document.body.classList.add('casino-scope');
    return () => { document.body.classList.remove('casino-scope'); };
  }, []);

  // Keep decay-derived seat counts/timers fresh.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const setViewPersisted = (v: View) => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ } };

  const me   = user && gameState ? gameState.players[user.id] : undefined;
  const gold = me?.gold ?? 0;
  const net  = gold - CASINO_START_GOLD;
  // Pooled claims: the set of missions holding one of the player's claims (still
  // being set up or not yet finished). A settling table — slots done, claim
  // auto-released — is absent here even though the player still holds the seat.
  const heldClaimCount = Object.keys(me?.activeMissions ?? {}).length;
  const claimCapacity  = me ? missionClaimCapacity(me) : 1;

  // Lifetime casino record, computed from settled tables (the profile-site
  // counters live in a separate `profiles/` tree this shell can't read). A seat
  // only reaches missionsHistory with `played` set if it saw the hand through —
  // folds are removed at fold — so this matches `handsPlayed`'s predicate.
  const profileStats = useMemo<ProfileStats>(() => {
    const uid = user?.id;
    let tablesPlayed = 0, biggestWin = 0;
    const history: HistoryRow[] = [];
    if (uid) {
      for (const m of Object.values(gameState?.missionsHistory ?? {})) {
        const seat = m.participants?.[uid];
        if (!seat) continue;
        const casino = m.type === 'casino';
        // A pure claimant is a participant who never played a hand, so they earn a
        // history row (they saw a slot through) but no money line and no counter —
        // `tablesPlayed` / `biggestWin` stay keyed on `played`, as before.
        const played  = casino && seat.played === true;
        const hand    = seat.goldSwing ?? 0;
        const pot     = seat.potShare  ?? 0;
        const entries = casinoSeatPaid(m, uid);
        history.push({
          id:     m.id,
          label:  missionDisplayLabel(m),
          at:     missionClockOrigin(m) ?? m.createdAt,
          casino, played, hand, pot, entries,
          // `net` is stamped at settle; the fallback keeps pre-stamp tables readable
          // (the same one the Ledger uses).
          net:    seat.net ?? hand + pot - entries,
          games:  seatGames(seat),
        });
        if (!played) continue;
        tablesPlayed++;
        biggestWin = Math.max(biggestWin, seat.net ?? 0);
      }
      history.sort((a, b) => b.at - a.at);
    }
    return { gold, net, tablesPlayed, biggestWin, history };
  }, [gameState?.missionsHistory, user?.id, gold, net]);

  const tables = useMemo(() => {
    const all = Object.values(gameState?.missions ?? {});
    return all
      .filter(m => m.type === 'casino' && m.state === 'forming')
      // The finale leads. It is the season's closer, it runs once, and entry is
      // time-limited — so burying it alphabetically mid-list (between Blackjack
      // and Five Card Draw, as it happens) is the one ordering that loses it.
      .sort((a, b) =>
        (Number(isFinale(b)) - Number(isFinale(a)))
        || (a.casinoGame ?? '').localeCompare(b.casinoGame ?? '')
        || a.series - b.series);
  }, [gameState?.missions]);

  // Every table the player holds a seat at right now — pooled claims mean this can
  // be several at once. Each gets its own phase panel, and the player keeps seeing
  // every table until it completes. Order: the tables whose claim is still HELD
  // (active — being set up, or slots not yet done) sit above the FREED ones
  // (finished-your-part, settling), then forming first, then by game/series.
  const myTables = useMemo(() => {
    const uid = user?.id;
    if (!uid) return [] as GMMission[];
    const held = (m: GMMission) => !!me?.activeMissions?.[m.id];
    return Object.values(gameState?.missions ?? {})
      .filter(m => m.type === 'casino' && (m.state === 'forming' || m.state === 'inprogress') && !!m.participants?.[uid])
      .sort((a, b) =>
        (Number(held(b)) - Number(held(a)))
        || (a.state === b.state ? 0 : a.state === 'forming' ? -1 : 1)
        || (a.casinoGame ?? '').localeCompare(b.casinoGame ?? '')
        || a.series - b.series);
  }, [gameState?.missions, me?.activeMissions, user?.id]);
  const myTableIds = useMemo(() => new Set(myTables.map(m => m.id)), [myTables]);

  // Live tables where the player is MERCING a slot. They hold no seat for it, so
  // these never appear in myTables; MercWork lists the slots themselves.
  const mercTables = useMemo(() => {
    const uid = user?.id;
    if (!uid) return [] as GMMission[];
    return Object.values(gameState?.missions ?? {})
      .filter(m => m.type === 'casino' && m.state === 'inprogress'
        && Object.values(m.participants ?? {}).some(p => (p.slots ?? []).some(s => s?.merc?.playerId === uid)));
  }, [gameState?.missions, user?.id]);

  // Deployed tables the player holds NO seat at. Shown as read-only progress cards
  // so the floor's live rooms are visible alongside the ones still taking seats.
  const liveTables = useMemo(() => {
    const all = Object.values(gameState?.missions ?? {});
    return all
      .filter(m => m.type === 'casino' && m.state === 'inprogress' && !myTableIds.has(m.id))
      // Longest-running room first — the oldest clock origin. A table still
      // awaiting its room has no elapsed at all, so it sorts to the end.
      .sort((a, b) =>
        ((liveClockFrom(a) ?? Infinity) - (liveClockFrom(b) ?? Infinity))
        || (a.casinoGame ?? '').localeCompare(b.casinoGame ?? '')
        || a.series - b.series);
  }, [gameState?.missions, myTableIds]);

  // Vacated slots across every live table, seated or not — a free seat at a room
  // that's already running is worth calling out at the section head, not just on
  // whichever card happens to hold it.
  const openSlotCount = useMemo(
    () => [...myTables, ...liveTables].reduce((n, m) => n + claimableCount(m), 0),
    [myTables, liveTables],
  );

  // Live-resolved so the open slot overview keeps updating; closes itself if the
  // table settles out of `missions` while the modal is up.
  const slotsMission = slotsId ? gameState?.missions?.[slotsId] ?? null : null;
  const lastSettled = useLastSettled(gameState?.missionsHistory, user?.id ?? null);
  // Dismissed-ledger id lives here (not in PhasePanel) so the tables heading below
  // and the panel agree on whether the Ledger is showing.
  const [dismissedSettled, setDismissedSettled] = useState<string | null>(null);

  // Locked out of taking a NEW seat only when every claim is in use. Settling
  // tables have already freed their claim, so they don't count here.
  const locked    = heldClaimCount >= claimCapacity;
  const lockLabel = 'All claims in use';
  // A RESTRICTED player never gets a claim back early — it is held until the table
  // itself settles, not the moment their own games are done. Without this the lock
  // just looks broken: they finished their slots and the seat button stayed shut.
  //
  // The finale is the exception, so the note has to say so: it costs no claim, so
  // a player at capacity can still enter it — and a flat "all claims in use" above
  // a finale card that IS enterable reads as a bug.
  const finaleOpen = tables.some(isFinale);
  const lockNote   = locked && (me?.restricted === true || finaleOpen)
    ? [
        me?.restricted === true
          ? 'Your account is restricted — a claim comes back when the whole table settles, not when your own games are done.'
          : 'All your claims are in use, so the tables below are closed to you for now.',
        finaleOpen
          ? 'The Finale is open to you regardless: it costs no claim, so you can enter it however many tables you are holding.'
          : '',
      ].filter(Boolean).join(' ')
    : null;

  const sit = (m: GMMission) => {
    const game  = (m.casinoGame ?? 'five_card_draw') as CasinoGame;
    // The finale runs once, so it has no cohort number to show — "The Finale ·
    // Cohort I" implies a second one is coming.
    const label = isFinale(m)
      ? CASINO_GAMES[game].label
      : `${CASINO_GAMES[game].label} · Cohort ${toRoman(m.series)}`;
    setSitFlash(label);
    window.setTimeout(() => setSitFlash(null), 2200);
    void enlistInMission(m.id, label);
  };

  const chooseNameColor = (colorId: string | null) => {
    if (!user) return;
    void setNameColor(user.id, colorId).catch(() =>
      addToast('Failed to update name color. Please try again.', 'error'));
  };

  const isFloor = view === 'floor';

  // The tables grid retitles with the player's seat phase, closing the loop per the
  // design: it invites you back once you're mid-room or just settled up. Mirrors
  // PhasePanel's Board (in-progress) / Ledger (settled, not yet dismissed) states.
  const showingLedger = myTables.length === 0 && !!lastSettled && lastSettled.id !== dismissedSettled;
  const tablesTitle =
    myTables.some(m => m.state === 'inprogress') ? 'Other Tables Forming'
    : showingLedger                              ? 'Your Seat Is Free — Pull Up Again'
    :                                              "Tonight's Tables";

  return (
    <div className="rl-root">
      <div className="rl-ambient" aria-hidden />

      <div className="rl-top">
        <div className="rl-brand">
          {/* The casino SEASON's kick is left exactly as players know it. In a map
              season "Midseason" is simply untrue, so the district names its own. */}
          <span className="rl-kick">
            {inDistrict ? `RPelago · ${season?.label ?? 'This Season'}` : 'RPelago · Midseason'}
          </span>
          <h1>The Casino</h1>
          {onBack && (
            <button className="rl-back" onClick={onBack}>← Back to the map</button>
          )}
        </div>
        <div className="rl-top-right">
          {user ? (
            <div className="rl-gold">
              <div className="rl-gold-ico">◈</div>
              <div className="rl-gold-info">
                <span className="rl-gold-lbl">Your gold</span>
                <span className="rl-gold-amt">
                  {gold}<small>g</small>
                </span>
              </div>
            </div>
          ) : (
            <button className="rl-btn primary" onClick={() => setLoginOpen(true)}>⚔ ENTER RPelago</button>
          )}
          <div className="rl-viewtoggle" role="tablist" aria-label="Landing view">
            {(['lounge', 'floor'] as View[]).map(v => (
              <button key={v} role="tab" aria-selected={view === v}
                className={`rl-vt${view === v ? ' on' : ''}`} onClick={() => setViewPersisted(v)}>
                {v === 'lounge' ? 'Lounge' : 'Floor'}
              </button>
            ))}
          </div>
          {/* Settings lives in the shared S1 panel (theme + font size), not a
              casino-specific modal — see SettingsPanel at the foot of the page. */}
          <div className="rl-nav">
            <button className="rl-navbtn" title="The Games" onClick={() => setModal('games')}>♠</button>
            <button className="rl-navbtn" title="The Floor Report" onClick={() => setModal('feed')}>☷</button>
            <a className="rl-navbtn" href="#stats" title="Game Stats" aria-label="Game Stats">📊</a>
            {user && <button className="rl-navbtn" title="Profile" onClick={() => setModal('profile')}>☺</button>}
            <button className="rl-navbtn" title="Adventurer's Guide" onClick={() => setHelpOpen(true)}>?</button>
          </div>
        </div>
      </div>

      {/* One phase panel per held seat — pooled claims let a player hold several
          tables at once (mid-setup plus any settling). Backend mission state IS
          the phase. When the player holds none, a single panel falls back to the
          Ledger (last settled) or the empty prompt. */}
      {myTables.length > 0
        ? myTables.map(m => (
            <PhasePanel key={m.id}
              mission={m} settled={null} uid={user?.id ?? null} now={now} view={view}
              onLeave={mm => void standDownFromMission(mm.id, missionDisplayLabel(mm))}
              dismissedId={dismissedSettled} onDismiss={setDismissedSettled}
              colorOf={pid => nameColorValue(gameState?.players?.[pid]?.nameColor)}
              handleOf={pid => gameState?.players?.[pid]?.discordHandle ?? null}
            />
          ))
        : (
            <PhasePanel
              mission={null} settled={lastSettled} uid={user?.id ?? null} now={now} view={view}
              onLeave={mm => void standDownFromMission(mm.id, missionDisplayLabel(mm))}
              dismissedId={dismissedSettled} onDismiss={setDismissedSettled}
              colorOf={pid => nameColorValue(gameState?.players?.[pid]?.nameColor)}
              handleOf={pid => gameState?.players?.[pid]?.discordHandle ?? null}
            />
          )}

      {user?.id && (
        <MercWork missions={mercTables} uid={user.id} now={now}
          colorOf={pid => nameColorValue(gameState?.players?.[pid]?.nameColor)}
          handleOf={pid => gameState?.players?.[pid]?.discordHandle ?? null}
        />
      )}

      <div className="rl-sec">
        <div className="rl-sec-head">
          <span className="rl-sec-title">{tablesTitle}</span>
          <span className="rl-sec-note">{tables.length} table{tables.length === 1 ? '' : 's'} taking seats</span>
        </div>
        {lockNote && <p className="rl-lock-note">{lockNote}</p>}
        {tables.length === 0
          ? <p className="rl-muted">No tables are open right now — check back soon.</p>
          : <div className={`rl-grid${isFloor ? ' rl-grid-tight' : ''}`}>
              {tables.map(m => {
                const buyIn = seatBuyIn((m.casinoGame ?? 'five_card_draw') as CasinoGame);
                // ⚠️ The finale consumes NO claim, so the all-claims-in-use lock
                // must not close it. Without this a player holding a table would
                // see the one table they are guaranteed entry to shut against
                // them — and the server would have let them in.
                const barred = locked && !isFinale(m);
                return (
                  <TableCard key={m.id} m={m} now={now}
                    seatedHere={myTableIds.has(m.id)}
                    locked={barred} lockLabel={lockLabel}
                    buyIn={buyIn} canAfford={gold >= buyIn}
                    spent={!!user?.id && m.finalePlays?.[user.id]?.played === true}
                    onSit={sit} />
                );
              })}
            </div>}
      </div>

      {liveTables.length > 0 && (
        <div className="rl-sec">
          <div className="rl-sec-head">
            <span className="rl-sec-title">Tables In Progress</span>
            <span className="rl-sec-note">
              {liveTables.length} table{liveTables.length === 1 ? '' : 's'} playing on
              {openSlotCount > 0 && (
                <> · <b className="rl-sec-open">{openSlotCount} open slot{openSlotCount === 1 ? '' : 's'}</b></>
              )}
            </span>
          </div>
          <div className={`rl-grid${isFloor ? ' rl-grid-tight' : ''}`}>
            {liveTables.map(m => <ProgressCard key={m.id} m={m} now={now} onOpen={() => setSlotsId(m.id)} />)}
          </div>
        </div>
      )}

      {/* Shared site settings (theme + font size + reduced motion). The font
          scale drives html{font-size}, so it scales the casino too. */}
      <SettingsPanel variant="casino" />

      {/* Admin-only, in the same S1 treatment as the map so the two shells look
          the same to the admin — and so previewing the casino always leaves a
          route back to the dashboard (and the season switcher). */}
      {isAdmin && (
        <a className="admin-toggle" href="/#admin" target="_blank" rel="noreferrer">
          ⚙ ADMIN{adminWarnCount > 0 && <span className="admin-toggle-badge">{adminWarnCount}</span>}
        </a>
      )}

      {/* Shared guide. A casino SEASON only has the casino sections; the district
          sits inside a map season, where every section still applies — the player
          came from the board and can go back to it. */}
      <HelpModal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        {...(inDistrict ? {} : { variant: 'casino' as const })}
      />

      <LoginModal
        open={loginOpen}
        onClose={() => setLoginOpen(false)}
        onPrivacyClick={() => { setLoginOpen(false); setPrivacyOpen(true); }}
      />
      <PrivacyModal open={privacyOpen} onClose={() => setPrivacyOpen(false)} />

      {slotsMission && (
        <Modal wide
          title={CASINO_GAMES[(slotsMission.casinoGame ?? 'five_card_draw') as CasinoGame].label}
          tag={`Cohort ${toRoman(slotsMission.series)} · Table Slots`}
          onClose={() => setSlotsId(null)}>
          <TableSlotsBoard m={slotsMission} uid={user?.id ?? null} now={now}
            colorOf={pid => nameColorValue(gameState?.players?.[pid]?.nameColor)}
            handleOf={pid => gameState?.players?.[pid]?.discordHandle ?? null} />
        </Modal>
      )}

      {modal === 'games' && <GamesModal finale={!!findFinale(gameState?.missions, gameState?.missionsHistory)} onClose={() => setModal(null)} />}
      {modal === 'feed'  && <FeedModal entries={activityLog} now={now} onClose={() => setModal(null)} />}
      {modal === 'profile' && user && (
        <ProfileModal
          name={me?.displayName ?? user.displayName ?? ''}
          uid={user.id}
          player={me}
          stats={profileStats}
          onSetColor={chooseNameColor}
          onSignOut={() => { setModal(null); void signOut(); }}
          onClose={() => setModal(null)}
        />
      )}

      {/* Sit flash — a brief confirmation as the seat is taken; the PhasePanel
          then carries the player through the round. */}
      {sitFlash && (
        <div className="rl-sitflash" onClick={() => setSitFlash(null)}>
          <div className="rl-sitflash-card">
            <div className="rl-sitflash-chip">♠</div>
            <div className="rl-sitflash-kick">Seat taken</div>
            <div className="rl-sitflash-name">{sitFlash}</div>
          </div>
        </div>
      )}
    </div>
  );
}
