/* Changer le gabarit d'une tournée sans la déconstruire (#133) /
   Change a tour's vehicle type in place.

   Gaetan (08/12) : « Il n'est plus possible de choisir un porteur une fois
   qu'on a choisi une remorque sans devoir déconstruire la tournée. Il faudrait
   la possibilité de changer au départ de l'ordo et sur la feuille de travail
   la tournée prévue en remorque 54 Eqc en Porteur. »

   Mêmes règles qu'à la construction et à la planification : un gabarit refusé
   par la fiche d'un PDV du tour, ou incompatible avec le moyen déjà affecté,
   est refusé par le serveur. Le forcer demande le droit « Forcer un moyen de
   transport non adapté » (#43, solution b) et une double confirmation. */

import { useState } from 'react'
import api from '../../services/api'
import { useAuthStore } from '../../stores/useAuthStore'
import { VEHICLE_TYPE_DEFAULTS, SELECTABLE_VEHICLE_TYPES } from '../../types'
import type { PDV, Tour, VehicleType } from '../../types'
import { blockedVehicleTypesFor, confirmForceVehicle, vehicleViolationText } from '../../utils/vehicleOverride'

function errDetail(e: unknown): { status?: number; detail?: string } {
  const err = e as { response?: { status?: number; data?: { detail?: unknown } } }
  const d = err?.response?.data?.detail
  return { status: err?.response?.status, detail: typeof d === 'string' ? d : undefined }
}

export default function VehicleTypeSwitch({ tour, pdvMap, onChanged, width = 104 }: {
  tour: Tour
  pdvMap: Map<number, PDV>
  onChanged: () => void
  width?: number
}) {
  const canUpdate = useAuthStore((s) => s.hasPermission('tour-planning', 'update'))
  const canForce = useAuthStore((s) => s.hasPermission('vehicle-override', 'update'))
  const [busy, setBusy] = useState(false)
  const current = tour.vehicle_type as VehicleType | undefined
  const label = current && VEHICLE_TYPE_DEFAULTS[current] ? VEHICLE_TYPE_DEFAULTS[current].label : (tour.vehicle_type ?? '—')
  const editable = canUpdate && (tour.status === 'DRAFT' || tour.status === 'VALIDATED') && !tour.barrier_exit_time
    && tour.tour_type !== 'NAVETTE'
  const badgeStyle = { width, backgroundColor: 'rgba(249,115,22,0.15)', color: 'var(--color-primary)' }

  if (!editable) {
    return (
      <span className="text-[10px] font-bold px-1 py-0.5 rounded shrink-0 truncate text-center" style={badgeStyle}
        title={`${label}(${tour.capacity_eqp ?? 0})`}>
        {label}({tour.capacity_eqp ?? 0})
      </span>
    )
  }

  const blocked = blockedVehicleTypesFor((tour.stops ?? []).map((s) => pdvMap.get(s.pdv_id)))

  const change = async (vt: VehicleType) => {
    if (vt === current) return
    const body = { vehicle_type: vt, capacity_eqp: VEHICLE_TYPE_DEFAULTS[vt].capacity_eqp }
    setBusy(true)
    try {
      try {
        await api.put(`/tours/${tour.id}`, body)
      } catch (e) {
        const { status, detail } = errDetail(e)
        if (status === 422 && detail?.startsWith('VEHICLE_TYPE:')) {
          const why = vehicleViolationText(detail)
          if (!canForce) {
            alert(`${tour.code} — gabarit ${VEHICLE_TYPE_DEFAULTS[vt].label} refusé :\n\n${why}\n\nLe forcer demande le droit « Forcer un moyen de transport non adapté ».`)
            return
          }
          if (!confirmForceVehicle(why)) return
          await api.put(`/tours/${tour.id}`, body, { params: { force_vehicle: true } })
        } else {
          alert(detail ?? 'Changement de gabarit impossible.')
          return
        }
      }
      onChanged()
    } catch (e) {
      alert(errDetail(e).detail ?? 'Changement de gabarit impossible.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <select
      value={current ?? ''}
      disabled={busy}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => { if (e.target.value) change(e.target.value as VehicleType) }}
      className="text-[10px] font-bold px-0.5 py-0.5 rounded shrink-0 border-0 cursor-pointer"
      style={badgeStyle}
      title="Changer le gabarit de la tournée"
    >
      {!current && <option value="">—</option>}
      {current && !SELECTABLE_VEHICLE_TYPES.includes(current) && <option value={current}>{label}({tour.capacity_eqp ?? 0})</option>}
      {SELECTABLE_VEHICLE_TYPES.map((vt) => {
        const why = blocked.get(vt)
        return (
          <option key={vt} value={vt} disabled={!!why && !canForce} title={why}>
            {VEHICLE_TYPE_DEFAULTS[vt].label}({vt === current ? (tour.capacity_eqp ?? 0) : VEHICLE_TYPE_DEFAULTS[vt].capacity_eqp}){why ? ' ⚠ refusé PDV' : ''}
          </option>
        )
      })}
    </select>
  )
}
