import { useMemo, useState } from 'react';
import { useGameState } from '../../contexts/GameStateContext';
import { CASINO_GAMES, CASINO_GAME_ORDER, CARD_TYPES, DECK_VARIANTS, DECK_VARIANT_ORDER } from '../../lib/casinoData';
import { cardPopularity, type CardPopularityRow } from '../../lib/cardStats';
import { finaleStarTiers, type FinaleStars } from '../../lib/finaleStars';
import { normalizeSlots } from '../../lib/slotHelpers';
import { cardStatsCorpus } from '../../lib/missionLogic';
import { playerStatus } from '../../lib/gameLogic';
import { challengeSeats, missionSeats, pageWindow, type Rows, type Tally } from '../../lib/gameStats';
import { Figure, Pager, StatTable } from '../stats/StatTable';
import TopGames from '../stats/TopGames';
import type { AdvSlot, GMMission, TriState } from '../../types';

// ── Mission tallies ───────────────────────────────────────────────────────────
//
// "Complete" missions do not stay in `missions/` — `completeMission` moves them to
// `missionsHistory/` and nulls the live node — so the complete set is essentially
// missionsHistory. The union (deduped by id) is still taken because an admin state
// transition can park a mission at `complete` without archiving it, and counting it
// twice would be worse than counting it once from the wrong node.

const TRI_ORDER: TriState[] = ['on', 'off', 'special'];
const TRI_LABEL: Record<TriState, string> = { on: 'On', off: 'Off', special: 'Special' };

const UNSET = '—unset—';

function tallyBy(live: GMMission[], done: GMMission[], key: (m: GMMission) => string): Record<string, Tally> {
  const out: Record<string, Tally> = {};
  const bump = (m: GMMission, field: keyof Tally) => {
    const k = key(m);
    (out[k] ??= { live: 0, done: 0 })[field]++;
  };
  live.forEach(m => bump(m, 'live'));
  done.forEach(m => bump(m, 'done'));
  return out;
}

// Ordered rows for a fixed row set, plus a trailing "unset/other" row for any key
// outside it (legacy records with no casinoGame, a release that never got rolled).
function buildRows(
  counts: Record<string, Tally>,
  order: readonly string[],
  label: (k: string) => string | undefined,
): Rows {
  const rows: Rows = order.map(k => ({ key: k, label: label(k) ?? k, tally: counts[k] ?? { live: 0, done: 0 } }));
  const extra = Object.keys(counts).filter(k => !order.includes(k));
  for (const k of extra) {
    // An extra row is a key the order does not name — a retired value, or the
    // FINALE, which is deliberately absent from CASINO_GAME_ORDER. Ask the
    // caller's labeller first so the finale reads "The Finale" rather than the raw
    // key, and fall back to the key when it has no name for it.
    //
    // This is why the order stays the ROTATION here rather than becoming
    // COAT_TABLE_TYPES: an order containing the finale would draw an empty Slots
    // row for the whole season, where the extras pass grows one only once a finale
    // table actually exists.
    rows.push({ key: k, label: k === UNSET ? 'Unset' : (label(k) ?? k), tally: counts[k] });
  }
  return rows;
}

// ── Per-player table counts ───────────────────────────────────────────────────
//
// `tables` (and the four Rel/Col counts read off it) is the tables a player held a
// FULL seat on — one they enlisted in, not one they only reached by claiming an
// abandoned slot. A pure claimant also gets a participant record, so the two are
// told apart the way `seatOwesConfig` does it: `played`, or else any slot of their
// own (claimants' slots are all stamped `claimed`). A full seat counts ONCE per
// table however many slots it holds. Release/Collect are read off the MISSION, not
// the seat — they are a property of the generated room that every seat shares.
//
// `claims` counts claimed SLOTS, wherever they sit — a pure claimant's, or the one
// extra slot a seated player may take on their own table (which is why it is not
// simply "tables minus full seats"). `mercs` counts slots the player was hired to
// play; a merc holds no seat, so it is found on the slot (`merc.playerId`), never
// in `participants`.
//
// `tables` is carried alongside the four counts so the shortfall is legible: a
// TriState may also be `special` (or, on a legacy record, missing), which is neither
// on nor off, and without the total those tables would silently vanish from both
// columns.
interface TableTally {
  tables: number; relOn: number; relOff: number; colOn: number; colOff: number;
  claims: number; mercs: number;
}

