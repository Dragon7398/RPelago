import { useEffect, useState, type ReactNode } from 'react';
import { useGameState } from '../../contexts/GameStateContext';
import { useToast } from '../../contexts/ToastContext';
import { useAuth } from '../../contexts/AuthContext';
import { missionDisplayLabel } from '../../lib/missionLogic';
import {
  computeStatusReport, buildOfficialReport, renderProblemsMarkdown, renderWarningsMarkdown, warnItemText,
  excuseKey, roomHealthText, worstRoomTier, ROOM_WINDOW_HOURS,
  escalationTier, fmtDuration, ESCALATE_WARN_HOURS, ESCALATE_PROBLEM_HOURS,
  type ExcuseMap, type ReportCandidate, type ReportPlayerFinding, type RoomHealth,
} from '../../lib/statusReport';
import { runOfficialStatusReport, markStatusWarningHandled, excuseStatusProblem } from '../../firebase/db';
import RoomPeek from './statusReportPage/RoomPeek';
import type { OfficialReport, OfficialProblemPlayer, OfficialProblemWorld, OfficialWarnWorld } from '../../types';

const HOUR = 3_600_000;
const RECENT_RUN_HOURS = 36;

// RTDB may hand arrays back as objects with numeric keys; normalize to an array.
const arr = <T,>(v: T[] | Record<string, T> | undefined | null): T[] =>
  v == null ? [] : Array.isArray(v) ? v : Object.values(v);

// Cheesetracker shortcut beside a world's name. The id is resolved live from
// gameState (never persisted onto the report snapshot), so a stored report links
// to the tracker too — including after its mission moved to missionsHistory.
// Renders nothing when no tracker has been synced for that world.
function WorldCheeseLink({ kind, id }: { kind: 'mission' | 'tile'; id: string }) {
  const { gameState } = useGameState();
  const cheese = kind === 'mission'
    ? (gameState?.missions?.[id]?.cheese ?? gameState?.missionsHistory?.[id]?.cheese)
    : gameState?.tiles?.[id]?.cheese;
  if (!cheese) return null;
  return (
    <a
      className="sr-cheese-link"
      href={`https://cheesetrackers.theincrediblewheelofchee.se/tracker/${cheese}`}
      target="_blank" rel="noopener noreferrer"
      onClick={e => e.stopPropagation()}
      title="Open Cheesetracker"
    >🧀</a>
  );
}

// ── Live report: one candidate card (unchanged from the live view) ───────────

