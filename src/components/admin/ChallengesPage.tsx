import { useState, useEffect } from 'react';
import { useGameState } from '../../contexts/GameStateContext';
import { TILE_TYPES, FEATS } from '../../lib/constants';
import { typeKeyForCoord } from '../../lib/tileGen';
import { rolledTargets } from '../../lib/traits';
import { getPlayerFeatIds, releasesClaimsEarly } from '../../lib/gameLogic';
import type { TileAdventurer, SlotStatus } from '../../types';
import { isSlotDone, slotsFromEntry } from '../../lib/slotHelpers';
import { tileReadyToComplete, tileSeatsAwaitingConfig, tileConfigsBlockRoom } from '../../lib/missionLogic';
import RoomPeek from './statusReportPage/RoomPeek';
import YamlReviewPanel from './YamlReview';
import { DoneTally } from './LockedSlotRow';
import { useSeason } from '../../contexts/SeasonContext';
import { setTileTracker, setTileTracker2, setTileCheese, setTileCheese2, fetchCheesetrackerId, fetchCheeseDetails, adminUpdateAdvSlotStatus, adminUpdatePublicSlotStatus, adminUpdateAdvSlotActivity, adminUpdatePublicSlotActivity, adminUpdateAdvSlotName, adminUpdatePublicSlotName, freeAdventurer, adminGetChallengeYamls, adminDenyChallengeYaml } from '../../firebase/db';
import { fetchRoomStatus, extractApSlotName, parseCheeseTs, deriveSlotStatus, resolveNumberedSlotName } from '../../lib/archipelagoApi';

interface TileBadgeInfo {
  cursed: boolean;
  stunning: boolean;
  taunt: boolean;
  stunnedAdvIds: string[];
  tauntedAdvIds: string[];
  thiefAdvIds:   string[];
}

function AdvSlotList({ entry, players, mismatchedNames, tileBadges, locked }: {
  entry: TileAdventurer;
  players: Record<string, import('../../types').Player>;
  mismatchedNames?: Set<string>;
  tileBadges?: TileBadgeInfo;
  /** Tile is 🔒 locked: tally the finished slots in the header and hide their rows. */
  locked: boolean;
}) {
  const slots   = slotsFromEntry(entry);
  const featIds = getPlayerFeatIds(players[entry.owner]?.feats);
  const hasRing = (players[entry.owner]?.inventory?.['ring_of_resistance'] ?? 0) > 0;

  const badges: { label: string; cls: string }[] = [];
  if (tileBadges) {
    if (tileBadges.cursed) {
      badges.push(hasRing
        ? { label: 'Resist', cls: 'dtb-resist' }
        : { label: 'Cursed', cls: 'dtb-cursed' });
    }
    if (tileBadges.stunning && tileBadges.stunnedAdvIds.includes(entry.advId)) {
      badges.push(hasRing
        ? { label: 'Resist', cls: 'dtb-resist' }
        : { label: 'Stunned', cls: 'dtb-stunned' });
    }
    if (tileBadges.taunt && tileBadges.tauntedAdvIds.includes(entry.advId)) {
      badges.push({ label: 'Taunt', cls: 'dtb-taunt' });
    }
  }

  return (
    <div className="dash-adv-entry">
      <span className="dash-player-tag">
        {entry.ownerName}
        {locked && <DoneTally slots={slots} />}
        {entry.yamlDenied && (
          <span className="casino-deny-badge" title="Config denied — awaiting the player's resubmit">⛔ resubmit pending</span>
        )}
        {badges.map((b, i) => (
          <span key={i} className={`dash-trait-badge ${b.cls}`}>{b.label}</span>
        ))}
        {featIds.length > 0 && (
          <span className="dash-feat-icons">
            {featIds.map(id => {
              const def = FEATS.find(f => f.id === id);
              return def ? (
                <span key={id} className="dash-feat-icon" title={def.name + ': ' + def.description}>
                  {def.icon}
                </span>
              ) : null;
            })}
          </span>
        )}
      </span>
      {slots.length > 0 ? (
        <div className="dash-adv-slots">
          {slots.map((s, i) => locked && isSlotDone(s) ? null : (
            <div key={i} className="dash-adv-slot-row">
              {mismatchedNames?.has(s.name) && (
                <span className="ap-sync-warn" title="Slot name not found in Archipelago room">⚠</span>
              )}
              <span className="dash-adv-slot-name">{s.name}</span>
              <span className="dash-adv-slot-sep">—</span>
              <span className="dash-adv-slot-game">{s.game}</span>
              {s.status && <span className={`slot-status-badge ss-${s.status.replace('%', 'pct').replace('-', '')}`}>{s.status}</span>}
            </div>
          ))}
        </div>
      ) : (
        <div className="dash-adv-no-game">No game currently set</div>
      )}
      {entry.statusNote && (
        <div className="dash-adv-note">
          <span className="dash-adv-note-text">{entry.statusNote.text}</span>
          <span className="dash-adv-note-time">
            {new Date(entry.statusNote.timestamp).toLocaleString(undefined, {
              month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
            })}
          </span>
        </div>
      )}
    </div>
  );
}

