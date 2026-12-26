import { ADV_ICONS } from '../../lib/constants';
import JoinChallengeForm from './JoinChallengeForm';
import ConfigResubmit from './ConfigResubmit';
import { resolveNameColor } from './lbHelpers';
import { AdvStatusIcons, AdvFeatIcons, AdvSlotBlock } from './AdvRow';
import type { Tile, TileAdventurer, AdvClass, Player, Adventurer, AuthUser, DeclaredSlot } from '../../types';

interface Props {
  tile: Tile;
  coord: string;
  advEntries: TileAdventurer[];
  user: AuthUser | null;
  players: Record<string, Player>;
  alreadySent: boolean;
  freeAdvs: Adventurer[];
  onSendAdventurer: (advId: string, slots: DeclaredSlot[]) => Promise<void>;
  onRecall: (advId: string) => Promise<void>;
  onLoginRequest: () => void;
  onClose: () => void;
}

function ChallengePips({ filled, required }: { filled: number; required: number }) {
  return (
    <div className="gmb-meta" style={{ marginBottom: '0.4rem' }}>
      <div className="gmb-slots">
        <span className="gm-pips">
          {Array.from({ length: required }, (_, i) => (
            <span key={i} className={`gm-pip${i < filled ? ' filled' : ''}`} />
          ))}
        </span>
        <span className="gm-slot-count">
          <b>{filled}</b> / {required} adventurers
        </span>
      </div>
    </div>
  );
}

export default function AvailableState({
  tile, coord, advEntries, user, players, alreadySent, freeAdvs,
  onSendAdventurer, onRecall, onLoginRequest, onClose,
}: Props) {
  return (
    <>
      <ChallengePips filled={advEntries.length} required={tile.required} />
      {advEntries.length > 0 && (
        <>
          <div className="lb-adv-list">
            {advEntries.map(entry => (
              <div key={entry.advId} className={`lb-adv-entry${entry.owner === user?.id ? ' you' : ''}`}>
                <div className="lb-adv-row">
                  <span className="lb-adv-owner" style={{ color: resolveNameColor(players[entry.owner]?.nameColor) }}>
                    {entry.ownerName}
                    {user && entry.owner === user.id && <span className="gm-you-tag">YOU</span>}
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
                  {user && entry.owner === user.id && (
                    <button className="lb-recall-btn" onClick={() => onRecall(entry.advId)}>RECALL</button>
                  )}
                </div>
                <AdvSlotBlock entry={entry} tile={tile} coord={coord} isOwner={entry.owner === user?.id} />
                {user && entry.owner === user.id && players[user.id] && (
                  <ConfigResubmit tile={tile} coord={coord} entry={entry} player={players[user.id]} uid={user.id} />
                )}
              </div>
            ))}
          </div>
          <div className="lb-divider" />
        </>
      )}
      {!user ? (
        <div className="lb-login-prompt">
          Log in to send an Adventurer to this challenge.{' '}
          <a onClick={() => { onClose(); onLoginRequest(); }}>Enter RPelago →</a>
        </div>
      ) : advEntries.length >= tile.required ? (
        <div className="lb-no-adv">This challenge is full. Check back if a slot opens up!</div>
      ) : alreadySent ? (
        <div className="lb-no-adv">Your Adventurer is already assigned here. Recall them above if you change your mind.</div>
      ) : (
        <div className="lb-send-section">
          <div className="lb-send-label">SEND AN ADVENTURER</div>
          {user && players[user.id] ? (
            <JoinChallengeForm
              tile={tile} coord={coord} player={players[user.id]} uid={user.id}
              freeAdvs={freeAdvs} onJoin={onSendAdventurer}
            />
          ) : (
            <div className="lb-no-adv">Log in to join this challenge.</div>
          )}
        </div>

      )}
    </>
  );
}