const NO_TABLES: TableTally = { tables: 0, relOn: 0, relOff: 0, colOn: 0, colOff: 0, claims: 0, mercs: 0 };

function tallyPlayerTables(live: GMMission[], done: GMMission[]): Record<string, TableTally> {
  const out: Record<string, TableTally> = {};
  const of = (uid: string) => (out[uid] ??= { ...NO_TABLES });
  for (const m of [...live, ...done]) {
    for (const p of Object.values(m.participants ?? {})) {
      if (!p?.playerId) continue;
      const slots = normalizeSlots(p.slots as AdvSlot[] | Record<string, AdvSlot> | undefined).filter(Boolean);
      for (const s of slots) {
        if (s.claimed === true) of(p.playerId).claims++;
        if (s.merc?.playerId) of(s.merc.playerId).mercs++;
      }
      const fullSeat = p.played === true || slots.length === 0 || slots.some(s => s.claimed !== true);
      if (!fullSeat) continue;
      const t = of(p.playerId);
      t.tables++;
      if (m.release === 'on') t.relOn++; else if (m.release === 'off') t.relOff++;
      if (m.collect === 'on') t.colOn++; else if (m.collect === 'off') t.colOff++;
    }
  }
  return out;
}

// How many rows each end of the popularity table shows. The middle is where the
// index is closest to 1 and says least, so it collapses by default.
const CARD_ENDS = 8;

function CardRow({ r, rank, stars }: { r: CardPopularityRow; rank: number; stars?: FinaleStars }) {
  // Tone by whether the card beat its availability, with the index printed beside
  // it — hue is never the only carrier.
  const tone = r.index == null ? '' : r.index > 1.15 ? ' over' : r.index < 0.85 ? ' under' : '';
  return (
    <tr className={`dash-card-row${tone}`}>
      <td><span className="dash-stat-rank">{rank}</span> {r.name}</td>
      <td>{CARD_TYPES[r.type]?.label ?? r.type}</td>
      <td className="num">{r.observed}</td>
      <td className="num">{r.availability}</td>
      <td className="num">{r.index == null ? '—' : `${r.index.toFixed(2)}×`}</td>
      <td className="num">{stars == null ? '—' : `${stars}★`}</td>
    </tr>
  );
}

