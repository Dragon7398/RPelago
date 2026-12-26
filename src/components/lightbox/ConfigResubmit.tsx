import { useState } from 'react';
import JoinChallengeForm from './JoinChallengeForm';
import { useToast } from '../../contexts/ToastContext';
import { useSeason } from '../../contexts/SeasonContext';
import { seatOwesConfig } from '../../lib/missionLogic';
import { resubmitChallengeYaml } from '../../firebase/db';
import type { Player, Tile, TileAdventurer, DeclaredSlot } from '../../types';

// ── The player's half of a host deny (map plan §0.5.4) ────────────────────────
//
// Shown under the player's OWN adventurer on a challenge. Mirrors the casino
// landing's resubmit, with the same two triggers `resubmitChallengeYaml` accepts:
//
//   · the host DENIED the config (or it was never submitted) — the player must
//     act, so the notice is the form's red `reject` finding and the button is
//     urgent. Works while the challenge fills OR once it is under way;
//   · the challenge is still FILLING — a self-tweak, offered quietly. Before the
//     room exists a player may change their games or their file freely, rather
//     than recall and rejoin (and risk the place going to someone else).
//
// The form is the join form in resubmit mode, so the declaration, the screening
// and the upload-then-verify order are the join's own, not a second copy.

interface Props {
  tile:  Tile;
  coord: string;
  entry: TileAdventurer;
  player: Player;
  uid:   string;
}

export default function ConfigResubmit({ tile, coord, entry, player, uid }: Props) {
  const { addToast } = useToast();
  const [open, setOpen] = useState(false);
  // An archived season never collected configs, so none of its seats can owe one.
  const collectsConfigs = useSeason().season?.writable ?? false;
  if (!collectsConfigs) return null;

  const denied = entry.yamlDenied === true;
  const owes   = seatOwesConfig(entry);
  const tweak  = !owes && tile.state === 'available';
  if (!owes && !tweak) return null;

  const onSubmit = async (slots: DeclaredSlot[]) => {
    await resubmitChallengeYaml(coord, slots);
    setOpen(false);
    addToast(denied ? 'Config resubmitted — thanks!' : 'Config updated.', 'success');
  };

  return (
    <div className="lb-config">
      {denied ? (
        <div className="lb-join-finding reject">
          ⛔ The host denied your config
          {entry.yamlDeniedReason
            ? <>: <span className="lb-config-why">“{entry.yamlDeniedReason}”</span></>
            : '.'}
          {' '}Attach a corrected one to keep your place.
        </div>
      ) : owes ? (
        <div className="lb-join-finding warn">
          Your config hasn’t been submitted yet. Attach one so the host can build the room.
        </div>
      ) : null}

      {open ? (
        <JoinChallengeForm
          tile={tile} coord={coord} player={player} uid={uid}
          // Join-only props: resubmit mode picks no adventurer and never joins.
          freeAdvs={[]} onJoin={async () => {}}
          resubmit={{ initialSlots: entry.slots ?? [], onSubmit, onCancel: () => setOpen(false) }}
        />
      ) : (
        <button
          className={`lb-config-open${owes ? ' urgent' : ''}`}
          onClick={() => setOpen(true)}
          title={tweak ? 'Change your games or your config before the room is generated' : undefined}
        >
          {owes ? 'Resubmit config' : 'Change config'}
        </button>
      )}
    </div>
  );
}
