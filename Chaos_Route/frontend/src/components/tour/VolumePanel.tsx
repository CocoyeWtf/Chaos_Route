/* Panel des volumes disponibles avec tri par proximité / Available volumes panel with proximity sorting */

import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Volume, PDV, DistanceEntry, PdvPickupSummary, TemperatureClass } from '../../types'
import { TEMPERATURE_COLORS, hasShortGelWindow } from '../../types'
import { usePdvConsignes, consigneTooltip } from '../../hooks/usePdvConsignes'
import { formatDate } from '../../utils/tourTimeUtils'

/* Labels courts par type de reprise / Short labels per pickup type */
const PICKUP_TYPE_SHORT: Record<string, string> = {
  CONTAINER: 'Contenants',
  CARDBOARD: 'Cartons',
  MERCHANDISE: 'Marchandise',
  CONSIGNMENT: 'Consignes',
}

/* Lettre badge par type / Badge letter per type */
const PICKUP_TYPE_LETTER: Record<string, string> = {
  CONTAINER: 'C',
  CARDBOARD: 'B',
  MERCHANDISE: 'M',
  CONSIGNMENT: 'K',
}

const TEMP_CHIPS: { key: TemperatureClass; label: string }[] = [
  { key: 'SEC', label: 'Sec' },
  { key: 'FRAIS', label: 'Frais' },
  { key: 'GEL', label: 'Gel' },
]

interface VolumePanelProps {
  volumes: Volume[]
  pdvs: PDV[]
  consumedVolumeIds: Set<number>
  onAddVolume: (volume: Volume) => void
  /* Découper un volume à la demande (#35), sans attendre un dépassement de
     capacité : certains camions partent avec deux volumes scindés. /
     Split a volume on demand, not only on capacity overflow. */
  onSplitVolume?: (volume: Volume) => void
  vehicleCapacity: number
  currentEqp: number
  /* Pour le tri par proximité / For proximity sorting */
  lastStopPdvId: number | null
  baseId: number | null
  distanceIndex: Map<string, DistanceEntry>
  pickupSummaries?: PdvPickupSummary[]
  /* Filtre température contrôlé par le parent / Temperature filter controlled by parent */
  tempFilters: Set<TemperatureClass>
  onTempFiltersChange: (filters: Set<TemperatureClass>) => void
  /* Filtre base d'origine contrôlé par le parent (ticket #20) / Origin base filter */
  baseFilters: Set<number>
  onBaseFiltersChange: (filters: Set<number>) => void
  availableBases: { id: number; code: string; name: string }[]
  /* Groupe de livraison contrôlé par le parent (#118) : la carte doit suivre /
     Delivery wave controlled by parent so the map follows */
  groupFilter: '' | 'A' | 'B'
  onGroupFilterChange: (g: '' | 'A' | 'B') => void
}