// `excuse` is supplied only for candidates that an official run would actually
// report on (the Active list) — and only rendered for players who have a Problem,
// since warnings never count against anyone and so have nothing to excuse.
function PlayerBlock({ player, excuse }: { player: ReportPlayerFinding; excuse?: ReactNode }) {
  const hasProblem = player.findings.some(f => f.tier === 'problem');
  return (
    <div className="sr-player">
      <div className="sr-player-handle">
        <span>{player.handle}</span>
        {hasProblem && excuse}
      </div>
      <ul className="sr-slot-list">
        {player.findings.map((f, i) => (
          <li key={i} className={`sr-slot sr-slot-${f.tier}`}>
            <span className={`sr-badge sr-badge-${f.tier}`} title={f.tier === 'problem' ? 'Problem' : 'Warning'}>
              {f.tier === 'problem' ? '⛔' : '⚠'}
            </span>
            <span className="sr-slot-body">
              <span className="sr-slot-name">
                {f.slotName}<span className="sr-slot-game"> · {f.game}</span>
                {f.mercFor && <span className="sr-merc-for"> · ⚔ merc for {f.mercFor.handle}</span>}
              </span>
              <span className="sr-slot-reasons">{f.reasons.join(' · ')}</span>
              {/* The player's own explanation — the evidence the trackers structurally
                  cannot see, and usually the thing an excuse decision turns on. */}
              {f.note && (
                <span className="sr-slot-note">
                  <span className="sr-slot-note-text">{f.note.text}</span>
                  <span className="sr-slot-note-time">
                    {new Date(f.note.timestamp).toLocaleString(undefined, {
                      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
                    })}
                  </span>
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// How fast the whole ROOM is clearing — a world-level reading that owes nothing
// to any one player, so it sits above the player blocks rather than inside one.
// The tier word is spelled out beside the glyph: the legend above promises that
// meaning survives without hue, for the colour-blind themes.
function RoomRow({ h, showRoom }: { h: RoomHealth; showRoom: boolean }) {
  if (!h.tier) return null;
  return (
    <div className={`sr-room sr-room-${h.tier}`}>
      <span className="sr-room-tag">{h.tier === 'danger' ? '⛔ DANGER' : '⚠ CAUTION'}</span>
      <span className="sr-room-text">{roomHealthText(h, showRoom)}</span>
    </div>
  );
}

function CandidateCard({ c, excuseFor, now }: {
  c: ReportCandidate; excuseFor?: (playerId: string) => ReactNode; now: number;
}) {
  const problems = c.players.reduce((n, p) => n + p.findings.filter(f => f.tier === 'problem').length, 0);
  const warnings = c.players.reduce((n, p) => n + p.findings.filter(f => f.tier === 'warning').length, 0);
  const roomTier = worstRoomTier(c.rooms);

  // Peek state is per card and local: opening one is a look, not a setting, so it
  // deliberately does not survive a remount or coordinate with the other cards.
  const [peek, setPeek] = useState(false);

  return (
    <div className="dash-tile-card sr-card">
      <div className="sr-card-header">
        <span className="sr-card-kind" title={c.kind === 'mission' ? 'Mission' : 'Challenge'}>
          {c.kind === 'mission' ? '⚜' : '⚔'}
        </span>
        {/* The world name is the disclosure control — a real <button>, so it is
            keyboard-reachable; WorldCheeseLink already stops propagation, so the
            links beside it keep working. */}
        <button
          type="button"
          className="sr-peek-toggle"
          aria-expanded={peek}
          onClick={() => setPeek(o => !o)}
          title={peek ? 'Hide room detail' : 'Show room detail — slots, timers, notes, pace'}
        >
          <span className="sr-peek-caret">{peek ? '▾' : '▸'}</span>
          <span className="dash-tile-name">{c.name}</span>
        </button>
        <WorldCheeseLink kind={c.kind} id={c.id} />
        <span className="sr-card-counts">
          {roomTier && (
            <span
              className={`sr-count sr-count-${roomTier === 'danger' ? 'problem' : 'warning'}`}
              title={`Room pace over the last ${ROOM_WINDOW_HOURS}h`}
            >🏚{c.rooms.filter(r => r.tier).length > 1 ? ` ×${c.rooms.filter(r => r.tier).length}` : ''}</span>
          )}
          {problems > 0 && <span className="sr-count sr-count-problem">{problems}⛔</span>}
          {warnings > 0 && <span className="sr-count sr-count-warning">{warnings}⚠</span>}
        </span>
      </div>
      {c.rooms.map(h => <RoomRow key={h.room} h={h} showRoom={c.rooms.length > 1} />)}
      {c.players.map(p => <PlayerBlock key={p.playerId} player={p} excuse={excuseFor?.(p.playerId)} />)}
      {peek && <RoomPeek kind={c.kind} id={c.id} now={now} />}
    </div>
  );
}

function CollapsibleSection({ title, list, now, defaultOpen = false }: {
  title: string; list: ReportCandidate[]; now: number; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="sr-section">
      <div className="casino-log-toggle" onClick={() => setOpen(o => !o)}>
        <span>{title} ({list.length})</span>
        <span>{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        list.length === 0
          ? <div className="dash-empty">None.</div>
          : list.map(c => <CandidateCard key={`${c.kind}-${c.id}`} c={c} now={now} />)
      )}
    </div>
  );
}

// ── Official report view (copy blocks + handled toggles) ─────────────────────

function CopyButton({ label, text }: { label: string; text: string }) {
  const { addToast } = useToast();
  const copy = () => {
    if (!text) return;
    navigator.clipboard.writeText(text)
      .then(() => addToast(`${label} copied.`, 'success'))
      .catch(() => addToast('Copy failed.', 'error'));
  };
  return (
    <button className="dash-action-btn" disabled={!text} onClick={copy}>⧉ Copy {label}</button>
  );
}

function WarnWorldRow({ reportId, reportTs, index, world }: { reportId: string; reportTs: number; index: number; world: OfficialWarnWorld }) {
  const { addToast } = useToast();
  const [busy, setBusy] = useState(false);
  const items = arr(world.items);
  const handle = async () => {
    setBusy(true);
    try {
      // Resets this world's timer to the report's own ts (guarded server-side
      // against moving a newer lastReportAt backward).
      await markStatusWarningHandled(reportId, index, { kind: world.kind, id: world.id }, reportTs);
      addToast('Warning marked handled.', 'success');
    } catch (e) {
      addToast(`Could not mark handled: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally { setBusy(false); }
  };
  return (
    <div className="sr-warn-world">
      <div className="sr-warn-world-head">
        <span className="sr-warn-world-name">
          {world.name}
          <WorldCheeseLink kind={world.kind} id={world.id} />
        </span>
        <button
          className={`sr-handled-btn${world.handled ? ' done' : ''}`}
          disabled={busy || world.handled}
          onClick={handle}
          title={world.handled ? 'Handled' : 'Mark this warning handled (resets its timer)'}
        >{world.handled ? '✓ handled' : 'mark handled'}</button>
      </div>
      <ul className="sr-warn-item-list">
        {items.map((it, i) => <li key={i}>{warnItemText(it)}</li>)}
      </ul>
    </div>
  );
}

// Escalation beside a problem player on the excuse ledger: they have gone 6d (⚠)
// or 8d (⛔) without starting or showing any sign of life, i.e. they are not
// answering the pings. Read off the run-time snapshot, so an old report shows how
// it stood then. On a merced slot, ⛔ also adds a line pinging the slot's owner.
function EscalationIcon({ hours }: { hours?: number }) {
  const tier = escalationTier(hours);
  if (!tier) return null;
  const line  = tier === 'problem' ? ESCALATE_PROBLEM_HOURS : ESCALATE_WARN_HOURS;
  const label = `${tier === 'problem' ? 'Problem' : 'Warning'}: quiet ${fmtDuration(hours!)} `
    + `(≥${fmtDuration(line)}) — not responding to reminders, escalate`;
  return (
    <span className={`sr-badge sr-badge-${tier}`} title={label} aria-label={label} role="img">
      {tier === 'problem' ? '⛔' : '⚠'}
    </span>
  );
}

// One player's problems on a stored report, with the after-the-fact excuse control.
// Excusing here refunds the incident the run charged; there is no un-excuse, so the
// reason input is confirmed explicitly rather than firing on the first click.
function ProblemPlayerRow({ reportId, world, worldIndex, playerIndex, player }: {
  reportId: string; world: OfficialProblemWorld; worldIndex: number; playerIndex: number; player: OfficialProblemPlayer;
}) {
  const { addToast } = useToast();
  const uid = useAuth().user?.id;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const slots = [...arr(player.stalled), ...arr(player.unstarted)];

  const submit = async () => {
    setBusy(true);
    try {
      await excuseStatusProblem(
        reportId, worldIndex, playerIndex, { kind: world.kind, id: world.id }, player.playerId, reason, uid,
      );
      addToast(`${player.handle} excused — incident refunded.`, 'success');
      setOpen(false);
    } catch (e) {
      addToast(`Could not excuse: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally { setBusy(false); }
  };

  return (
    <div className={`sr-prob-player${player.excused ? ' excused' : ''}`}>
      <div className="sr-prob-player-head">
        <EscalationIcon hours={player.quietHours} />
        <span className="sr-prob-handle">{player.handle}</span>
        <span className="sr-prob-slots">{slots.join(', ')}</span>
        {arr(player.mercFor).map(o => (
          <span key={o.playerId} className="sr-merc-for" title={`Mercing ${arr(o.slots).join(', ')}`}>
            ⚔ merc for {o.handle}{arr(o.escalated).length > 0 && !player.excused && ' · owner pinged'}
          </span>
        ))}
        {player.excused
          ? <span className="sr-excused-tag" title={player.excusedReason || 'Excused — no ping, no incident'}>
              ✓ excused{player.excusedReason ? ` · ${player.excusedReason}` : ''}
            </span>
          : <button
              className="sr-handled-btn" disabled={busy} onClick={() => setOpen(o => !o)}
              title="Excuse this player: drop them from the ping and refund the incident this report charged"
            >excuse</button>}
      </div>
      {open && !player.excused && (
        <div className="sr-excuse-row">
          <input
            className="sr-excuse-reason" type="text" maxLength={120} autoFocus
            placeholder="reason (optional) — e.g. explained in Discord"
            value={reason} onChange={e => setReason(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') submit(); }}
          />
          <button className="dash-action-btn" disabled={busy} onClick={submit}>{busy ? '…' : 'Confirm'}</button>
          <button className="dash-action-btn" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
        </div>
      )}
    </div>
  );
}

function OfficialReportView({ reportId, report }: { reportId: string; report: OfficialReport }) {
  const problemsMd = renderProblemsMarkdown(report);
  const warningsMd = renderWarningsMarkdown(report);
  const warns = arr(report.warnings);
  const probs = arr(report.problems);

  return (
    <div className="sr-report">
      {/* Problems — player-facing */}
      <div className="sr-report-block">
        <div className="sr-report-block-head">
          <span>Problems</span>
          <CopyButton label="Problems" text={problemsMd} />
        </div>
        {problemsMd
          ? <pre className="sr-md">{problemsMd}</pre>
          : <div className="dash-empty">No problems to ping in this report.</div>}
        {/* The excuse ledger sits under the copy block: excusing rewrites the block
            above (the player drops out of it) and refunds their incident. */}
        {probs.map((w, wi) => (
          <div className="sr-prob-world" key={`${w.kind}-${w.id}`}>
            <div className="sr-prob-world-name">
              {w.name}
              <WorldCheeseLink kind={w.kind} id={w.id} />
            </div>
            {arr(w.players).map((p, pi) => (
              <ProblemPlayerRow
                key={p.playerId} reportId={reportId} world={w} worldIndex={wi} playerIndex={pi} player={p}
              />
            ))}
          </div>
        ))}
      </div>

      {/* Warnings — admin-facing, handled manually */}
      <div className="sr-report-block">
        <div className="sr-report-block-head">
          <span>Warnings (handled manually)</span>
          <CopyButton label="Warnings" text={warningsMd} />
        </div>
        {warns.length === 0
          ? <div className="dash-empty">No warnings in this report.</div>
          : warns.map((w, i) => (
              <WarnWorldRow key={`${w.kind}-${w.id}`} reportId={reportId} reportTs={report.ts} index={i} world={w} />
            ))}
      </div>
    </div>
  );
}

function StoredReportRow({ reportId, report }: { reportId: string; report: OfficialReport }) {
  const [open, setOpen] = useState(false);
  const when = new Date(report.ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const pCount = arr(report.problems).length;
  const wCount = arr(report.warnings).length;
  return (
    <div className="sr-stored">
      <div className="casino-log-toggle" onClick={() => setOpen(o => !o)}>
        <span>{when} · {pCount} problem world{pCount === 1 ? '' : 's'} · {wCount} warning world{wCount === 1 ? '' : 's'}</span>
        <span>{open ? '▾' : '▸'}</span>
      </div>
      {open && <OfficialReportView reportId={reportId} report={report} />}
    </div>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function StatusReportPage() {
  const { gameState } = useGameState();
  const { addToast } = useToast();
  const uid = useAuth().user?.id;

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);

  // Pre-run excuses, keyed by excuseKey → reason ('' when none typed). Presence of
  // the key IS the excuse, so an empty reason still counts. Session-local: it feeds
  // the next run and is cleared once that run lands.
  const [excuses, setExcuses] = useState<ExcuseMap>({});
  const toggleExcuse = (k: string) => setExcuses(prev => {
    const next = { ...prev };
    if (k in next) delete next[k]; else next[k] = '';
    return next;
  });

  const candidates = computeStatusReport(
    gameState?.missions ?? {},
    gameState?.tiles ?? {},
    gameState?.players ?? {},
    now,
    missionDisplayLabel,
  );
  const active           = candidates.filter(c => c.bucket === 'active');
  const tooEarly         = candidates.filter(c => c.bucket === 'tooEarly');
  const recentlyReported = candidates.filter(c => c.bucket === 'recentlyReported');

  const reports = Object.entries(gameState?.statusReports ?? {})
    .sort((a, b) => b[1].ts - a[1].ts);
  const latest = reports[0];
  const lastRunAgoH = latest ? (now - latest[1].ts) / HOUR : Infinity;
  const ranRecently = lastRunAgoH < RECENT_RUN_HOURS;

  // Excuse control for a live candidate — pre-run, so nothing has been charged yet
  // and un-excusing is just removing the key.
  const excuseFor = (c: ReportCandidate) => (playerId: string) => {
    const k  = excuseKey(c.kind, c.id, playerId);
    const on = k in excuses;
    return (
      <span className="sr-excuse">
        <button
          className={`sr-handled-btn${on ? ' done' : ''}`}
          onClick={() => toggleExcuse(k)}
          title={on
            ? 'Excused — this run will not ping them or count an incident. Click to undo.'
            : 'Excuse this player from the next run: no ping, no incident'}
        >{on ? '✓ excused' : 'excuse'}</button>
        {on && (
          <input
            className="sr-excuse-reason" type="text" maxLength={120}
            placeholder="reason (optional)"
            value={excuses[k]}
            onChange={e => setExcuses(prev => ({ ...prev, [k]: e.target.value }))}
          />
        )}
      </span>
    );
  };

  const doRun = async () => {
    setRunning(true);
    try {
      await runOfficialStatusReport(buildOfficialReport(active, Date.now(), uid, excuses));
      addToast('Official report generated.', 'success');
      setExcuses({});
    } catch (e) {
      addToast(`Could not run report: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setRunning(false);
      setConfirming(false);
    }
  };

  const onRunClick = () => {
    if (ranRecently) { setConfirming(true); return; }
    doRun();
  };

  return (
    <div className="dash-page">
      <h2 className="dash-page-title">📋 Status Report</h2>

      {/* Run bar */}
      <div className="sr-run-bar">
        <button
          className="dash-action-btn primary"
          disabled={active.length === 0 || running}
          onClick={onRunClick}
          title={active.length === 0 ? 'No active report candidates to report on' : 'Run an official status report'}
        >{running ? 'Running…' : '▶ Run Official Report'}</button>
        <span className="sr-legend">
          <span><span className="sr-badge sr-badge-problem">⛔</span> Problem</span>
          <span><span className="sr-badge sr-badge-warning">⚠</span> Warning</span>
          <span><span className="sr-badge">🏚</span> Room pace</span>
        </span>
      </div>

      {confirming && (
        <div className="sr-confirm">
          <span>Last official report was {Math.floor(lastRunAgoH)}h ago (under {RECENT_RUN_HOURS}h). Run another?</span>
          <button className="dash-action-btn danger" disabled={running} onClick={doRun}>Run anyway</button>
          <button className="dash-action-btn" onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      )}

      {/* Latest official report */}
      {latest && (
        <div className="sr-report-card">
          <div className="sr-report-card-title">
            Latest Official Report · {new Date(latest[1].ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
          </div>
          <OfficialReportView reportId={latest[0]} report={latest[1]} />
        </div>
      )}

      {/* Live candidates */}
      <h3 className="sr-subhead">Live Candidates</h3>
      {active.length === 0
        ? <div className="dash-empty">No active report candidates — every in-progress mission and challenge is healthy.</div>
        : active.map(c => <CandidateCard key={`${c.kind}-${c.id}`} c={c} excuseFor={excuseFor(c)} now={now} />)}

      <CollapsibleSection title="Too Early" list={tooEarly} now={now} />
      <CollapsibleSection title="Recently Reported" list={recentlyReported} now={now} />

      {/* Recent reports archive — the full last-10, newest first (includes the one
          shown above, so reviewing always works even after a single run). */}
      <div className="sr-section">
        <div className="casino-log-toggle" onClick={() => setReviewOpen(o => !o)}>
          <span>Recent Reports (last 10) ({reports.length})</span>
          <span>{reviewOpen ? '▾' : '▸'}</span>
        </div>
        {reviewOpen && (
          reports.length === 0
            ? <div className="dash-empty">No reports run yet.</div>
            : reports.map(([id, r]) => <StoredReportRow key={id} reportId={id} report={r} />)
        )}
      </div>
    </div>
  );
}
