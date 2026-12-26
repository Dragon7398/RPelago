import { useState } from 'react';
import { ADV_ICONS } from '../../lib/constants';
import { normalizeSlots, claimRefusal } from '../../lib/slotHelpers';
import { resolveNameColor } from './lbHelpers';
import { AdvStatusIcons, AdvSlotBlock, AdvFeatIcons } from './AdvRow';
import PublicSlotsList from './PublicSlotsList';
import ClaimableSlots from './ClaimableSlots';
import ConfigResubmit from './ConfigResubmit';
import { useGameState } from '../../contexts/GameStateContext';
import type { Tile, TileAdventurer, AdvClass, AdvSlot, Player, Adventurer, AuthUser, AdvStatusNote } from '../../types';

interface Props {
  tile: Tile;
  coord: string;
  advEntries: TileAdventurer[];
  user: AuthUser | null;
  players: Record<string, Player>;
  alreadySent: boolean;
  freeAdvs: Adventurer[];
  claimingSlotKey: string | null;
  setClaimingSlotKey: (key: string | null) => void;
  onClaimSlot: (slotKey: string, slots: AdvSlot[], advId: string) => Promise<void>;
}

function formatNoteTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function AdvNoteEditor({ note, isOwner, coord, advId }: {
  note: AdvStatusNote | undefined;
  isOwner: boolean;
  coord: string;
  advId: string;
}) {
  const { setAdventurerStatusNote } = useGameState();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  if (!isOwner && !note) return null;

  const handleEdit = () => {
    setDraft(note?.text ?? '');
    setEditing(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await setAdventurerStatusNote(coord, advId, draft.trim() || null);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <div className="lb-adv-note-editor">
        <textarea
          className="lb-adv-note-input"
          value={draft}
          onChange={e => setDraft(e.target.value)}
          maxLength={280}
          placeholder="Leave a status note for your team..."
          rows={2}
          autoFocus
        />
        <div className="lb-adv-note-actions">
          <span className="lb-adv-note-chars">{draft.length}/280</span>
          <button className="lb-adv-note-cancel" onClick={() => setEditing(false)} disabled={saving}>Cancel</button>
          <button className="lb-adv-note-save" onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="lb-adv-note">
      {note ? (
        <>
          <span className="lb-adv-note-text">{note.text}</span>
          <span className="lb-adv-note-meta">
            <span className="lb-adv-note-time">{formatNoteTime(note.timestamp)}</span>
            {isOwner && <button className="lb-adv-note-edit" onClick={handleEdit}>Edit</button>}
          </span>
        </>
      ) : (
        isOwner && <button className="lb-adv-note-add" onClick={handleEdit}>+ Add note</button>
      )}
    </div>
  );
}

export default function InProgressState({
  tile, coord, advEntries, user, players, alreadySent, freeAdvs,
  claimingSlotKey, setClaimingSlotKey, onClaimSlot,
}: Props) {
  const isBifurcated = tile.traits?.['bifurcated'] !== undefined;

  if (!isBifurcated) {
    return (
      <>
        {tile.link && (
          <div className="lb-archipelago-link">
            <a href={tile.link} target="_blank" rel="noopener noreferrer">🗺 Open Archipelago Game →</a>
          </div>
        )}
        {advEntries.length > 0 && (
          <div className="lb-adv-list">
            {advEntries.map(entry => (
              <div key={entry.advId} className={`lb-adv-entry${entry.owner === user?.id ? ' you' : ''}`}>
                <div className="lb-adv-row">
                  <span className="lb-adv-owner" style={{ color: resolveNameColor(players[entry.owner]?.nameColor) }}>
                    {entry.ownerName}
                    {entry.owner === user?.id && <span className="gm-you-tag">YOU</span>}
                    {players[entry.owner]?.discordHandle && (
                      <span className="lb-adv-discord">@{players[entry.owner].discordHandle}</span>
                    )}
                  </span>
                  <AdvFeatIcons playerId={entry.owner} players={players} />
                  <AdvStatusIcons advId={entry.advId} tile={tile} inventory={players[entry.owner]?.inventory ?? {}} />
                  <span className="lb-adv-secondary">
                    <span className="lb-adv-icon">{ADV_ICONS[entry.cls as AdvClass] ?? '⚔️'}</span>
                    <span className="lb-adv-name">{entry.name}</span>
                    <span className="lb-adv-class">{entry.cls}</span>
                  </span>
                </div>
                <AdvSlotBlock entry={entry} tile={tile} coord={coord} isOwner={entry.owner === user?.id} live />
                <AdvNoteEditor note={entry.statusNote} isOwner={entry.owner === user?.id} coord={coord} advId={entry.advId} />
                {user && entry.owner === user.id && players[user.id] && (
                  <ConfigResubmit tile={tile} coord={coord} entry={entry} player={players[user.id]} uid={user.id} />
                )}
              </div>
            ))}
          </div>
        )}
      </>
    );
  }

  // Bifurcated path
  const allPubSlots      = normalizeSlots(tile.publicSlots as AdvSlot[] | Record<string, AdvSlot> | undefined);
  const claimableEntries = Object.entries(tile.claimableSlots ?? {}) as [string, AdvSlot[] | Record<string, AdvSlot>][];

  const renderRoom = (roomNum: 1 | 2, label: string, link: string | undefined) => {
    const roomAdvs  = advEntries.filter(e => (e.room ?? 1) === roomNum);
    const roomPub   = allPubSlots.filter(s => (s.room ?? 1) === roomNum);
    const roomClaim = claimableEntries.filter(([, rawVal]) => {
      const arr = normalizeSlots(rawVal as AdvSlot[] | Record<string, AdvSlot>);
      return (arr[0]?.room ?? 1) === roomNum;
    });
    return (
      <div className="lb-bifurcated-room">
        <div className="lb-room-header">{label}</div>
        {link && (
          <div className="lb-archipelago-link">
            <a href={link} target="_blank" rel="noopener noreferrer">🗺 Open Archipelago Game →</a>
          </div>
        )}
        {roomAdvs.length > 0 && (
          <div className="lb-adv-list">
            {roomAdvs.map(entry => (
              <div key={entry.advId} className={`lb-adv-entry${entry.owner === user?.id ? ' you' : ''}`}>
                <div className="lb-adv-row">
                  <span className="lb-adv-owner" style={{ color: resolveNameColor(players[entry.owner]?.nameColor) }}>
                    {entry.ownerName}
                    {entry.owner === user?.id && <span className="gm-you-tag">YOU</span>}
                    {players[entry.owner]?.discordHandle && (
                      <span className="lb-adv-discord">@{players[entry.owner].discordHandle}</span>
                    )}
                  </span>
                  <AdvFeatIcons playerId={entry.owner} players={players} />
                  <AdvStatusIcons advId={entry.advId} tile={tile} inventory={players[entry.owner]?.inventory ?? {}} />
                  <span className="lb-adv-secondary">
                    <span className="lb-adv-icon">{ADV_ICONS[entry.cls as AdvClass] ?? '⚔️'}</span>
                    <span className="lb-adv-name">{entry.name}</span>
                    <span className="lb-adv-class">{entry.cls}</span>
                  </span>
                </div>
                <AdvSlotBlock entry={entry} tile={tile} coord={coord} isOwner={entry.owner === user?.id} live />
                <AdvNoteEditor note={entry.statusNote} isOwner={entry.owner === user?.id} coord={coord} advId={entry.advId} />
                {user && entry.owner === user.id && players[user.id] && (
                  <ConfigResubmit tile={tile} coord={coord} entry={entry} player={players[user.id]} uid={user.id} />
                )}
              </div>
            ))}
          </div>
        )}
        <PublicSlotsList slots={roomPub} />
        <ClaimableSlots
          entries={roomClaim}
          user={user}
          alreadySent={alreadySent}
          freeAdvs={freeAdvs}
          refusal={claimRefusal(tile, user ? players[user.id] : null)}
          claimingSlotKey={claimingSlotKey}
          setClaimingSlotKey={setClaimingSlotKey}
          onClaimSlot={onClaimSlot}
        />
      </div>
    );
  };

  return (
    <>
      {renderRoom(1, 'Room 1', tile.link || undefined)}
      {renderRoom(2, 'Room 2', tile.link2 || undefined)}
    </>
  );
}