export function VolumePanel({
  volumes, pdvs, consumedVolumeIds, onAddVolume, onSplitVolume, vehicleCapacity, currentEqp,
  lastStopPdvId, baseId, distanceIndex, pickupSummaries, tempFilters, onTempFiltersChange,
  baseFilters, onBaseFiltersChange, availableBases, groupFilter, onGroupFilterChange,
}: VolumePanelProps) {
  /* Consignes magasins du jour de répartition et du lendemain (10/12) */
  const consignes = usePdvConsignes(volumes.find((v) => v.dispatch_date)?.dispatch_date ?? null, 1)
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  /* Groupe de livraison (#69) : une injection unique de volumes, livrée en deux
     vagues. Il ne change pas ce qui est planifié, seulement ce qu'on regarde —
     liste ET carte (#118). / Delivery wave filter: list and map. */
  const setGroupFilter = onGroupFilterChange

  const pdvMap = useMemo(() => new Map(pdvs.map((p) => [p.id, p])), [pdvs])
  const pickupMap = useMemo(() => {
    const m = new Map<number, PdvPickupSummary>()
    pickupSummaries?.forEach((s) => m.set(s.pdv_id, s))
    return m
  }, [pickupSummaries])
  const remaining = vehicleCapacity > 0 ? vehicleCapacity - currentEqp : Infinity

  const toggleTempFilter = (cls: TemperatureClass) => {
    const next = new Set(tempFilters)
    if (next.has(cls)) next.delete(cls)
    else next.add(cls)
    onTempFiltersChange(next)
  }

  const toggleBaseFilter = (id: number) => {
    const next = new Set(baseFilters)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onBaseFiltersChange(next)
  }

  /* Fonction lookup distance bidirectionnelle / Bidirectional distance lookup */
  const getDistanceKm = (fromType: string, fromId: number, toType: string, toId: number): number | null => {
    const d = distanceIndex.get(`${fromType}:${fromId}->${toType}:${toId}`)
      || distanceIndex.get(`${toType}:${toId}->${fromType}:${fromId}`)
    return d ? d.distance_km : null
  }

  /* Volumes triés par proximité au dernier stop + filtrés par recherche + filtrés par température /
     Volumes sorted by proximity to last stop + filtered by search + filtered by temperature */
  const sortedVolumes = useMemo(() => {
    const needle = search.trim().toLowerCase()

    /* Filtrer par recherche / Filter by search */
    let filtered = needle
      ? volumes.filter((v) => {
          const pdv = pdvMap.get(v.pdv_id)
          if (!pdv) return false
          return pdv.code.toLowerCase().includes(needle)
            || pdv.name.toLowerCase().includes(needle)
            || (pdv.city?.toLowerCase().includes(needle) ?? false)
        })
      : volumes

    /* Filtrer par température / Filter by temperature */
    if (tempFilters.size > 0) {
      filtered = filtered.filter((v) => tempFilters.has(v.temperature_class))
    }

    /* Filtrer par base d'origine (ticket #20) / Filter by origin base */
    if (baseFilters.size > 0) {
      filtered = filtered.filter((v) => baseFilters.has(v.base_origin_id))
    }

    /* Filtrer par groupe de livraison (#69) / Filter by delivery wave */
    if (groupFilter) {
      filtered = filtered.filter((v) => pdvMap.get(v.pdv_id)?.delivery_group === groupFilter)
    }

    const consumed = filtered.filter((v) => consumedVolumeIds.has(v.id))
    const available = filtered.filter((v) => !consumedVolumeIds.has(v.id))

    if (!lastStopPdvId && !baseId) return [...available, ...consumed]

    const refType = lastStopPdvId ? 'PDV' : 'BASE'
    const refId = lastStopPdvId ?? baseId!

    const withDist = available.map((v) => {
      const km = getDistanceKm(refType, refId, 'PDV', v.pdv_id)
      return { vol: v, km: km ?? 999999 }
    })
    withDist.sort((a, b) => a.km - b.km)

    return [...withDist.map((w) => w.vol), ...consumed]
  }, [volumes, consumedVolumeIds, lastStopPdvId, baseId, distanceIndex, search, pdvMap, tempFilters, baseFilters, groupFilter])

  /* Distance affichée par volume / Displayed distance per volume */
  const getDisplayDistance = (pdvId: number): number | null => {
    if (!lastStopPdvId && !baseId) return null
    const refType = lastStopPdvId ? 'PDV' : 'BASE'
    const refId = lastStopPdvId ?? baseId!
    return getDistanceKm(refType, refId, 'PDV', pdvId)
  }

  return (
    <div
      className="rounded-xl border overflow-hidden flex flex-col"
      style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)' }}
    >
      <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--border-color)' }}>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
            {t('tourPlanning.availableVolumes')}
          </h3>
          <span className="text-xs px-2 py-0.5 rounded-full" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}>
            {volumes.filter((v) => !consumedVolumeIds.has(v.id)).length}
          </span>
        </div>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('tourPlanning.searchPdv')}
          className="w-full rounded-lg border px-3 py-1.5 text-xs"
          style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
        />
        {/* Chips filtre température / Temperature filter chips */}
        <div className="flex gap-1.5 mt-2">
          {TEMP_CHIPS.map(({ key, label }) => {
            const active = tempFilters.has(key)
            return (
              <button
                key={key}
                className="px-2.5 py-1 rounded-full text-[11px] font-semibold transition-all border"
                style={{
                  backgroundColor: active ? TEMPERATURE_COLORS[key] : 'transparent',
                  borderColor: TEMPERATURE_COLORS[key],
                  color: active ? '#fff' : TEMPERATURE_COLORS[key],
                }}
                onClick={() => toggleTempFilter(key)}
              >
                {label}
              </button>
            )
          })}
        </div>
        {/* Groupe de livraison A/B (#69) — n'apparaît que si des points de vente
            en portent un. Les mises en avant s'injectent en une fois et se
            livrent en deux vagues. / Delivery wave chips, only when used. */}
        {volumes.some((v) => pdvMap.get(v.pdv_id)?.delivery_group) && (
          <div className="flex gap-1.5 mt-2">
            {([['', 'Tous'], ['A', 'Groupe A'], ['B', 'Groupe B']] as const).map(([val, label]) => (
              <button
                key={val || 'tous'}
                className="px-2.5 py-1 rounded-full text-[11px] font-semibold transition-all border"
                style={{
                  backgroundColor: groupFilter === val ? 'var(--color-primary)' : 'transparent',
                  borderColor: 'var(--color-primary)',
                  color: groupFilter === val ? '#fff' : 'var(--color-primary)',
                }}
                onClick={() => setGroupFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {/* Chips filtre base d'origine (ticket #20) — n'apparaît que si plusieurs
            bases sont présentes dans les volumes du jour / Origin base filter chips */}
        {availableBases.length > 1 && (
          <div className="flex flex-wrap gap-1.5 mt-2">
            {availableBases.map((b) => {
              const active = baseFilters.has(b.id)
              return (
                <button
                  key={b.id}
                  title={b.name}
                  className="px-2.5 py-1 rounded-full text-[11px] font-semibold transition-all border"
                  style={{
                    backgroundColor: active ? 'var(--color-primary)' : 'transparent',
                    borderColor: 'var(--color-primary)',
                    color: active ? '#fff' : 'var(--color-primary)',
                  }}
                  onClick={() => toggleBaseFilter(b.id)}
                >
                  {b.code}
                </button>
              )
            })}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {sortedVolumes.map((vol) => {
          const pdv = pdvMap.get(vol.pdv_id)
          const consumed = consumedVolumeIds.has(vol.id)
          const clickable = !consumed
          const overCapacity = remaining !== Infinity && vol.eqp_count > remaining
          const dist = clickable ? getDisplayDistance(vol.pdv_id) : null
          const pickup = pickupMap.get(vol.pdv_id)

          return (
            <div
              key={vol.id}
              className={`rounded-lg p-3 mb-2 border transition-all ${consumed ? 'opacity-40' : clickable ? 'cursor-pointer hover:scale-[1.01]' : ''}`}
              style={{
                borderColor: consumed ? 'var(--border-color)' : overCapacity && clickable ? 'var(--color-danger)' : 'var(--border-color)',
                backgroundColor: consumed ? 'var(--bg-tertiary)' : 'var(--bg-primary)',
                borderLeftWidth: '4px',
                borderLeftColor: TEMPERATURE_COLORS[vol.temperature_class],
              }}
              onClick={() => clickable && onAddVolume(vol)}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-sm font-medium" style={{ color: consumed ? 'var(--text-muted)' : 'var(--text-primary)' }}>
                  {pdv ? `${pdv.code} — ${pdv.name}` : vol.pdv_code ? `${vol.pdv_code}${vol.pdv_name ? ` — ${vol.pdv_name}` : ''}` : `PDV #${vol.pdv_id}`}
                  {pickup && pickup.pending_count > 0 && (
                    <span className="ml-2 inline-flex gap-0.5">
                      {pickup.requests.map(r => (
                        <span
                          key={r.id}
                          className="px-1 py-0.5 rounded text-[9px] font-bold"
                          style={{ backgroundColor: '#f59e0b', color: '#000' }}
                          title={`${PICKUP_TYPE_SHORT[r.pickup_type]}: ${r.quantity}`}
                        >
                          {PICKUP_TYPE_LETTER[r.pickup_type]}
                        </span>
                      ))}
                    </span>
                  )}
                </span>
                <span
                  className="text-xs font-bold px-2 py-0.5 rounded-full"
                  style={{
                    backgroundColor: overCapacity && clickable ? 'rgba(239,68,68,0.15)' : 'rgba(249,115,22,0.15)',
                    color: overCapacity && clickable ? 'var(--color-danger)' : 'var(--color-primary)',
                  }}
                >
                  {vol.eqp_count} EQC
                </span>
              </div>
              <div className="flex items-center gap-3 text-xs" style={{ color: 'var(--text-muted)' }}>
                {pdv?.city && <span>{pdv.city}</span>}
                {/* Badge température coloré / Colored temperature badge */}
                <span
                  className="px-1.5 py-0.5 rounded text-[10px] font-bold"
                  style={{
                    backgroundColor: `${TEMPERATURE_COLORS[vol.temperature_class]}20`,
                    color: TEMPERATURE_COLORS[vol.temperature_class],
                  }}
                >
                  {vol.temperature_class}
                </span>
                {/* Reste à quai (#68) : distingué des volumes ordinaires, pour
                    que l'AT sache qu'il replanifie de la marchandise non partie. */}
                {/* Gel livrable de jour seulement (#76) : le créneau est affiché,
                    pour que l'AT regroupe ces points de vente entre eux. */}
                {vol.temperature_class === 'GEL' && hasShortGelWindow(pdv) && (
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-bold"
                    style={{ backgroundColor: 'rgba(139,92,246,0.18)', color: '#8b5cf6' }}
                    title={`Créneau gel court${pdv?.delivery_window_gel_start ? ` — ${pdv.delivery_window_gel_start} à ${pdv.delivery_window_gel_end ?? ''}` : ''} (pas de sas gel)`}
                  >
                    GEL {pdv?.delivery_window_gel_end ? `≤ ${pdv.delivery_window_gel_end}` : 'COURT'}
                  </span>
                )}
                {/* Consigne magasin (10/12) : travaux, créneau, au plus tôt… */}
                {(consignes.get(vol.pdv_id)?.length ?? 0) > 0 && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold"
                    style={{ backgroundColor: 'rgba(239,68,68,0.12)', color: 'var(--color-danger)' }}
                    title={consigneTooltip(consignes.get(vol.pdv_id)!)}>
                    ⚑ Consigne
                  </span>
                )}
                {vol.is_raq && (
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-bold"
                    style={{ backgroundColor: 'rgba(234,179,8,0.18)', color: 'var(--color-warning)' }}
                    title={vol.raq_from_tour_code ? `Resté à quai — tournée ${vol.raq_from_tour_code}` : 'Resté à quai'}
                  >
                    RAQ
                  </span>
                )}
                {/* Découper (#35) : le seul moyen était le clic droit sur la
                    pastille de carte, et la part était plafonnée par la capacité
                    restante. Ici, le volume entier est découpable à volonté. */}
                {!consumed && onSplitVolume && vol.eqp_count > 0.5 && (
                  <button
                    type="button"
                    className="px-1.5 py-0.5 rounded border text-[10px] font-semibold transition-all hover:opacity-80"
                    style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}
                    title="Découper ce volume en deux parts"
                    onClick={(e) => { e.stopPropagation(); onSplitVolume(vol) }}
                  >
                    Découper
                  </button>
                )}
                {vol.weight_kg && <span>{vol.weight_kg} kg</span>}
                {dist != null && (
                  <span className="ml-auto font-semibold" style={{ color: 'var(--color-primary)' }}>
                    {Math.round(dist * 10) / 10} km
                  </span>
                )}
              </div>
              {vol.dispatch_date && (
                <div className="text-[10px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  {t('tourPlanning.dispatchInfo')} {formatDate(vol.dispatch_date)}{vol.dispatch_time ? ` ${vol.dispatch_time}` : ''}
                </div>
              )}
              {consumed && (
                <div className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>✓ {t('tourPlanning.assigned')}</div>
              )}
            </div>
          )
        })}

        {volumes.length === 0 && (
          <p className="text-sm text-center py-8" style={{ color: 'var(--text-muted)' }}>
            {t('common.noData')}
          </p>
        )}
      </div>
    </div>
  )
}
