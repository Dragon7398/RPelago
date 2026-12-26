import DistrictModal from './DistrictModal';

interface Props {
  open:    boolean;
  onClose: () => void;
}

// Barn — the Into the Wilds mission, and in Phase 2 the Companions roster.
//
// A STUB by plan (§1.7): Into the Wilds is a real Guildmaster Mission type that does
// not exist yet, and Companions are Phase 2. The card is live so the ward reads as
// a complete place rather than three doors and a gap.
export default function BarnPanel({ open, onClose }: Props) {
  return (
    <DistrictModal
      open={open}
      onClose={onClose}
      glyph="🌿"
      title="Barn"
      subtitle="The Capital · The Wilds Beyond the Wall"
    >
      <div className="district-pending">
        The wilds beyond the wall are quiet for now. Expeditions set out later in the season.
      </div>
    </DistrictModal>
  );
}
