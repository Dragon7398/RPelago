// Pure helpers behind the "Top Games Selected" list, shared by the admin Stats tab
// and the player-facing #stats page.

import { normalizeSlots } from './slotHelpers';
import type { AdvSlot, GMMission, Tile, TileState } from '../types';

export interface Tally { live: number; done: number }
// `rank` is set only on ranked lists, from the WHOLE list, so paging and searching
// never renumber a row. `mine` is the viewing player's own count, set only when there
// is a viewer to count for.
export type Rows = { key: string; label: string; tally: Tally; rank?: number; mine?: number }[];

/** Standard competition ranking ("1, 2, 2, 4") for scores already sorted descending. */
export function tiedRanks(scores: readonly number[]): number[] {
  const ranks: number[] = [];
  scores.forEach((s, i) => ranks.push(i > 0 && s === scores[i - 1] ? ranks[i - 1] : i + 1));
  return ranks;
}

// Case, accents and punctuation are dropped, so "pokemon" finds "Pokémon" and
// "links" finds "Link's". This is for SEARCHING only: grouping titles must stay
// exact, since two titles differing by punctuation are two different APworlds.
const searchFold = (raw: string) => raw
  .normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase()
  .replace(/['’]/g, '')
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim();

/** True when every word of the query appears somewhere in the title, in any order.
 *  A query with nothing searchable in it matches everything. */
export function matchesGameSearch(title: string, query: string): boolean {
  const hay = searchFold(title);
  return searchFold(query).split(' ').every(w => hay.includes(w));
}

// ── Game titles ───────────────────────────────────────────────────────────────
//
// On a casino seat `slot.game` is NOT hand-typed: parseApYaml lifts it verbatim
// from the `game:` field of the player's uploaded config and the manifest rows are
// read-only, so the only thing that ever reaches this field is a string Archipelago
// itself already accepted — and AP requires an exact match against the APworld name
// or the world won't load. Titles are therefore canonical on arrival, and the ONLY
// drift possible is surrounding whitespace and letter case, which is exactly what
// the grouping key folds. No fuzzy matching is wanted here: two titles that differ
// by more than case/whitespace are two different APworlds. (The search box is looser,
// but it only filters the rows; it never merges them.)
//
// (Slots the host types into a row editor, on a mission or a map tile, are the one
// input that isn't YAML-derived.)
//
// A weighted `game:` block parses to the RANDOMIZED_GAME sentinel and so ranks here
// as a game literally named "Randomized". That is intentional and needs no special
// case: those seats get hand-resolved to a concrete game, exactly as in a
// non-casino season, and the row corrects itself once they are.
//
// Rows are DISPLAYED with the spelling their key saw most often, since the folded
// key itself would render as lowercase mush.
//
// The list is long enough (a season runs well over a hundred distinct APworlds) that
// a single top-N slice hid most of it, so it is paged (PAGE_SIZE) rather than
// truncated.

const foldGame = (raw: string) => raw.trim().replace(/\s+/g, ' ');

interface GameAcc { tally: Tally; mine: number; spellings: Map<string, number> }

/** One player's slots in one world, whether a mission seat or a map-tile adventurer. */
export interface GameSeat { playerId: string; slots: AdvSlot[] }

type RawSlots = AdvSlot[] | Record<string, AdvSlot> | undefined;

export const missionSeats = (missions: GMMission[]): GameSeat[] =>
  missions.flatMap(m => Object.values(m.participants ?? {}).map(p => (
    { playerId: p.playerId, slots: normalizeSlots(p.slots as RawSlots) })));

/** Seats on the map challenges in one state. A tile keeps its adventurers once it
 *  completes, so finished challenges are read from the same place as live ones.
 *  Public slots are left out: the host added those, nobody brought them. */
export const challengeSeats = (tiles: Record<string, Tile> | undefined, state: TileState): GameSeat[] =>
  Object.values(tiles ?? {}).filter(t => t.state === state)
    .flatMap(t => Object.values(t.adventurers ?? {}).map(a => (
      { playerId: a.owner, slots: normalizeSlots(a.slots as RawSlots) })));

/** `uid` also counts how often that player BROUGHT each game. A claimed slot is not
 *  theirs: the player who vacated it chose the game, so it counts for the room only. */
export function tallyGames(live: GameSeat[], done: GameSeat[], uid?: string | null) {
  const acc = new Map<string, GameAcc>();
  const totals: Tally = { live: 0, done: 0 };
  // Casino slots are created blank by cardsToSlots and only get a game in the
  // manifest phase, so an unnamed slot is "not chosen yet", not a game called "".
  let unassigned = 0;

  const walk = (seats: GameSeat[], field: keyof Tally) => {
    for (const seat of seats) {
      for (const s of seat.slots) {
        const name = foldGame(s.game ?? '');
        if (!name) { unassigned++; continue; }
        const entry = acc.get(name.toLowerCase()) ?? { tally: { live: 0, done: 0 }, mine: 0, spellings: new Map() };
        entry.tally[field]++;
        if (uid && seat.playerId === uid && s.claimed !== true) entry.mine++;
        entry.spellings.set(name, (entry.spellings.get(name) ?? 0) + 1);
        acc.set(name.toLowerCase(), entry);
        totals[field]++;
      }
    }
  };
  walk(live, 'live');
  walk(done, 'done');

  const sorted: Rows = [...acc.entries()].map(([key, e]) => {
    const label = [...e.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    return { key, label, tally: e.tally, ...(uid ? { mine: e.mine } : {}) };
  }).sort((a, b) =>
    (b.tally.live + b.tally.done) - (a.tally.live + a.tally.done)
    || b.tally.live - a.tally.live
    || a.label.localeCompare(b.label));

  // Ties are on Total alone; the live count and name only order rows within one.
  const ranks = tiedRanks(sorted.map(r => r.tally.live + r.tally.done));
  const rows: Rows = sorted.map((r, i) => ({ ...r, rank: ranks[i] }));

  // Unique-game counts are a UNION, not a sum: a game running on an in-progress
  // table and also on a settled one is one unique game but appears in both buckets,
  // so `live + done` overshoots `total` by however many overlap. Each is counted
  // independently against the rows and the page says so, rather than presenting
  // three figures that look like they should add up and don't.
  const unique = {
    live:  rows.filter(r => r.tally.live > 0).length,
    done:  rows.filter(r => r.tally.done > 0).length,
    total: acc.size,
  };

  return { rows, totals, unique, distinct: acc.size, unassigned };
}

// ── Paging ────────────────────────────────────────────────────────────────────
//
// Both paged lists (games, players) hold their page un-clamped in state and derive
// the page actually in effect here on every render. The row set shrinks underneath
// them — narrowing the scope drops games, a ban sweep drops players — and a page
// index trusted from state then renders an empty list with no way back.
export const PAGE_SIZE = 20;

export function pageWindow(total: number, raw: number) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(raw, pages - 1);
  const from = page * PAGE_SIZE;
  return { pages, page, from, to: Math.min(from + PAGE_SIZE, total), total };
}
