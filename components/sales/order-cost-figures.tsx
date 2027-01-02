/**
 * COGS and margin on the order page. While part of the order is still to send, COGS holds only the shipped units and a
 * margin over the whole order total would be wrong, so none is shown.
 */
export function OrderCostFigures({ cogsText, marginPercent, partlyShipped }: { cogsText: string; marginPercent: number | null; partlyShipped: boolean }) {
  const margin = partlyShipped ? null : marginPercent
  return (
    <>
      <div>
        <span className="text-muted-foreground">{partlyShipped ? 'COGS (shipped units only)' : 'COGS'}</span>
        <p className="font-medium font-mono">{cogsText}</p>
      </div>
      <div>
        <span className="text-muted-foreground">Margin</span>
        <p className={`font-medium font-mono ${margin != null ? (margin >= 0 ? 'text-success-ink' : 'text-red-600') : ''}`}>
          {margin != null ? `${margin.toFixed(1)}%` : '—'}
        </p>
        {partlyShipped && <p className="text-xs text-muted-foreground">Partly shipped: shown once every unit has shipped.</p>}
      </div>
    </>
  )
}