function CardPopularityPanel({ missions }: { missions: GMMission[] }) {
  const [showAll, setShowAll] = useState(false);
  const rep = useMemo(() => cardPopularity(missions), [missions]);
  // The finale's star tiers, derived from this same report but ranked the other
  // way up. Shown here because this table is where the host reviews the numbers
  // the finale will be priced from, and the two must be read together — a card's
  // rate is the evidence for its star value. `finaleStarTiers` excludes the finale
  // from its own baseline, so this column does not drift once the table opens.
  const stars = useMemo(() => finaleStarTiers(missions), [missions]);

  if (rep.seats === 0) {
    return <div className="dash-stat-empty">No seat has locked a hand yet, so there is nothing to weigh.</div>;
  }

  const rows = rep.rows;
  const head = rows.slice(0, CARD_ENDS);
  const tail = rows.slice(-CARD_ENDS);
  const hidden = Math.max(0, rows.length - CARD_ENDS * 2);

  return (
    <>
      <p className="dash-stat-note">
        Picks measured against a theoretical deck pooling one <strong>Purist</strong>,
        one <strong>Unconsoled</strong> and one <strong>Indie</strong> deck, so a card
        with more copies is not credited for simply being dealt more often.
        <strong>1.00×</strong> means a card was committed exactly as often as that deck
        offers it; above is over-picked, below under-picked.
      </p>
      <div className="dash-stat-figures">
        <Figure value={rep.seats} label="Seats counted" />
        <Figure value={rep.cards} label="Cards committed" />
        <Figure value={rep.claimedSkipped} label="Claimed (excluded)" />
      </div>
      <p className="dash-stat-note">
        Deck choices behind those seats:{' '}
        {DECK_VARIANT_ORDER.map(v => `${DECK_VARIANTS[v].label} ${rep.deckMix[v] ?? 0}`).join(' · ')}
        {rep.deckUnknown > 0 && ` · unrecorded ${rep.deckUnknown}`}.
        {' '}<strong>Read the two ends with this in mind:</strong> a seat on Indie never saw a
        Franchise card and a seat on Unconsoled never saw a Platform one, so the more
        those decks were chosen, the more those categories are under-counted here
        rather than genuinely unpopular.
      </p>
      <p className="dash-stat-note">
        <strong>Finale</strong> is what each card will be worth when the season's closing
        Slots table is created — <strong>inverse</strong> to the rate beside it, so the
        cards the season passed over pay most. The 37 cards are cut
        <strong> 8 / 7 / 7 / 7 / 8</strong> from 1★ up, and <strong>Wild is pinned to 1★</strong>:
        it hands the player a free choice of game, which countermands the whole point of
        rewarding the overlooked. The tiers are <strong>frozen onto the table when you open
        it</strong> and never recomputed, so this column is the last look you get at them —
        read it before creating the finale.
      </p>
      <table className="dash-stat-table">
        <thead>
          <tr>
            <th scope="col">Card</th>
            <th scope="col">Category</th>
            <th scope="col" className="num">Picked</th>
            <th scope="col" className="num">In pool</th>
            <th scope="col" className="num">Rate</th>
            <th scope="col" className="num" title="What this card is worth at the Finale">Finale</th>
          </tr>
        </thead>
        <tbody>
          {(showAll ? rows : head).map((r, i) =>
            <CardRow key={r.name} r={r} rank={i + 1} stars={stars[r.name]} />)}
          {!showAll && hidden > 0 && (
            <tr className="dash-card-gap">
              <td colSpan={6}>
                <button className="dash-btn" onClick={() => setShowAll(true)}>
                  Show {hidden} more in the middle
                </button>
              </td>
            </tr>
          )}
          {!showAll && hidden > 0 && tail.map((r, i) =>
            <CardRow key={r.name} r={r} rank={rows.length - CARD_ENDS + i + 1} stars={stars[r.name]} />)}
        </tbody>
      </table>
      {showAll && (
        <button className="dash-btn" onClick={() => setShowAll(false)}>Collapse the middle</button>
      )}
    </>
  );
}

