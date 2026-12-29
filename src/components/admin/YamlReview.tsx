import { useMemo, useState, type ReactNode } from 'react';
import { zipSync } from 'fflate';
import { useGameState } from '../../contexts/GameStateContext';
import { useToast } from '../../contexts/ToastContext';
import {
  fmtDayClock, sourcedGameLists, gameNoveltyInYaml,
  type GameToFetch, type MissingConfigReason,
} from '../../lib/missionLogic';
import { currentApList } from '../../lib/apLists';
import { playerHandle } from '../../lib/playerHandle';
import { checkProgressionBalancing, checkBlanketTargets, checkBannedGames, checkYamlLimits, summarizeLimitFindings } from '../../lib/apYaml';
import { yamlLimitsForPlayer } from '../../lib/gameLogic';
import type { PlayerYaml } from '../../firebase/db';

// ── The host's config review panel — missions AND challenges ──────────────────
//
// One component for both, because the host does the same job on both: see who
// still owes a config, pull the files, screen them, download them, deny one. It
// was the casino table's `CasinoYamlDownload` and is now shared with the
// challenge cards (map plan §0.5.4). Everything that differs between a table and
// a challenge comes in as props — how to load and deny, the roster, and the
// roster's wording — so the review itself cannot drift between the two.

// ── File helpers ──────────────────────────────────────────────────────────────

function sanitizeFile(name: string): string {
  return name.replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '') || 'player';
}

function downloadBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

function downloadText(fileName: string, text: string): void {
  downloadBlob(fileName, new Blob([text], { type: 'text/yaml' }));
}

// Give each seat a distinct `<player>.yaml` filename, disambiguating any two
// players whose names sanitize to the same slug (…, …_2, …_3).
function yamlFileNames(yamls: PlayerYaml[]): string[] {
  const seen = new Map<string, number>();
  return yamls.map(y => {
    const base = sanitizeFile(y.playerName);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `${base}${n > 1 ? `_${n}` : ''}.yaml`;
  });
}

// One flag beside a seat's name for the APworlds it still costs the host:
//   NEW — never downloaded for any other room; fetch it from the current sheet.
//   OLD — downloaded, but back on an older sheet, so it may have been updated
//         since; check it against the current one before generating.
// A game already fetched under the current list is in neither bucket and shows
// nothing. The word carries the meaning, so the colours are only reinforcement.
function FetchBadge({ kind, games }: { kind: 'new' | 'old'; games: GameToFetch[] }) {
  if (games.length === 0) return null;
  const list  = currentApList().label;
  const names = games.map(g => (kind === 'old' && g.seenOn ? `${g.title} — last got it ${g.seenOn.label}` : g.title));
  const lead  = kind === 'new'
    ? `Never downloaded for another room. Grab from the ${list} list:`
    : `Downloaded before the ${list} list — check it there for an update:`;
  return (
    <span className={`casino-yaml-fetch ${kind}`} title={`${lead}\n• ${names.join('\n• ')}`}>
      {kind === 'new' ? 'NEW' : 'OLD'}{games.length > 1 ? ` ×${games.length}` : ''}
    </span>
  );
}

// ── The panel ─────────────────────────────────────────────────────────────────

/** One row of the "still owed" roster — a seat with no usable config behind it. */
export interface AwaitingRow {
  playerId:      string;
  playerName:    string;
  reason:        MissingConfigReason;
  deniedAt?:     number;
  deniedReason?: string;
}

interface Props {
  /** File-name stem for the .zip. */
  label: string;
  /** This world's own id (mission id or tile coord) — kept out of the NEW/OLD corpus. */
  worldId: string;
  load: () => Promise<PlayerYaml[]>;
  deny: (uid: string, reason?: string) => Promise<void>;
  /** Seats owing a config, denials first. Derived from world state, so it needs no fetch. */
  awaiting: AwaitingRow[];
  /** The outstanding configs are what is holding the room up (red), not merely late (amber). */
  blocking: boolean;
  /** Extra text after the red header — the mission's "waiting Nd Nh" clock. */
  blockingExtra?: ReactNode;
  /** What the amber roster is waiting on: "the table fills", "entry closes", … */
  pendingUntil: string;
  /**
   * Is this player on the world now? A file whose owner is not — a kicked
   * challenge player's config is retained (§0.5.8) — is listed, tagged LEFT and
   * not deniable: there is no seat to flag. Omitted ⇒ everyone counts as seated.
   */
  seated?: (uid: string) => boolean;
  /** The room settings are locked: hide the download (the roster stays). */
  locked?: boolean;
  now: number;
}

