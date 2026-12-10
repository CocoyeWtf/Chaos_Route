/* Pastille « consigne magasin » à côté d'un code PDV (10/12) / Store-instruction flag.
   Rouge : créneau interdit ou imposé ; orange : autre consigne. */

import type { DayConsigne } from '../../hooks/usePdvConsignes'
import { consigneTooltip } from '../../hooks/usePdvConsignes'

export default function ConsigneFlag({ list }: { list: DayConsigne[] | undefined }) {
  if (!list || list.length === 0) return null
  const hard = list.some((c) => c.kind === 'BLOCKED_WINDOW' || c.kind === 'ONLY_WINDOW')
  return (
    <span className="ml-1 font-bold cursor-help" title={consigneTooltip(list)}
      style={{ color: hard ? 'var(--color-danger)' : 'var(--color-warning)' }}>⚑</span>
  )
}