export default function StatsPage() {
  const { gameState } = useGameState();
  // Release/Collect and the chosen game titles all exist on every mission type, so
  // those breakdowns are only unambiguous once the scope is stated. Casino-only is
  // the default because the odds are a casino mechanic (rolled per table); "All"
  // folds in basic/patrol, plus map challenges for Top Games only (the other
  // tables here count missions). The game-TYPE table above is inherently casino and
  // ignores this.
  const [scope, setScope] = useState<'casino' | 'all'>('casino');
  // Held un-clamped; `pageWindow` derives the page actually in effect.
  const [playerPageRaw, setPlayerPage] = useState(0);

  const { live, done } = useMemo(() => {
    const current = Object.values(gameState?.missions ?? {});
    const byId = new Map<string, GMMission>();
    for (const m of Object.values(gameState?.missionsHistory ?? {})) byId.set(m.id, m);
    for (const m of current) if (m.state === 'complete') byId.set(m.id, m);
    return {
      live: current.filter(m => m.state === 'inprogress'),
      done: [...byId.values()],
    };
  }, [gameState?.missions, gameState?.missionsHistory]);

  // ⚠️ The card-popularity panel below (and its Finale ★ column) must read the
  // SAME corpus the Finale panel freezes its snapshot from, or the host could
  // review one table and open the finale on another. `cardStatsCorpus` is that
  // single derivation — `[...live, ...done]` above happens to agree with it today,
  // and this is what keeps them agreeing.
  const cardCorpus = useMemo(
    () => cardStatsCorpus(gameState?.missions, gameState?.missionsHistory),
    [gameState?.missions, gameState?.missionsHistory],
  );

  const gameRows = useMemo(() => {
    const casino = (ms: GMMission[]) => ms.filter(m => m.type === 'casino');
    const counts = tallyBy(casino(live), casino(done), m => m.casinoGame ?? UNSET);
    return buildRows(counts, CASINO_GAME_ORDER, k => CASINO_GAMES[k as keyof typeof CASINO_GAMES].label);
  }, [live, done]);

  const [scopedLive, scopedDone] = useMemo(() => {
    const keep = (ms: GMMission[]) => scope === 'all' ? ms : ms.filter(m => m.type === 'casino');
    return [keep(live), keep(done)];
  }, [live, done, scope]);

  const [liveSeats, doneSeats] = useMemo(() => {
    const tiles = scope === 'all' ? gameState?.tiles : undefined;
    return [
      [...missionSeats(scopedLive), ...challengeSeats(tiles, 'inprogress')],
      [...missionSeats(scopedDone), ...challengeSeats(tiles, 'complete')],
    ];
  }, [scopedLive, scopedDone, scope, gameState?.tiles]);

  const releaseRows = useMemo(
    () => buildRows(tallyBy(scopedLive, scopedDone, m => m.release ?? UNSET), TRI_ORDER, k => TRI_LABEL[k as TriState]),
    [scopedLive, scopedDone]);

  const collectRows = useMemo(
    () => buildRows(tallyBy(scopedLive, scopedDone, m => m.collect ?? UNSET), TRI_ORDER, k => TRI_LABEL[k as TriState]),
    [scopedLive, scopedDone]);

  const playerTables = useMemo(() => tallyPlayerTables(scopedLive, scopedDone), [scopedLive, scopedDone]);

  // Same phantom-record guard as the Players roster: a record with no `id` was
  // never a player, just an ancestor RTDB created under a stray leaf write.
  //
  // Ties break on name so the order is total: with a page boundary falling inside a
  // run of equal-gold players, an order that depends on RTDB key order could show
  // the same player on both pages, or on neither.
  const goldRows = useMemo(() => Object.values(gameState?.players ?? {})
    .filter(p => !!p?.id)
    .sort((a, b) => (b.gold ?? 0) - (a.gold ?? 0)
      || (a.displayName || a.discordHandle || a.id).localeCompare(b.displayName || b.discordHandle || b.id)),
    [gameState?.players]);

  const goldWin = pageWindow(goldRows.length, playerPageRaw);

  if (!gameState) return null;

  return (
    <div className="dash-page">
      <h2 className="dash-page-title">📊 Stats</h2>

      <section className="dash-section">
        <h3 className="dash-section-title">Casino Tables by Game Type</h3>
        <StatTable headLabel="Game Type" rows={gameRows} />
      </section>

      <section className="dash-section">
        <h3 className="dash-section-title">Card Popularity · Most and Least Picked</h3>
        <CardPopularityPanel missions={cardCorpus} />
      </section>

      <div className="dash-stat-scope">
        <span className="dash-stat-scope-lbl">Scope (below)</span>
        {(['casino', 'all'] as const).map(s => (
          <button
            key={s}
            className={`dash-stat-scope-btn${scope === s ? ' active' : ''}`}
            onClick={() => setScope(s)}
          >
            {s === 'casino' ? 'Casino only' : 'All'}
          </button>
        ))}
      </div>

      <section className="dash-section">
        <h3 className="dash-section-title">Missions by Release Setting</h3>
        <StatTable headLabel="Release" rows={releaseRows} />
      </section>

      <section className="dash-section">
        <h3 className="dash-section-title">Missions by Collect Setting</h3>
        <StatTable headLabel="Collect" rows={collectRows} />
      </section>

      <section className="dash-section">
        <h3 className="dash-section-title">
          Top Games Selected{scope === 'all' && ' · Missions and Map Challenges'}
        </h3>
        <TopGames live={liveSeats} done={doneSeats} scopeKey={scope} />
      </section>

      <section className="dash-section">
        <h3 className="dash-section-title">Players by Gold</h3>
        {goldRows.length === 0 ? (
          <div className="dash-empty">No players in this season.</div>
        ) : (
          <>
            {/* Five columns of numbers need a header saying what they are exactly
                once, rather than a label repeated on all twenty rows — so the header
                and the rows share one grid template (`dash-gold-grid`) and sit in one
                overflow box, since a header that scrolls independently of its own
                numbers is worse than no header at all. */}
            <div className="dash-gold-wrap">
              <div className="dash-gold-scroll">
                <div className="dash-gold-head dash-gold-grid">
                  <span />
                  <span>Player</span>
                  <span className="num" title="Tables this player held a full seat on (not just a claimed slot), within the scope selected above">Tables</span>
                  <span className="num" title="…of those, tables that generated with Release ON">Rel On</span>
                  <span className="num" title="…of those, tables that generated with Release OFF">Rel Off</span>
                  <span className="num" title="…of those, tables that generated with Collect ON">Col On</span>
                  <span className="num" title="…of those, tables that generated with Collect OFF">Col Off</span>
                  <span className="num" title="Abandoned slots this player claimed, whether or not they also held a seat on that table">Claims</span>
                  <span className="num" title="Slots this player was hired to play as a mercenary">Mercs</span>
                  <span className="num">Gold</span>
                </div>
                <ol className="dash-gold-board">
                  {goldRows.slice(goldWin.from, goldWin.to).map((p, i) => {
                    const rank = goldWin.from + i + 1;
                    const t = playerTables[p.id] ?? NO_TABLES;
                    const status = playerStatus(p);
                    // Gilding the top three is driven by the RANK, not by row position:
                    // as a `:nth-child` rule it re-gilded the first three rows of every
                    // page, so page 2 showed ranks 21-23 as the richest in the season.
                    const cls = [
                      'dash-gold-row', 'dash-gold-grid',
                      status === 'disabled' ? 'disabled' : '',
                      rank <= 3 ? 'top' : '',
                    ].filter(Boolean).join(' ');
                    return (
                      <li key={p.id} className={cls}>
                        <span className="dash-gold-rank">{rank}</span>
                        <span className="dash-gold-who">
                          <span className="dash-gold-name">{p.displayName || p.discordHandle || p.id}</span>
                          {p.discordHandle && p.discordHandle !== p.displayName && (
                            <span className="dash-gold-handle">{p.discordHandle}</span>
                          )}
                          {status === 'disabled' && (
                            <span className="dash-gold-off" title="Disabled — cannot sign in.">DISABLED</span>
                          )}
                          {status === 'restricted' && (
                            <span className="dash-gold-off restrict"
                                  title="Restricted — plays as normal, but claims are only returned when the world resolves.">
                              RESTRICTED
                            </span>
                          )}
                        </span>
                        <span className={`dash-gold-ct${t.tables === 0 ? ' zero' : ''}`}>{t.tables}</span>
                        <span className={`dash-gold-ct${t.relOn === 0 ? ' zero' : ''}`}>{t.relOn}</span>
                        <span className={`dash-gold-ct${t.relOff === 0 ? ' zero' : ''}`}>{t.relOff}</span>
                        <span className={`dash-gold-ct pair${t.colOn === 0 ? ' zero' : ''}`}>{t.colOn}</span>
                        <span className={`dash-gold-ct${t.colOff === 0 ? ' zero' : ''}`}>{t.colOff}</span>
                        <span className={`dash-gold-ct pair${t.claims === 0 ? ' zero' : ''}`}>{t.claims}</span>
                        <span className={`dash-gold-ct${t.mercs === 0 ? ' zero' : ''}`}>{t.mercs}</span>
                        <span className="dash-gold-amt">{(p.gold ?? 0).toLocaleString()}<span className="dash-gold-unit">g</span></span>
                      </li>
                    );
                  })}
                </ol>
              </div>
            </div>
            <Pager win={goldWin} unit="players" onPage={setPlayerPage} />
            <div className="dash-stat-note">
              Release and Collect belong to the generated room, so a player counts once per table they
              held a full seat on, whatever their slot count there. A table reached only by claiming an
              abandoned slot counts under <em>Claims</em> instead, one per slot; <em>Mercs</em> counts
              slots the player was hired to play. Only tables in the scope selected above
              are counted, and only ones that have deployed — both settings are rolled at deploy, so a
              forming table has nothing to count yet. On + Off can therefore fall short of Tables: a
              table that rolled <em>Special</em> is neither.
            </div>
          </>
        )}
      </section>
    </div>
  );
}
