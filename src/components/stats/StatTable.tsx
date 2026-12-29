import type { pageWindow, Rows, Tally } from '../../lib/gameStats';

type PageWindow = ReturnType<typeof pageWindow>;

export function Pager({ win, unit, onPage }: {
  win: PageWindow;
  unit: string;
  onPage: (page: number) => void;
}) {
  if (win.pages <= 1) return null;
  return (
    <div className="dash-stat-pager">
      <button
        className="dash-stat-pager-btn"
        onClick={() => onPage(win.page - 1)}
        disabled={win.page === 0}
      >&lsaquo; Prev</button>
      <span className="dash-stat-pager-info">
        {win.from + 1}&ndash;{win.to} of {win.total} {unit}
        <span className="dash-stat-pager-page"> &middot; page {win.page + 1} of {win.pages}</span>
      </span>
      <button
        className="dash-stat-pager-btn"
        onClick={() => onPage(win.page + 1)}
        disabled={win.page >= win.pages - 1}
      >Next &rsaquo;</button>
    </div>
  );
}

export function Figure({ value, label }: { value: number; label: string }) {
  return (
    <div className="dash-stat-fig">
      <span className="dash-stat-fig-val">{value}</span>
      <span className="dash-stat-fig-lbl">{label}</span>
    </div>
  );
}

// `foot` overrides the computed footer for tables that show only a slice of their
// data (the paged Top Games list), where summing the visible rows would understate.
// `foot.mine` also turns on the "You" column.
export function StatTable({ headLabel, rows, foot }: {
  headLabel: string;
  rows: Rows;
  foot?: { label: string; tally: Tally; mine?: number };
}) {
  const total = foot?.tally ?? rows.reduce<Tally>(
    (acc, r) => ({ live: acc.live + r.tally.live, done: acc.done + r.tally.done }),
    { live: 0, done: 0 });

  const showMine = foot?.mine !== undefined;

  return (
    <table className="dash-stat-table">
      <thead>
        <tr>
          <th scope="col">{headLabel}</th>
          <th scope="col" className="num">In Progress</th>
          <th scope="col" className="num">Complete</th>
          <th scope="col" className="num">Total</th>
          {showMine && <th scope="col" className="num mine" title="Times you brought this game">You</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map(r => {
          const sum = r.tally.live + r.tally.done;
          return (
            <tr key={r.key} className={sum === 0 ? 'zero' : undefined}>
              <th scope="row">
                {r.rank !== undefined && <span className="dash-stat-rank">{r.rank}</span>}
                {r.label}
              </th>
              <td className="num live">{r.tally.live}</td>
              <td className="num done">{r.tally.done}</td>
              <td className="num total">{sum}</td>
                {showMine && <td className="num mine">{r.mine ? r.mine : <span aria-label="none">—</span>}</td>}
            </tr>
          );
        })}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row">{foot?.label ?? 'Total'}</th>
          <td className="num live">{total.live}</td>
          <td className="num done">{total.done}</td>
          <td className="num total">{total.live + total.done}</td>
          {showMine && <td className="num mine">{foot?.mine}</td>}
        </tr>
      </tfoot>
    </table>
  );
}
