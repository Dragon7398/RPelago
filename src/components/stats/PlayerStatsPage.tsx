import { useEffect, useMemo } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { useGameState } from '../../contexts/GameStateContext';
import { useSeason } from '../../contexts/SeasonContext';
import { challengeSeats, missionSeats } from '../../lib/gameStats';
import { cardStatsCorpus } from '../../lib/missionLogic';
import SettingsPanel from '../SettingsPanel';
import TopGames from './TopGames';

/**
 * The player-facing stats page, at `#stats` under either season shell. It uses the
 * site palette rather than the casino's, as Keymaster's Keep does. Signing in is
 * optional: without it there is simply no "You" column.
 */
export default function PlayerStatsPage() {
  const { user } = useAuth();
  const { gameState } = useGameState();
  const { season } = useSeason();

  const [live, done] = useMemo(() => {
    const all = cardStatsCorpus(gameState?.missions, gameState?.missionsHistory);
    const tiles = gameState?.tiles;
    return [
      [...missionSeats(all.filter(m => m.state === 'inprogress')), ...challengeSeats(tiles, 'inprogress')],
      [...missionSeats(all.filter(m => m.state !== 'inprogress')), ...challengeSeats(tiles, 'complete')],
    ];
  }, [gameState?.missions, gameState?.missionsHistory, gameState?.tiles]);

  // Arriving from a scrolled-down landing would otherwise open mid-page.
  useEffect(() => { window.scrollTo(0, 0); }, []);

  return (
    <div className="stats-page">
      <a className="stats-back" href="#">← Back to RPelago</a>
      <div className="dash-page">
        <h1 className="dash-page-title">📊 Game Stats{season?.label ? ` · ${season.label}` : ''}</h1>
        <section className="dash-section">
          <h2 className="dash-section-title">Top Games Selected</h2>
          <p className="dash-stat-note">
            Every game brought to a {season?.shell === 'casino' ? 'table' : 'map challenge or Guildmaster Mission'} that
            has started or finished this season.
            {!user && ' Sign in to see how often you brought each one.'}
          </p>
          <TopGames live={live} done={done} uid={user?.id} />
        </section>
      </div>
      {/* Also what applies the saved theme. No tiles here, so the map-only settings stay hidden. */}
      <SettingsPanel variant="casino" />
    </div>
  );
}
