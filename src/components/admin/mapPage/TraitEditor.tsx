import { useState } from 'react';
import { TILE_TRAITS } from '../../../lib/constants';
import type { TraitDef } from '../../../lib/constants';
import { exclusiveWith, traitDef } from '../../../lib/traits';
import { activeBoard } from '../../../lib/board';
import { useGameState } from '../../../contexts/GameStateContext';
import { useToast } from '../../../contexts/ToastContext';
import type { Tile } from '../../../types';

interface Props {
  tile: Tile;
  selectedCoord: string;
}

// The value a trait switches on with. TILE_TRAITS holds S1's defaults, so an S2
// board starts from level 1 of its own ladder instead.
const defaultValueFor = (def: TraitDef): number =>
  (activeBoard().id === 's2' ? traitDef(def.id)?.values?.[0] : undefined) ?? def.defaultValue;

export default function TraitEditor({ tile, selectedCoord }: Props) {
  const { adminUpdateTile } = useGameState();
  const { addToast } = useToast();
  const [collapsed, setCollapsed] = useState(
    () => tile.state === 'inprogress' || tile.state === 'complete',
  );

  const handleToggle = async (def: TraitDef, enabled: boolean) => {
    const next = { ...(tile.traits ?? {}) };
    if (enabled) {
      next[def.id] = { value: def.hasValue ? defaultValueFor(def) : 0 };
    } else {
      delete next[def.id];
    }
    try {
      // null clears the traits node in Firebase; Tile['traits'] models it as
      // optional, so the cast just reconciles the delete-sentinel with the type.
      await adminUpdateTile(selectedCoord, { traits: (Object.keys(next).length > 0 ? next : null) as Tile['traits'] });
    } catch {
      addToast('Failed to update trait. Please try again.', 'error');
    }
  };

  const handleValue = async (traitId: string, value: number) => {
    const next = { ...(tile.traits ?? {}), [traitId]: { value } };
    try {
      await adminUpdateTile(selectedCoord, { traits: next });
    } catch {
      addToast('Failed to update trait value. Please try again.', 'error');
    }
  };

  return (
    <div style={{ marginTop: '0.6rem' }}>
      <div className="admin-traits-header" onClick={() => setCollapsed(c => !c)}>
        <span className="admin-detail-label" style={{ cursor: 'pointer' }}>TRAITS</span>
        <span className="admin-traits-chevron">{collapsed ? '▶' : '▼'}</span>
      </div>
      {collapsed ? (
        <div className="admin-traits-summary">
          {Object.keys(tile.traits ?? {}).length === 0
            ? <span className="admin-traits-summary-empty">None</span>
            : TILE_TRAITS
                .filter(def => tile.traits?.[def.id] !== undefined)
                .map(def => <span key={def.id} className="admin-traits-summary-tag">{def.name}</span>)
          }
        </div>
      ) : (
        <div className="admin-traits-list">
          {TILE_TRAITS.map(def => {
            const active     = tile.traits?.[def.id];
            const isEnabled  = active !== undefined;
            const currentVal = active?.value ?? defaultValueFor(def);
            // Contradictory pairs (Agile/Sturdy, Magic/Physical Resist). Only bars
            // turning the second one ON, so an existing pair can still be undone.
            const rival     = exclusiveWith(def.id);
            const barredBy  = !isEnabled && rival && tile.traits?.[rival] !== undefined
              ? TILE_TRAITS.find(t => t.id === rival)?.name : undefined;
            const desc = def.description.replace('{value}', String(currentVal));
            return (
              <div key={def.id} className="admin-trait-row">
                <div className="admin-trait-top">
                  <input
                    type="checkbox"
                    className="admin-trait-check"
                    checked={isEnabled}
                    disabled={barredBy !== undefined}
                    title={barredBy && `Can't be combined with ${barredBy}. Turn that off first.`}
                    onChange={e => handleToggle(def, e.target.checked)}
                  />
                  <span className="admin-trait-name">{def.name}</span>
                  {def.hasValue && isEnabled && (
                    <input
                      type="number"
                      className="admin-trait-value-input"
                      key={`${selectedCoord}-${def.id}-val`}
                      defaultValue={currentVal}
                      min={0}
                      onBlur={e => handleValue(def.id, parseInt(e.target.value) || defaultValueFor(def))}
                    />
                  )}
                </div>
                <div className="admin-trait-desc">{desc}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