interface TileCardProps {
  coord: string;
  tile: import('../../types').Tile;
  players: Record<string, import('../../types').Player>;
  navigateToMap: (coord: string) => void;
  variant: 'available' | 'inprogress';
  onKick: (advId: string, ownerId: string) => void;
}

function TileCard({ coord, tile, players, navigateToMap, variant, onKick }: TileCardProps) {
  const typeKey      = typeKeyForCoord(coord);
  const info         = TILE_TYPES[typeKey] ?? TILE_TYPES.battle;
  const advs         = Object.values(tile.adventurers ?? {});
  const isBifurcated = tile.traits?.['bifurcated'] !== undefined;
  // Set on the Map page, which is also where it is lifted.
  const locked       = tile.slotsLocked ?? false;
  const needsRoom    = variant === 'available'
    ? (tile.required > 0 && advs.length >= tile.required)
    : !tile.link;
  // Shared with the mission board's "ready to settle" — this used to be an inline
  // copy over `adventurers` alone, which showed ✓ on a tile still holding an
  // ungoaled public slot or an unclaimed vacated one.
  const readyToComplete = variant === 'inprogress' && tileReadyToComplete(tile);

  // Configs — the challenge twin of the casino table's review (map plan §0.5.4).
  // Only a season that collects them at join can owe one: an archived season's
  // adventurers never submitted anything, and would all read as NOT SUBMITTED.
  const collectsConfigs = useSeason().season?.writable ?? false;
  const owed            = collectsConfigs ? tileSeatsAwaitingConfig(tile) : [];
  // Mirrors missionPendingAction's `configs` arm: while a seat owes a config,
  // generating the room is wasted work, so that — not "make the room" — is the
  // thing the header tells the host.
  const configsBlock    = collectsConfigs && tileConfigsBlockRoom(tile);
  // Bumped when a sync reaches the room, remounting (and so folding away) the
  // config list — the mission card does the same: the configs have done their job.
  const [yamlCollapse, setYamlCollapse] = useState(0);

  const [peekOpen, setPeekOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // Ticks while something on the card reads the clock: the peek's timers, or a
  // denied config's "Nh ago".
  const clockLive = peekOpen || owed.length > 0;
  useEffect(() => {
    if (!clockLive) return;
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [clockLive]);
  const togglePeek = () => { setNow(Date.now()); setPeekOpen(o => !o); };

  const [syncing1, setSyncing1] = useState(false);
  const [syncing2, setSyncing2] = useState(false);
  const [mismatched1, setMismatched1] = useState<Set<string>>(new Set());
  const [mismatched2, setMismatched2] = useState<Set<string>>(new Set());

  const tileBadges: TileBadgeInfo | undefined = variant === 'inprogress' ? {
    cursed:       tile.traits?.['cursed']   !== undefined,
    stunning:     tile.traits?.['stunning'] !== undefined,
    taunt:        tile.traits?.['taunt']    !== undefined,
    stunnedAdvIds: rolledTargets(tile, 'stunned'),
    tauntedAdvIds: rolledTargets(tile, 'taunted'),
    thiefAdvIds:   rolledTargets(tile, 'thief'),
  } : undefined;

  const handleSync = async (room: 1 | 2) => {
    const roomLink = room === 1 ? tile.link : tile.link2;
    if (!roomLink) return;
    const setSyncing = room === 1 ? setSyncing1 : setSyncing2;
    const setMismatched = room === 1 ? setMismatched1 : setMismatched2;
    const roomAdvs = isBifurcated ? advs.filter(a => (a.room ?? 1) === room) : advs;
    setSyncing(true);
    try {
      const status = await fetchRoomStatus(roomLink);
      setYamlCollapse(k => k + 1);
      const apNames = status.players.map(([name]: [string, string]) => name);
      // A `{NUMBER}` name never matches the room as typed — AP expanded the token at
      // generation. Adopt the generated name when it's unambiguous; anything still
      // holding a token falls through to the mismatch list for the host to map.
      const advSlots = roomAdvs.map(adv => ({ adv, slots: (adv.slots ?? []).map(s => ({ ...s })) }));
      for (const { adv, slots } of advSlots) {
        for (let i = 0; i < slots.length; i++) {
          const real = resolveNumberedSlotName(slots[i].name, apNames);
          if (!real) continue;
          slots[i].name = real;
          await adminUpdateAdvSlotName(coord, adv.advId, i, real);
        }
      }
      const pubSlots = (tile.publicSlots ?? []).map(s => ({ ...s }));
      for (let i = 0; i < pubSlots.length; i++) {
        if (isBifurcated && pubSlots[i].room && pubSlots[i].room !== room) continue;
        const real = resolveNumberedSlotName(pubSlots[i].name, apNames);
        if (!real) continue;
        pubSlots[i].name = real;
        await adminUpdatePublicSlotName(coord, i, real);
      }
      const apNameSet = new Set(apNames);
      const allSlots = advSlots.flatMap(a => a.slots);
      const mismatched = new Set(allSlots.map(s => s.name).filter(n => n && !apNameSet.has(n)));
      setMismatched(mismatched);
      if (status.tracker) {
        await (room === 1 ? setTileTracker(coord, status.tracker) : setTileTracker2(coord, status.tracker));
        try {
          const cheeseId = await fetchCheesetrackerId(status.tracker);
          await (room === 1 ? setTileCheese(coord, cheeseId) : setTileCheese2(coord, cheeseId));
          try {
            const games = await fetchCheeseDetails(cheeseId);
            const statusMap = new Map<string, SlotStatus>();
            const timeMap = new Map<string, { lastChecked: number | null; lastActivity: number | null }>();
            for (const g of games) {
              const key = extractApSlotName(g.name);
              const s = deriveSlotStatus(g);
              if (s) statusMap.set(key, s);
              timeMap.set(key, { lastChecked: parseCheeseTs(g.last_checked), lastActivity: parseCheeseTs(g.last_activity) });
            }
            for (const { adv, slots } of advSlots) {
              for (let i = 0; i < slots.length; i++) {
                const newStatus = statusMap.get(slots[i].name);
                if (newStatus) await adminUpdateAdvSlotStatus(coord, adv.advId, i, newStatus);
                const t = timeMap.get(slots[i].name);
                if (t) await adminUpdateAdvSlotActivity(coord, adv.advId, i, t.lastChecked, t.lastActivity);
              }
              if (
                slots.length > 0 &&
                slots.every(s => {
                  const resolved = statusMap.get(s.name) ?? s.status;
                  return resolved === 'Done' || resolved === '100%' || resolved === 'Goaled';
                }) &&
                players[adv.owner]?.adventurers?.[adv.advId]?.busyTile === coord &&
                // Restricted players don't get an adventurer back early — the
                // tile's completion frees it instead.
                releasesClaimsEarly(players[adv.owner])
              ) await freeAdventurer(adv.owner, adv.advId);
            }
            for (let i = 0; i < pubSlots.length; i++) {
              const ps = pubSlots[i];
              if (isBifurcated && ps.room && ps.room !== room) continue;
              const newStatus = statusMap.get(ps.name);
              if (newStatus) await adminUpdatePublicSlotStatus(coord, i, newStatus);
              const t = timeMap.get(ps.name);
              if (t) await adminUpdatePublicSlotActivity(coord, i, t.lastChecked, t.lastActivity);
            }
          } catch { /* cheese details fetch is best-effort */ }
        } catch {
          // cheese fetch is best-effort
        }
      }
    } catch (err) {
      console.error('AP sync failed:', err);
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="dash-tile-card">
      <div className="dash-tile-header">
        <span className="dash-tile-icon">{info.icon}</span>
        <span className="dash-tile-name">{tile.name || coord}</span>
        <button className="dash-tile-coord-link" onClick={() => navigateToMap(coord)}>{coord}</button>
        {locked && (
          <span className="admin-room-lock" title="Slots locked: finished slots and Kick are hidden. Unlock on the Map page.">🔒</span>
        )}
        {configsBlock ? (
          <span className="dash-room-warn"
                title={`${owed.length} config${owed.length === 1 ? '' : 's'} outstanding — wait for ${owed.length === 1 ? 'it' : 'them'} before generating the room`}>⛔</span>
        ) : needsRoom && (
          <span className="dash-room-warn" title={variant === 'available' ? 'Challenge is full — create a room and transition to In Progress' : 'Challenge is In Progress but has no room URL'}>⚠</span>
        )}
        {readyToComplete && (
          <span className="dash-complete-ready" title="All slots are Goaled/Done — ready to mark Complete">✓</span>
        )}
        {variant === 'available' ? (
          <span className={`dash-tile-slots${tile.required > 0 && advs.length >= tile.required ? ' full' : ''}`}>
            {tile.required > 0 && advs.length >= tile.required ? '✓' : '○'} {advs.length}/{tile.required}
          </span>
        ) : (
          <>
            {!isBifurcated && tile.link && (
              <a className="dash-tile-link" href={tile.link} target="_blank" rel="noopener noreferrer" title="Open Archipelago link">
                🔗
              </a>
            )}
            {!isBifurcated && tile.tracker && (
              <a className="dash-tile-link" href={`https://archipelago.gg/tracker/${tile.tracker}`} target="_blank" rel="noopener noreferrer" title="Open Archipelago tracker">
                📊
              </a>
            )}
            {!isBifurcated && tile.cheese && (
              <a className="dash-tile-link" href={`https://cheesetrackers.theincrediblewheelofchee.se/tracker/${tile.cheese}`} target="_blank" rel="noopener noreferrer" title="Open Cheesetracker">
                🧀
              </a>
            )}
            {!isBifurcated && tile.link && (
              <button
                className="dash-copy-room-btn"
                onClick={() => {
                  const title = tile.name ? `${coord} - ${tile.name}` : coord;
                  const advList = Object.values(tile.adventurers ?? {});
                  const handles = advList.map(adv => {
                    const p = players[adv.owner];
                    return '@' + (p?.discordHandle ?? p?.displayName ?? adv.ownerName);
                  }).join(' ');
                  let text = `New room generated:  ${title}!\n${tile.link}`;
                  if (tile.tracker) text += `\nhttps://archipelago.gg/tracker/${tile.tracker}`;
                  if (tile.cheese) text += `\nhttps://cheesetrackers.theincrediblewheelofchee.se/tracker/${tile.cheese} (optional)`;
                  text += `\n${handles}`;
                  const pubSlots = tile.publicSlots ?? [];
                  if (pubSlots.length > 0) {
                    const slotLines = pubSlots.map(s =>
                      `\`\`${s.name}\`\`: ${s.game}${s.details ? ` [${s.details}]` : ''}`
                    ).join('\n');
                    text += `\n\nThis world has the following Public slots.  These are available for anyone to play, whether they are on this tile or not:\n${slotLines}`;
                  }
                  navigator.clipboard.writeText(text);
                }}
              >Copy Room Text</button>
            )}
            {!isBifurcated && tile.link && (
              <button className="dash-copy-room-btn ap-sync-btn" onClick={() => handleSync(1)} disabled={syncing1}>
                {syncing1 ? '…' : 'Sync'}
              </button>
            )}
          </>
        )}
        {variant === 'inprogress' && (
          <button
            className="dash-tile-link dash-peek-btn"
            aria-expanded={peekOpen}
            onClick={togglePeek}
            title={peekOpen ? 'Hide room detail' : 'Room detail — slot progress, timers, notes, pace'}
          >🔍</button>
        )}
      </div>
      {peekOpen && <RoomPeek kind="tile" id={coord} now={now} />}
      {advs.length > 0 && (
        <div className="dash-tile-advs">
          {isBifurcated ? (
            ([1, 2] as const).map(roomNum => {
              const roomAdvs    = advs.filter(a => (a.room ?? 1) === roomNum);
              const roomLink       = roomNum === 1 ? tile.link    : tile.link2;
              const roomTracker    = roomNum === 1 ? tile.tracker : tile.tracker2;
              const roomCheese     = roomNum === 1 ? tile.cheese  : tile.cheese2;
              const roomSyncing    = roomNum === 1 ? syncing1     : syncing2;
              const roomMismatched = roomNum === 1 ? mismatched1  : mismatched2;
              return (
                <div key={roomNum} className="dash-room-group">
                  <div className="dash-room-group-header">
                    <span>Room {roomNum}</span>
                    {variant === 'inprogress' && (
                      <span className="dash-room-header-controls">
                        {roomLink && (
                          <a className="dash-tile-link" href={roomLink} target="_blank" rel="noopener noreferrer" title={`Open Archipelago link (Room ${roomNum})`}>🔗</a>
                        )}
                        {roomTracker && (
                          <a className="dash-tile-link" href={`https://archipelago.gg/tracker/${roomTracker}`} target="_blank" rel="noopener noreferrer" title={`Open tracker (Room ${roomNum})`}>📊</a>
                        )}
                        {roomCheese && (
                          <a className="dash-tile-link" href={`https://cheesetrackers.theincrediblewheelofchee.se/tracker/${roomCheese}`} target="_blank" rel="noopener noreferrer" title={`Open Cheesetracker (Room ${roomNum})`}>🧀</a>
                        )}
                        {roomLink && (
                          <button
                            className="dash-copy-room-btn"
                            onClick={() => {
                              const base = tile.name ? `${coord} - ${tile.name}` : coord;
                              const title = `${base} - Room ${roomNum}`;
                              const handles = roomAdvs.map(adv => {
                                const p = players[adv.owner];
                                return '@' + (p?.discordHandle ?? p?.displayName ?? adv.ownerName);
                              }).join(' ');
                              let text = `New room generated:  ${title}!\n${roomLink}`;
                              if (roomTracker) text += `\nhttps://archipelago.gg/tracker/${roomTracker}`;
                              if (roomCheese) text += `\nhttps://cheesetrackers.theincrediblewheelofchee.se/tracker/${roomCheese} (optional)`;
                              text += `\n${handles}`;
                              const pubSlots = (tile.publicSlots ?? []).filter(s => !s.room || s.room === roomNum);
                              if (pubSlots.length > 0) {
                                const slotLines = pubSlots.map(s =>
                                  `\`\`${s.name}\`\`: ${s.game}${s.details ? ` [${s.details}]` : ''}`
                                ).join('\n');
                                text += `\n\nThis world has the following Public slots.  These are available for anyone to play, whether they are on this tile or not:\n${slotLines}`;
                              }
                              navigator.clipboard.writeText(text);
                            }}
                          >Copy Room Text</button>
                        )}
                        {roomLink && (
                          <button className="dash-copy-room-btn ap-sync-btn" onClick={() => handleSync(roomNum)} disabled={roomSyncing}>
                            {roomSyncing ? '…' : 'Sync'}
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                  {roomAdvs.map(adv => (
                    <div key={adv.advId} className="dash-adv-kickable">
                      <AdvSlotList entry={adv} players={players} mismatchedNames={roomMismatched} tileBadges={tileBadges} locked={locked} />
                      {!locked && (
                        <button
                          className={`dash-kick-btn${variant === 'inprogress' ? ' dash-kick-btn--takeover' : ''}`}
                          title={variant === 'inprogress' ? 'Kick Adventurer and open their slot for a replacement' : 'Remove Adventurer from this tile'}
                          onClick={() => onKick(adv.advId, adv.owner)}
                        >Kick</button>
                      )}
                    </div>
                  ))}
                  {roomAdvs.length === 0 && <div className="dash-room-empty">No players</div>}
                </div>
              );
            })
          ) : (
            advs.map(adv => (
              <div key={adv.advId} className="dash-adv-kickable">
                <AdvSlotList entry={adv} players={players} mismatchedNames={mismatched1} tileBadges={tileBadges} locked={locked} />
                {!locked && (
                  <button
                    className={`dash-kick-btn${variant === 'inprogress' ? ' dash-kick-btn--takeover' : ''}`}
                    title={variant === 'inprogress' ? 'Kick Adventurer and open their slot for a replacement' : 'Remove Adventurer from this tile'}
                    onClick={() => onKick(adv.advId, adv.owner)}
                  >Kick</button>
                )}
              </div>
            ))
          )}
        </div>
      )}
      {collectsConfigs && (
        <YamlReviewPanel
          key={yamlCollapse}
          label={tile.name ? `${coord} ${tile.name}` : coord}
          worldId={coord}
          now={now}
          load={() => adminGetChallengeYamls(coord)}
          deny={(uid, reason) => adminDenyChallengeYaml(coord, uid, reason)}
          awaiting={owed.map(({ playerId, adventurer, reason }) => ({
            playerId, reason,
            playerName:   adventurer.ownerName,
            deniedAt:     adventurer.yamlDeniedAt,
            deniedReason: adventurer.yamlDeniedReason,
          }))}
          blocking={configsBlock}
          pendingUntil="the challenge fills"
          // A kick keeps the departed player's config (map plan §0.5.8), so the list
          // can name someone no longer here. They are shown, tagged, and not deniable.
          seated={uid => advs.some(a => a.owner === uid)}
        />
      )}
    </div>
  );
}

export default function ChallengesPage({ navigateToMap }: { navigateToMap: (coord: string) => void }) {
  const { gameState, adminMapReset, adminKickAdventurer } = useGameState();
  if (!gameState) return null;

  const allTiles = Object.entries(gameState.tiles);

  const availableTiles = allTiles
    .filter(([, t]) => t.state === 'available')
    .sort(([a], [b]) => a.localeCompare(b));

  const inProgressTiles = allTiles
    .filter(([, t]) => t.state === 'inprogress')
    .sort(([a], [b]) => a.localeCompare(b));

  const hasActiveMission = Object.values(gameState.missions).some(
    m => m.state === 'forming' || m.state === 'inprogress'
  );
  const mapResetBlocked = inProgressTiles.length > 0 || hasActiveMission;

  return (
    <div className="dash-page">
      <h2 className="dash-page-title">⚔ Challenges</h2>

      <div className="dash-challenges-cols">
        {/* Available column */}
        <div className="dash-col">
          <div className="dash-col-header">
            <span>Available</span>
            <span className="dash-col-count">{availableTiles.length}</span>
          </div>
          {availableTiles.length === 0 ? (
            <div className="dash-empty">No available challenges.</div>
          ) : availableTiles.map(([coord, tile]) => (
            <TileCard
              key={coord} coord={coord} tile={tile} players={gameState.players}
              navigateToMap={navigateToMap} variant="available"
              onKick={(advId, ownerId) => {
                if (confirm(`Remove ${tile.adventurers[advId]?.ownerName} from ${tile.name || coord}? Their slot will be freed.`))
                  adminKickAdventurer(coord, advId, ownerId, false);
              }}
            />
          ))}
        </div>

        {/* In Progress column */}
        <div className="dash-col">
          <div className="dash-col-header">
            <span>In Progress</span>
            <span className="dash-col-count">{inProgressTiles.length}</span>
          </div>
          {inProgressTiles.length === 0 ? (
            <div className="dash-empty">No challenges in progress.</div>
          ) : inProgressTiles.map(([coord, tile]) => (
            <TileCard
              key={coord} coord={coord} tile={tile} players={gameState.players}
              navigateToMap={navigateToMap} variant="inprogress"
              onKick={(advId, ownerId) => {
                if (confirm(`Kick ${tile.adventurers[advId]?.ownerName} from ${tile.name || coord}? Their slot will be converted to an open slot for someone else to take over.`))
                  adminKickAdventurer(coord, advId, ownerId, true);
              }}
            />
          ))}
        </div>
      </div>

      <div className="dash-danger">
        <button
          className="dash-danger-btn"
          disabled={mapResetBlocked}
          title={mapResetBlocked ? 'Cannot reset while challenges or missions are in progress' : undefined}
          onClick={() => {
            if (confirm('Reset the map? Player XP, gold, and Adventurers are preserved. This cannot be undone.'))
              adminMapReset();
          }}
        >
          Map Reset
        </button>
      </div>
    </div>
  );
}
