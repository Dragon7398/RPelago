import { describe, it, expect } from 'vitest';
import {
  seatOwesConfig, tileSeatsAwaitingConfig, tileConfigsBlockRoom, sourcedGameLists, tileHasSourcedGames,
} from '../../src/lib/missionLogic';
import { currentApList } from '../../src/lib/apLists';
import type { Tile, TileAdventurer } from '../../src/types';

// The challenge twins of the casino's host-side config helpers (map plan §0.5.4).
// A challenge seat is an adventurer, keyed by its owner — but the predicate and
// the ordering are the mission's own, which is the point: one rule for both.

const adv = (id: string, extra: Partial<TileAdventurer> = {}): TileAdventurer => ({
  advId: id, name: id, cls: 'Fighter' as TileAdventurer['cls'], owner: `p_${id}`, ownerName: id.toUpperCase(),
  slots: [{ name: `${id}_slot`, game: 'Celeste' }],
  ...extra,
});

const tile = (state: Tile['state'], advs: TileAdventurer[], extra: Partial<Tile> = {}): Tile => ({
  state, required: 3, name: 'T', release: 'on', collect: 'off', hint: 10, details: '',
  adventurers: Object.fromEntries(advs.map(a => [a.advId, a])),
  ...extra,
} as Tile);

describe('seatOwesConfig on a challenge adventurer', () => {
  it('a submitted seat owes nothing', () => {
    expect(seatOwesConfig(adv('a', { yamlAt: 1 }))).toBe(false);
  });
  it('a denial outranks a submit stamp — the file is gone', () => {
    expect(seatOwesConfig(adv('a', { yamlAt: 1, yamlDenied: true }))).toBe(true);
  });
  it('a pure claimant never submitted and never will', () => {
    expect(seatOwesConfig(adv('a', { slots: [{ name: 's', game: 'g', claimed: true }] }))).toBe(false);
  });
  it('an unstamped joiner owes one', () => {
    expect(seatOwesConfig(adv('a'))).toBe(true);
  });
});

describe('tileSeatsAwaitingConfig', () => {
  it('lists every owing seat, denials first', () => {
    const t = tile('inprogress', [
      adv('a'),                                   // unsubmitted
      adv('b', { yamlAt: 1 }),                    // fine
      adv('c', { yamlAt: 1, yamlDenied: true }),  // denied
    ]);
    expect(tileSeatsAwaitingConfig(t).map(r => [r.playerId, r.reason])).toEqual([
      ['p_c', 'denied'],
      ['p_a', 'unsubmitted'],
    ]);
  });
  it('an empty challenge awaits nobody', () => {
    expect(tileSeatsAwaitingConfig(tile('available', []))).toEqual([]);
  });
});

describe('tileConfigsBlockRoom — the host’s severity, not the players’', () => {
  const denied = adv('d', { yamlAt: 1, yamlDenied: true });
  const ok     = (id: string) => adv(id, { yamlAt: 1 });

  it('a filling challenge is only a heads-up', () => {
    expect(tileConfigsBlockRoom(tile('available', [denied, ok('b')]))).toBe(false);
  });
  it('a full one is blocked — the configs are all that is left', () => {
    expect(tileConfigsBlockRoom(tile('available', [denied, ok('b'), ok('c')]))).toBe(true);
  });
  it('a live one is always blocked', () => {
    expect(tileConfigsBlockRoom(tile('inprogress', [denied]))).toBe(true);
  });
  it('nothing outstanding is never blocked', () => {
    expect(tileConfigsBlockRoom(tile('inprogress', [ok('a')]))).toBe(false);
  });
});

describe('sourcedGameLists counts challenge rooms', () => {
  const now = currentApList().from + 3_600_000;

  it('a linked live challenge and a completed one are downloads; a filling one is not', () => {
    const seen = sourcedGameLists([], undefined, {
      A1: tile('inprogress', [adv('a')], { link: 'https://ap/room/x', linkedAt: now }),
      A2: tile('complete', [adv('b', { slots: [{ name: 's', game: 'Hollow Knight' }] })]),
      A3: tile('available', [adv('c', { slots: [{ name: 's', game: 'Tunic' }] })]),
    });
    expect(seen.has('celeste')).toBe(true);
    expect(seen.has('hollow knight')).toBe(true);
    expect(seen.has('tunic')).toBe(false);
  });

  it('public and unclaimed slots are part of the room, so they count too', () => {
    const seen = sourcedGameLists([], undefined, {
      A1: tile('inprogress', [], {
        link: 'x', linkedAt: now,
        publicSlots: [{ name: 'pub', game: 'Jigsaw' }],
        claimableSlots: { k: [{ name: 'c', game: 'Ori' }] },
      }),
    });
    expect([...seen.keys()].sort()).toEqual(['jigsaw', 'ori']);
  });

  it('excludes the challenge being reviewed, by coord', () => {
    const seen = sourcedGameLists([], 'A1', {
      A1: tile('inprogress', [adv('a')], { link: 'x', linkedAt: now }),
    });
    expect(seen.size).toBe(0);
  });

  it('an in-progress challenge with no room link has downloaded nothing yet', () => {
    expect(tileHasSourcedGames(tile('inprogress', []))).toBe(false);
  });
});
