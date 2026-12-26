import { describe, it, expect } from 'vitest';
import { mergeResubmittedSlots, RESUBMIT_REFUSAL_TEXT } from '../../functions/src/resubmitSlots';

// A challenge resubmit REDECLARES the player's slots (a deny often means "that
// game can't be in this room"), so old and new are paired by position. What the
// game owns goes when the game changes; what the position owns — a merc, admin
// bonuses — stays. Anything that would silently shed a merc is refused instead.

const MERC = { playerId: 'm1', playerName: 'Merc', since: 1, by: 'p1' };

describe('mergeResubmittedSlots', () => {
  it('keeps an unchanged slot wholesale, refreshing only its details', () => {
    const prev = [{ name: 'a', game: 'G1', status: 'In-Progress', note: 'hi', lastActivity: 5, details: 'old' }];
    const r = mergeResubmittedSlots(prev, [{ name: 'a', game: 'G1', details: 'new' }]);
    expect(r).toEqual({ ok: true, slots: [{ ...prev[0], details: 'new' }] });
  });

  it('keeps the host’s details when the resubmit does not mention any', () => {
    // The player's form has no details field, so this is every real resubmit.
    const prev = [{ name: 'a', game: 'G1', details: 'host note' }];
    expect(mergeResubmittedSlots(prev, [{ name: 'a', game: 'G1' }])).toEqual({ ok: true, slots: prev });
  });

  it('drops details with the game they described', () => {
    const r = mergeResubmittedSlots([{ name: 'a', game: 'G1', details: 'about G1' }], [{ name: 'a', game: 'G2' }]);
    expect(r).toEqual({ ok: true, slots: [{ name: 'a', game: 'G2' }] });
  });

  it('stamps the seat’s room on every slot — kept, changed and added', () => {
    // A kick copies slots, not the seat, into claimableSlots, where a slot with no
    // room reads as Room 1.
    const prev = [{ name: 'a', game: 'G1', room: 2 }, { name: 'b', game: 'G2', room: 2 }];
    const next = [{ name: 'a', game: 'G1' }, { name: 'b', game: 'G9' }, { name: 'c', game: 'G3' }];
    const r = mergeResubmittedSlots(prev, next, 2);
    expect(r).toEqual({ ok: true, slots: next.map(s => ({ ...s, room: 2 })) });
  });

  it('adds no room key on an ordinary tile', () => {
    const r = mergeResubmittedSlots([{ name: 'a', game: 'G1' }], [{ name: 'a', game: 'G2' }], undefined);
    expect(r.ok && 'room' in r.slots[0]).toBe(false);
  });

  it('drops a changed slot’s game-bound fields but keeps the position’s', () => {
    const prev = [{ name: 'a', game: 'G1', status: 'Goaled', note: 'hi', bonusXP: 10, bonusGold: 20, merc: MERC }];
    const r = mergeResubmittedSlots(prev, [{ name: 'a', game: 'G2' }, { name: 'b', game: 'G3' }]);
    expect(r).toEqual({
      ok: true,
      slots: [
        { name: 'a', game: 'G2', bonusXP: 10, bonusGold: 20, merc: MERC },
        { name: 'b', game: 'G3' },
      ],
    });
  });

  it('a renamed slot counts as changed (name AND game must match to keep it)', () => {
    const r = mergeResubmittedSlots([{ name: 'a', game: 'G1', status: 'Done' }], [{ name: 'b', game: 'G1' }]);
    expect(r).toEqual({ ok: true, slots: [{ name: 'b', game: 'G1' }] });
  });

  it('can shrink the declaration when nothing is merced', () => {
    const r = mergeResubmittedSlots([{ name: 'a', game: 'G1' }, { name: 'b', game: 'G2' }], [{ name: 'a', game: 'G1' }]);
    expect(r.ok && r.slots).toHaveLength(1);
  });

  it('refuses to drop a merced position', () => {
    const prev = [{ name: 'a', game: 'G1' }, { name: 'b', game: 'G2', merc: MERC }];
    expect(mergeResubmittedSlots(prev, [{ name: 'a', game: 'G1' }])).toEqual({ ok: false, refusal: 'dropsMerc' });
  });

  it('refuses a declaration where every slot would be merced', () => {
    const prev = [{ name: 'a', game: 'G1', merc: MERC }, { name: 'b', game: 'G2' }];
    // Shrinking to one keeps the merced position 0 — and leaves nothing unmerced.
    expect(mergeResubmittedSlots(prev, [{ name: 'x', game: 'G9' }])).toEqual({ ok: false, refusal: 'allMerced' });
  });

  it('refuses a claimant — they adopted a live slot and have no config to replace', () => {
    const prev = [{ name: 'a', game: 'G1', claimed: true }];
    expect(mergeResubmittedSlots(prev, [{ name: 'a', game: 'G1' }])).toEqual({ ok: false, refusal: 'claimed' });
  });

  it('every refusal has player-facing wording', () => {
    for (const k of ['claimed', 'dropsMerc', 'allMerced'] as const) expect(RESUBMIT_REFUSAL_TEXT[k]).toBeTruthy();
  });
});
