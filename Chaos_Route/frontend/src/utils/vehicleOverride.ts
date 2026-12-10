/* Moyen de transport non adapté : contrôles et forçage (#43, #132, #133) /
   Vehicle type checks and override helpers. */

import { VEHICLE_TYPE_DEFAULTS } from '../types'
import type { PDV, VehicleType } from '../types'

/* Gabarits refusés par au moins un PDV, avec la raison / Refused types + reason */
export function blockedVehicleTypesFor(pdvs: (PDV | undefined)[]): Map<VehicleType, string> {
  const blocked = new Map<VehicleType, string>()
  for (const pdv of pdvs) {
    if (!pdv?.allowed_vehicle_types) continue
    const allowed = new Set(pdv.allowed_vehicle_types.split('|').filter(Boolean))
    if (allowed.size === 0) continue
    for (const vt of Object.keys(VEHICLE_TYPE_DEFAULTS) as VehicleType[]) {
      if (allowed.has(vt) || blocked.has(vt)) continue
      blocked.set(vt, `${pdv.code} — ${pdv.name} n'accepte pas ce gabarit (${[...allowed].map((a) => VEHICLE_TYPE_DEFAULTS[a as VehicleType]?.label ?? a).join(', ')})`)
    }
  }
  return blocked
}

/* Double alerte du forçage (#75 : « en nous avertissant que normalement cela
   n'est pas possible (double alerte) »). / Double warning before forcing. */
export function confirmForceVehicle(reasons: string): boolean {
  if (!window.confirm(`Moyen de transport non adapté :\n\n${reasons}\n\nNormalement cela n'est pas possible. Forcer quand même ?`)) return false
  return window.confirm('Confirmez-vous le forçage ? Il sera enregistré à votre nom dans l’historique de la tournée.')
}

/* Rendre lisible un refus VEHICLE_TYPE du serveur / Readable VEHICLE_TYPE refusal */
export function vehicleViolationText(detail: string): string {
  return detail.replace(/^VEHICLE_TYPE:/, '').split(' | ').map((v) => v
    .replace(/^TYPE_NOT_ALLOWED:/, 'Refusé par la fiche PDV : ')
    .replace(/^GABARIT:/, 'Gabarit : ')).join('\n')
}

