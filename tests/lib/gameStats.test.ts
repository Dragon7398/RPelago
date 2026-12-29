import { describe, expect, it } from 'vitest';
import { challengeSeats, matchesGameSearch, missionSeats, tallyGames, tiedRanks } from '../../src/lib/gameStats';
import type { GMMission, Tile } from '../../src/types';

describe('tiedRanks', () => {
  it('shares a rank across a tie and skips the ranks it used up', () => {
    expect(tiedRanks([85, 77, 77, 55])).toEqual([1, 2, 2, 4]);
  });
  it('handles longer ties, a tie for first, and an empty list', () => {
    expect(tiedRanks([9, 9, 9, 4, 1, 1])).toEqual([1, 1, 1, 4, 5, 5]);
    expect(tiedRanks([])).toEqual([]);
  });
});

describe('matchesGameSearch', () => {
  it('finds a word anywhere in the title, ignoring case', () => {
    expect(matchesGameSearch('The Wind Waker', 'Wind')).toBe(true);
    expect(matchesGameSearch('The Wind Waker HD', 'wind')).toBe(true);
    expect(matchesGameSearch('Celeste (Open World)', 'wind')).toBe(false);
  });
  it('needs every word, in any order', () => {
    expect(matchesGameSearch('The Wind Waker HD', 'hd wind')).toBe(true);
    expect(matchesGameSearch('The Wind Waker', 'hd wind')).toBe(false);
  });
  it('ignores accents and punctuation', () => {
    expect(matchesGameSearch('Pokémon Emerald', 'pokemon')).toBe(true);
    expect(matchesGameSearch("Link's Awakening DX", 'links')).toBe(true);
    expect(matchesGameSearch('Celeste (Open World)', '(open')).toBe(true);
  });
  it('matches everything on a blank query', () => {
    expect(matchesGameSearch('Refunct', '  ')).toBe(true);
  });
});

describe('tallyGames', () => {
  const mission = (seats: Record<string, { game: string; claimed?: boolean }[]>) => ({
    participants: Object.fromEntries(Object.entries(seats).map(([playerId, slots]) => [playerId, { playerId, slots }])),
  }) as unknown as GMMission;

  const live = missionSeats([mission({ me: [{ game: 'Celeste' }, { game: 'Refunct', claimed: true }], you: [{ game: 'Jigsaw' }] })]);
  const done = missionSeats([mission({ me: [{ game: ' celeste ' }, { game: '' }], you: [{ game: 'Jigsaw' }, { game: 'Refunct' }] })]);

  it("counts the viewer's own picks, across live and done, but not slots they claimed", () => {
    const { rows, unassigned } = tallyGames(live, done, 'me');
    const by = Object.fromEntries(rows.map(r => [r.key, r]));
    expect(by.celeste).toMatchObject({ mine: 2, tally: { live: 1, done: 1 }, rank: 1 });
    expect(by.refunct).toMatchObject({ mine: 0, tally: { live: 1, done: 1 }, rank: 1 });
    expect(by.jigsaw.mine).toBe(0);
    expect(unassigned).toBe(1);
  });
  it('counts map challenges by state, ignoring open tiles and host-set public slots', () => {
    const tile = (state: string, game: string, extra = {}) => ({
      state, adventurers: { a1: { advId: 'a1', owner: 'me', slots: [{ game, ...extra }] } },
      publicSlots: [{ game: 'Simon Tatham' }],
    }) as unknown as Tile;
    const tiles = {
      A1: tile('inprogress', 'Celeste'), A2: tile('complete', 'Celeste'),
      A3: tile('available', 'Hades'), A4: tile('complete', 'Refunct', { claimed: true }),
    };
    const { rows } = tallyGames(
      [...live, ...challengeSeats(tiles, 'inprogress')], [...done, ...challengeSeats(tiles, 'complete')], 'me');
    const by = Object.fromEntries(rows.map(r => [r.key, r]));
    expect(by.celeste).toMatchObject({ mine: 4, tally: { live: 2, done: 2 } });
    expect(by.refunct).toMatchObject({ mine: 0, tally: { live: 1, done: 2 } });
    expect(Object.keys(by).sort()).toEqual(['celeste', 'jigsaw', 'refunct']);
    expect(challengeSeats(undefined, 'complete')).toEqual([]);
  });
  it('leaves the personal count off when nobody is signed in', () => {
    expect(tallyGames(live, done, null).rows.every(r => r.mine === undefined)).toBe(true);
  });
});