// Fetched on demand (admin-only callables, which read the owner-scoped bucket via
// the Admin SDK). Deliberately kept as separate files — configs are verified one
// at a time and later replayed individually by other players — so downloads are
// per-seat or a .zip of all seats, never one combined file.
export default function YamlReviewPanel({
  label, worldId, load, deny, awaiting, blocking, blockingExtra, pendingUntil, seated, locked, now,
}: Props) {
  const { addToast } = useToast();
  const { gameState } = useGameState();
  const [yamls, setYamls]     = useState<PlayerYaml[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmDeny, setConfirmDeny] = useState<string | null>(null);
  const [denyReason, setDenyReason]   = useState('');

  const openDeny = (uid: string) => { setConfirmDeny(uid); setDenyReason(''); };

  // Collapsing DROPS the loaded list rather than hiding it: re-opening refetches,
  // so a config resubmitted in between is never reviewed from a stale copy. The
  // mission card collapses this same way after a room sync, by remounting on a key.
  const collapse = () => { setYamls(null); setConfirmDeny(null); };

  const fetchList = async () => {
    setLoading(true);
    try {
      const list = await load();
      // Seated players first; anyone who has left sorts after them, so the rows the
      // room is actually built from are never pushed down by retained history.
      setYamls(seated ? [...list].sort((a, b) => Number(!seated(a.uid)) - Number(!seated(b.uid))) : list);
    } catch (err) {
      addToast(`Could not load YAMLs: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setLoading(false);
    }
  };

  // Deny invalidates the stored config and flags the seat so the player must
  // resubmit. The file is gone afterwards, so drop it from the list.
  const doDeny = async (uid: string) => {
    try {
      await deny(uid, denyReason.trim() || undefined);
      setYamls(list => (list ?? []).filter(y => y.uid !== uid));
      setConfirmDeny(null);
      addToast('Config denied — the player must resubmit.', 'success');
    } catch (err) {
      addToast(`Deny failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };

  // A .zip of the individual per-seat files (still separate inside the archive).
  const downloadZip = () => {
    if (!yamls?.length) return;
    const names = yamlFileNames(yamls);
    const enc = new TextEncoder();
    const files: Record<string, Uint8Array> = {};
    yamls.forEach((y, i) => { files[names[i]] = enc.encode(y.text); });
    downloadBlob(`${sanitizeFile(label)}.zip`, new Blob([zipSync(files)], { type: 'application/zip' }));
  };

  const names = yamls ? yamlFileNames(yamls) : [];

  // Every game already downloaded for some OTHER room — a table or a challenge,
  // live with a link or settled — mapped to the newest APworld-list era it was
  // fetched under. This world is excluded on purpose: its own games are the ones
  // being verified right now, so two seats here asking for the same unfamiliar
  // game are both correctly flagged.
  const sourced = useMemo(
    () => sourcedGameLists(
      [...Object.values(gameState?.missions ?? {}), ...Object.values(gameState?.missionsHistory ?? {})],
      worldId,
      gameState?.tiles,
    ),
    [gameState?.missions, gameState?.missionsHistory, gameState?.tiles, worldId],
  );

  // With the download hidden and no seat owing a config there is nothing left to
  // draw — and an empty block would still spend its margin on the card.
  if (locked && awaiting.length === 0) return null;

  return (
    <div className="casino-yaml-block">
      {/* The seats with NO file behind them. A denied config is deleted from
          Storage, so the callable cannot return it and the seat would simply
          vanish from the list below — the one row the host most needs to see. This
          roster comes from world state instead, so it shows without fetching and
          stays put when a deny empties the list entirely. */}
      {awaiting.length > 0 && (
        <div className={`casino-yaml-missing${blocking ? ' blocking' : ''}`}>
          <div className="casino-yaml-missing-head"
               title={`Nothing is stored for ${awaiting.length === 1 ? 'this seat' : 'these seats'}, so ${awaiting.length === 1 ? 'it has' : 'they have'} no row in the list below.`}>
            {blocking
              ? <>⛔ {awaiting.length} config{awaiting.length === 1 ? '' : 's'} outstanding
                  <span className="casino-yaml-list-note">
                    {' '}· all that is holding the room up
                  </span>
                  {blockingExtra}</>
              : <>⚠ {awaiting.length} config{awaiting.length === 1 ? '' : 's'} not in yet
                  <span className="casino-yaml-list-note">
                    {' '}· nothing to chase until {pendingUntil}
                  </span></>}
          </div>
          {awaiting.map(row => (
            <div key={row.playerId} className="casino-yaml-missing-row">
              <span className="casino-yaml-name" title={row.playerName}>
                {playerHandle(gameState?.players, row.playerId, row.playerName)}
              </span>
              <span className={`casino-yaml-missing-tag ${row.reason}`}>
                {row.reason === 'denied' ? 'DENIED · AWAITING RESUBMIT' : 'NOT SUBMITTED'}
              </span>
              {row.reason === 'denied' && row.deniedAt != null && (
                <span className="casino-yaml-missing-when">
                  {fmtDayClock((now - row.deniedAt) / 1000)} ago
                </span>
              )}
              {row.reason === 'denied' && row.deniedReason && (
                <span className="casino-yaml-missing-why" title="Reason shown to the player">
                  “{row.deniedReason}”
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {/* Once the host locks the room the configs behind it are locked in too —
          they have been read, verified and generated from — so the download is
          hidden with the rest of the room panel. Unlock to fetch them again. */}
      {locked ? null : yamls === null ? (
        <button className="dash-action-btn" disabled={loading} onClick={fetchList}>
          {loading ? 'Loading…' : '⬇ Player YAMLs'}
        </button>
      ) : yamls.length === 0 ? (
        <span className="dash-empty" style={{ padding: 0 }}>No YAMLs uploaded yet.</span>
      ) : (
        <div className="casino-yaml-list">
          <div className="casino-yaml-head">
            <button className="casino-yaml-collapse" onClick={collapse} aria-expanded
                    title="Collapse — reopening fetches the configs again">
              <span className="admin-slots-caret">▾</span>
              {yamls.length} YAML{yamls.length === 1 ? '' : 's'} uploaded
              {/* Names the sheet the NEW/OLD flags below are judged against, so the
                  badges never have to be taken on trust after a list changes. */}
              <span className="casino-yaml-list-note"> · vs. {currentApList().label} list</span>
            </button>
            <button className="dash-action-btn" onClick={downloadZip}>⬇ All (.zip)</button>
          </div>
          {yamls.map((y, i) => {
            const here = seated ? seated(y.uid) : true;
            // Screened here in the host's own browser from the downloaded config —
            // the player's submit gate blocks reject-level PB, so anything flagged
            // here (esp. a ⛔) slipped past the client and is worth a look / deny.
            const pb = checkProgressionBalancing(y.text);
            // A hint or priority aimed at Everything / Everywhere. The player's
            // submit gate blocks it too, so a badge here means the file changed
            // under us or the block was bypassed — either way it is a deny, not a
            // judgement call: there is no version of this you grant by exception.
            const blanket = checkBlanketTargets(y.text);
            // Keymaster's Keep or a Manual. Blocked at the player's submit too, so
            // this mostly catches configs sent in before the block existed.
            const banned = checkBannedGames(y.text);
            // Settings over this player's caps (inventory / locations / hints).
            // Judged against THEIR limits and advisory on both sides: the player was
            // warned at attach and let through, since exceptions are yours to grant.
            const caps = summarizeLimitFindings(
              checkYamlLimits(y.text, yamlLimitsForPlayer(gameState?.players?.[y.uid])),
            );
            // The APworlds this seat still costs the host before the room can be
            // generated: NEW = never downloaded, OLD = off an earlier sheet.
            const { brandNew, outdated } = gameNoveltyInYaml(y.text, sourced);
            return (
            <div key={y.uid} className="casino-yaml-row">
              <span className="casino-yaml-name" title={y.playerName}>
                {playerHandle(gameState?.players, y.uid, y.playerName)}
                {!here && (
                  <span className="casino-yaml-left"
                        title="No longer on this world. A kick keeps the config, since it may describe a slot still in play — check before building the room from it.">
                    LEFT
                  </span>
                )}
                <FetchBadge kind="new" games={brandNew} />
                <FetchBadge kind="old" games={outdated} />
                {pb.map((f, j) => (
                  <span key={j} className={`casino-yaml-pb ${f.severity}`}
                        title={`${f.world}: ${f.message}`}>
                    {f.severity === 'reject' ? '⛔' : '⚠'} PB {f.value}
                  </span>
                ))}
                {banned.map((f, j) => (
                  <span key={`bg${j}`} className="casino-yaml-blanket"
                        title={`${f.world}: "${f.game}" is not an allowed game.`}>
                    ⛔ {f.short}
                  </span>
                ))}
                {blanket.map((f, j) => (
                  <span key={`bt${j}`} className="casino-yaml-blanket"
                        title={`${f.world}: ${f.message}`}>
                    ⛔ {f.short} {f.value}
                  </span>
                ))}
                {caps.map(c => (
                  <span key={c.key} className="casino-yaml-cap"
                        title={`${c.worlds.join(', ')} — ${c.label}: ${c.count} (limit ${c.cap} for this player). Over the cap is allowed by exception; nothing blocked it.`}>
                    ⚠ {c.short} {c.count}/{c.cap}
                  </span>
                ))}
              </span>
              <span className="casino-yaml-acts">
                {/* ︎ = text-presentation selector: renders the glyph monochrome so it takes the CSS tint. */}
                <button className="dash-tile-link" title={`Download ${names[i]}`}
                        onClick={() => downloadText(names[i], y.text)}>{'⬇︎'}</button>
                {!here ? null : confirmDeny === y.uid ? (
                  <span className="casino-yaml-deny-confirm">
                    <input className="casino-yaml-reason" placeholder="Reason (optional — shown to player)"
                           value={denyReason} autoFocus
                           onChange={e => setDenyReason(e.target.value)}
                           onKeyDown={e => { if (e.key === 'Enter') doDeny(y.uid); if (e.key === 'Escape') setConfirmDeny(null); }} />
                    <button className="dash-action-btn danger" onClick={() => doDeny(y.uid)}>Deny</button>
                    <button className="dash-action-btn" onClick={() => setConfirmDeny(null)}>Cancel</button>
                  </span>
                ) : (
                  <button className="dash-tile-link deny" title="Deny — invalidate this config and require a resubmit"
                          onClick={() => openDeny(y.uid)}>{'⛔︎'}</button>
                )}
              </span>
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
