import { useMemo, useState } from 'react';
import { matchesGameSearch, pageWindow, PAGE_SIZE, tallyGames, type GameSeat } from '../../lib/gameStats';
import { Figure, Pager, StatTable } from './StatTable';

/**
 * The searchable, paged game ranking. Shared by the admin Stats tab and the player
 * page; `uid` is what makes it personal, adding the "You" column and the
 * Everyone / My games toggle.
 */
export default function TopGames({ live, done, uid, scopeKey = '' }: {
  live: GameSeat[];
  done: GameSeat[];
  uid?: string | null;
  /** Changing this returns the list to page 1 (the search is kept). */
  scopeKey?: string;
}) {
  const [search, setSearch] = useState('');
  const [mineWanted, setMineWanted] = useState(false);
  // Held un-clamped; `pageWindow` derives the page actually in effect.
  const [pageRaw, setPage] = useState(0);
  const [seenScope, setSeenScope] = useState(scopeKey);
  if (seenScope !== scopeKey) { setSeenScope(scopeKey); setPage(0); }

  const games = useMemo(() => tallyGames(live, done, uid), [live, done, uid]);

  if (games.rows.length === 0) {
    return <div className="dash-empty">No games chosen yet in this scope.</div>;
  }

  const mineOnly  = !!uid && mineWanted;
  const searching = search.trim() !== '';
  const base  = mineOnly ? games.rows.filter(r => !!r.mine) : games.rows;
  const shown = searching ? base.filter(r => matchesGameSearch(r.label, search)) : base;
  const totals = shown.reduce(
    (t, r) => ({ live: t.live + r.tally.live, done: t.done + r.tally.done }), { live: 0, done: 0 });
  const win = pageWindow(shown.length, pageRaw);

  const runSearch = (q: string) => { setSearch(q); setPage(0); };

  return (
    <>
      <div className="dash-stat-figures">
        <Figure value={games.unique.total} label="Unique games" />
        <Figure value={games.unique.live}  label="…in progress" />
        <Figure value={games.unique.done}  label="…complete" />
        <Figure value={games.totals.live + games.totals.done} label="Slots filled" />
        {uid && <Figure value={games.rows.filter(r => !!r.mine).length} label="Games you brought" />}
      </div>

      {uid && (
        <div className="dash-stat-scope" role="group" aria-label="Whose games to show">
          <span className="dash-stat-scope-lbl">Show</span>
          {([false, true] as const).map(mine => (
            <button
              key={String(mine)}
              className={`dash-stat-scope-btn${mineOnly === mine ? ' active' : ''}`}
              aria-pressed={mineOnly === mine}
              onClick={() => { setMineWanted(mine); setPage(0); }}
            >
              {mine ? 'My games' : "Everyone's games"}
            </button>
          ))}
        </div>
      )}

      <div className="dash-player-filter-row">
        <input
          className="dash-player-filter"
          value={search}
          onChange={e => runSearch(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') runSearch(''); }}
          placeholder="Search games by name…"
          aria-label="Search games"
        />
        {search && (
          <button
            className="dash-player-filter-clear"
            onClick={() => runSearch('')}
            title="Clear search"
            aria-label="Clear search"
          >✕</button>
        )}
        <span className="dash-player-filter-count">
          {searching ? `${shown.length} of ${base.length}` : `${base.length} game${base.length === 1 ? '' : 's'}`}
        </span>
      </div>

      {base.length === 0 ? (
        <div className="dash-empty">You haven't brought a game to anything that has started yet.</div>
      ) : shown.length === 0 ? (
        <div className="dash-empty">No games match “{search.trim()}”.</div>
      ) : (
        <StatTable
          headLabel="Game"
          rows={shown.slice(win.from, win.to)}
          foot={{
            label: searching ? 'Total matching'
              : mineOnly ? 'Total for my games'
              : shown.length > PAGE_SIZE ? `All ${shown.length} games` : 'Total',
            tally: totals,
            ...(uid ? { mine: shown.reduce((n, r) => n + (r.mine ?? 0), 0) } : {}),
          }}
        />
      )}
      <Pager win={win} unit="games" onPage={setPage} />

      <div className="dash-stat-note">
        A game that is both in progress somewhere and complete elsewhere counts once under Unique games, so the
        first three figures overlap rather than add up.
        {games.unassigned > 0 && ` ${games.unassigned} slot${games.unassigned === 1 ? '' : 's'} ${games.unassigned === 1 ? 'has' : 'have'} no game chosen yet.`}
        {uid && (
          <> <strong>You</strong> counts the games you brought yourself. A slot you claimed from another
          player counts in the totals only, since they chose the game.</>
        )}
      </div>
    </>
  );
}
