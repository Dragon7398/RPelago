import { useState } from 'react';
import { SLOT_STATUSES } from '../../../lib/constants';
import { useGameState } from '../../../contexts/GameStateContext';
import { setTileSlotLock } from '../../../firebase/db';
import { isSlotDone, normalizeSlots } from '../../../lib/slotHelpers';
import type { Tile, AdvSlot, SlotStatus } from '../../../types';
import MercControl from '../../MercControl';
import { DoneTally, LockedSlotRow } from '../LockedSlotRow';

type SlotDraft = { name: string; game: string; details: string; status: SlotStatus; bonusXP: number; bonusGold: number };

interface UnassignedSlot { name: string; game: string }

interface Props {
  tile: Tile;
  selectedCoord: string;
  unassigned1?: UnassignedSlot[];
  unassigned2?: UnassignedSlot[];
  onConsumeUnassigned?: (room: 1 | 2, name: string) => void;
}

export default function AdvSlotEditor({ tile, selectedCoord, unassigned1, unassigned2, onConsumeUnassigned }: Props) {
  const { adminSetAdventurerSlots } = useGameState();
  const [slotDrafts, setSlotDrafts] = useState<Record<string, SlotDraft>>({});
  const [quickPick, setQuickPick] = useState<Record<string, string>>({});
  const locked = tile.slotsLocked ?? false;

  const entries      = Object.values(tile.adventurers ?? {});
  const isBifurcated = tile.traits?.['bifurcated'] !== undefined;
  if (entries.length === 0) return null;

  return (
    <>
      <div className="admin-detail-row" style={{ marginTop: '0.8rem', marginBottom: '0.4rem', alignItems: 'center' }}>
        <div className="admin-detail-label">SLOTS</div>
        <button className={`admin-slot-lock-btn${locked ? ' locked' : ''}`} onClick={() => setTileSlotLock(selectedCoord, !locked)}>
          {locked ? '🔒 LOCKED' : '🔓 LOCK'}
        </button>
      </div>
      {(isBifurcated ? ([1, 2] as const) : [null]).map(roomNum => {
        const roomEntries = roomNum === null ? entries : entries.filter(e => (e.room ?? 1) === roomNum);
        return (
          <div key={roomNum ?? 'all'} className={isBifurcated ? 'admin-room-group' : undefined}>
            {isBifurcated && <div className="admin-room-group-header">Room {roomNum}</div>}
            {roomEntries.map(entry => {
        const slots = normalizeSlots(entry.slots as AdvSlot[] | Record<string, AdvSlot> | undefined);
        const draft = slotDrafts[entry.advId] ?? { name: '', game: '', details: '', status: 'Unstarted' as SlotStatus, bonusXP: 0, bonusGold: 0 };
        const save  = (next: AdvSlot[]) => adminSetAdventurerSlots(selectedCoord, entry.advId, next);
        const advRoom: 1 | 2 = isBifurcated ? (entry.room ?? 1) : 1;
        const pool = advRoom === 2 ? (unassigned2 ?? []) : (unassigned1 ?? []);
        const pickedName = quickPick[entry.advId] ?? pool[0]?.name ?? '';
        return (
          <div key={entry.advId} className="admin-slot-adv">
            <div className="admin-slot-adv-header">
              <span className="admin-slot-adv-name">{entry.name}</span>
              <span className="admin-slot-adv-owner">{entry.ownerName}</span>
              {locked && <DoneTally slots={slots} />}
            </div>
            {slots.map((s, i) => {
              // The tag survives the lock; the hire / change / remove buttons don't.
              const merc = (
                <MercControl ownerId={entry.owner} slot={s} live={tile.state === 'inprogress'} casino={false} readOnly={locked}
                             ownerSlots={entries.filter(e => e.owner === entry.owner).flatMap(e =>
                               normalizeSlots(e.slots as AdvSlot[] | Record<string, AdvSlot> | undefined))}
                             target={{ kind: 'tile', coord: selectedCoord, advId: entry.advId, slotIndex: i }} />
              );
              // Skipped inside the map, not filtered beforehand: `i` is the stored index.
              if (locked) return isSlotDone(s) ? null : <LockedSlotRow key={i} slot={s}>{merc}</LockedSlotRow>;
              return (
              <div key={i} className="admin-slot-row">
                <input
                  className="admin-slot-edit-input"
                  key={`name-${entry.advId}-${i}-${s.name}`}
                  defaultValue={s.name}
                  placeholder="Slot name"
                  onBlur={e => {
                    const val = e.target.value.trim();
                    if (val && val !== s.name) save(slots.map((slot, j) => j === i ? { ...slot, name: val } : slot));
                  }}
                />
                <input
                  className="admin-slot-edit-input"
                  key={`game-${entry.advId}-${i}-${s.game}`}
                  defaultValue={s.game}
                  placeholder="Game"
                  onBlur={e => {
                    const val = e.target.value.trim();
                    if (val && val !== s.game) save(slots.map((slot, j) => j === i ? { ...slot, game: val } : slot));
                  }}
                />
                <input
                  className="admin-slot-edit-input"
                  key={`details-${entry.advId}-${i}-${s.details ?? ''}`}
                  defaultValue={s.details ?? ''}
                  placeholder="Details"
                  onBlur={e => {
                    const val = e.target.value.trim();
                    const cur = s.details ?? '';
                    if (val !== cur) {
                      const updated = { ...s };
                      if (val) updated.details = val; else delete updated.details;
                      save(slots.map((slot, j) => j === i ? updated : slot));
                    }
                  }}
                />
                <input
                  type="number" min={0} className="admin-bonus-input" placeholder="+XP"
                  key={`adv-xp-${entry.advId}-${i}-${s.bonusXP ?? 0}`}
                  defaultValue={s.bonusXP ?? 0}
                  onBlur={e => {
                    const val = parseInt(e.target.value) || 0;
                    const updated = { ...s };
                    if (val > 0) updated.bonusXP = val; else delete updated.bonusXP;
                    save(slots.map((slot, j) => j === i ? updated : slot));
                  }}
                />
                <input
                  type="number" min={0} className="admin-bonus-input" placeholder="+Gold"
                  key={`adv-gold-${entry.advId}-${i}-${s.bonusGold ?? 0}`}
                  defaultValue={s.bonusGold ?? 0}
                  onBlur={e => {
                    const val = parseInt(e.target.value) || 0;
                    const updated = { ...s };
                    if (val > 0) updated.bonusGold = val; else delete updated.bonusGold;
                    save(slots.map((slot, j) => j === i ? updated : slot));
                  }}
                />
                <select
                  className="admin-slot-status-select"
                  value={s.status ?? 'Unstarted'}
                  onChange={e => save(slots.map((slot, j) => j === i ? { ...slot, status: e.target.value as SlotStatus } : slot))}
                >
                  {SLOT_STATUSES.map(st => <option key={st} value={st}>{st}</option>)}
                </select>
                {merc}
                <button className="admin-slot-del" onClick={() => save(slots.filter((_, j) => j !== i))} title="Remove slot">✕</button>
              </div>
              );
            })}
            {!locked && pool.length > 0 && (
              <div className="admin-slot-add-row admin-slot-quickadd-row">
                <select
                  className="admin-slot-status-select admin-slot-quickadd-select"
                  value={pickedName}
                  onChange={e => setQuickPick(p => ({ ...p, [entry.advId]: e.target.value }))}
                >
                  {pool.map(s => (
                    <option key={s.name} value={s.name}>{s.name} — {s.game}</option>
                  ))}
                </select>
                <button
                  className="admin-slot-add-btn"
                  disabled={!pickedName}
                  onClick={() => {
                    const picked = pool.find(s => s.name === pickedName);
                    if (!picked) return;
                    save([...slots, { name: picked.name, game: picked.game, status: 'Unstarted' }]);
                    onConsumeUnassigned?.(advRoom, picked.name);
                    const remaining = pool.filter(s => s.name !== picked.name);
                    setQuickPick(p => ({ ...p, [entry.advId]: remaining[0]?.name ?? '' }));
                  }}
                >+ Add from Sync</button>
              </div>
            )}
            {!locked && <div className="admin-slot-add-row">
              <input className="admin-text-input" placeholder="Slot name" value={draft.name}
                onChange={e => setSlotDrafts(p => ({ ...p, [entry.advId]: { ...draft, name: e.target.value } }))} />
              <input className="admin-text-input" placeholder="Game" value={draft.game}
                onChange={e => setSlotDrafts(p => ({ ...p, [entry.advId]: { ...draft, game: e.target.value } }))} />
              <input className="admin-text-input" placeholder="Details (optional)" value={draft.details}
                onChange={e => setSlotDrafts(p => ({ ...p, [entry.advId]: { ...draft, details: e.target.value } }))} />
              <input type="number" min={0} className="admin-bonus-input" placeholder="+XP"
                value={draft.bonusXP || ''}
                onChange={e => setSlotDrafts(p => ({ ...p, [entry.advId]: { ...draft, bonusXP: parseInt(e.target.value) || 0 } }))} />
              <input type="number" min={0} className="admin-bonus-input" placeholder="+Gold"
                value={draft.bonusGold || ''}
                onChange={e => setSlotDrafts(p => ({ ...p, [entry.advId]: { ...draft, bonusGold: parseInt(e.target.value) || 0 } }))} />
              <select className="admin-slot-status-select" value={draft.status}
                onChange={e => setSlotDrafts(p => ({ ...p, [entry.advId]: { ...draft, status: e.target.value as SlotStatus } }))}>
                {SLOT_STATUSES.map(st => <option key={st} value={st}>{st}</option>)}
              </select>
              <button
                className="admin-slot-add-btn"
                disabled={!draft.name.trim() || !draft.game.trim()}
                onClick={() => {
                  const newSlot: AdvSlot = { name: draft.name.trim(), game: draft.game.trim(), status: draft.status };
                  if (draft.details.trim()) newSlot.details   = draft.details.trim();
                  if (draft.bonusXP > 0)    newSlot.bonusXP   = draft.bonusXP;
                  if (draft.bonusGold > 0)  newSlot.bonusGold = draft.bonusGold;
                  save([...slots, newSlot]);
                  setSlotDrafts(p => ({ ...p, [entry.advId]: { name: '', game: '', details: '', status: 'Unstarted', bonusXP: 0, bonusGold: 0 } }));
                }}
              >+ Add</button>
            </div>}
          </div>
        );
      })}
          </div>
        );
      })}
    </>
  );
}
