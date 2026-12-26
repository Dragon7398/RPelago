import type { ReactNode } from 'react';
import type { AdvSlot } from '../../types';
import { isSlotDone } from '../../lib/slotHelpers';

/** "XP: +5" / "Gold: -10"; nothing at all for zero or unset. */
function bonusText(label: string, value: number | undefined): string {
  if (!value) return '';
  return `${label}: ${value > 0 ? '+' : ''}${value}`;
}

/**
 * One slot as display-only text: what every admin slot editor renders in place of
 * its inputs while the world is 🔒 locked. The host unlocks to change anything.
 *
 * The bonus cells render even when blank so the columns line up between rows.
 */
export function LockedSlotRow({ slot, warn, children }: {
  slot: AdvSlot;
  /** Leading marker, e.g. the "not found in the room" warning. */
  warn?: ReactNode;
  /** Trailing read-only extras, e.g. the merc tag. */
  children?: ReactNode;
}) {
  const status = slot.status ?? 'Unstarted';
  return (
    <div className="admin-slot-row locked">
      {warn}
      <span className="admin-slot-text name">{slot.name}</span>
      <span className="admin-slot-text">{slot.game}</span>
      <span className="admin-slot-text details">{slot.details}</span>
      <span className="admin-slot-bonus">{bonusText('XP', slot.bonusXP)}</span>
      <span className="admin-slot-bonus">{bonusText('Gold', slot.bonusGold)}</span>
      <span className={`slot-status-badge ss-${status.replace('%', 'pct').replace('-', '')}`}>{status}</span>
      {children}
    </div>
  );
}

/** "2/5 Done" for a player's header. Counts exactly the slots a locked list hides. */
export function DoneTally({ slots }: { slots: readonly AdvSlot[] }) {
  if (slots.length === 0) return null;
  const done = slots.filter(isSlotDone).length;
  return (
    <span className="admin-slot-done-tally"
          title="Slots that are Done (100% and goaled). They are hidden while locked; unlock to see them.">
      {done}/{slots.length} Done
    </span>
  );
}
