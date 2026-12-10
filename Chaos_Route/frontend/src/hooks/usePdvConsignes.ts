/* Consignes magasins en vigueur sur une plage de jours, par PDV (10/12) /
   Store instructions in force over a few days, keyed by PDV.

   Les écrans de planification travaillent sur un jour de répartition ou de
   prestation, alors que la livraison tombe souvent le lendemain matin : on
   charge donc le jour affiché ET les suivants demandés, chaque consigne portant
   le jour auquel elle s'applique. */

import { useEffect, useState } from 'react'
import api from '../services/api'

export interface DayConsigne {
  id: number
  pdv_id: number
  kind: string
  kind_label: string
  summary: string
  time_start: string | null
  time_end: string | null
  temperature_class: string | null
  day: string
}

function shift(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

export function usePdvConsignes(day: string | null | undefined, extraDays = 1): Map<number, DayConsigne[]> {
  const [map, setMap] = useState<Map<number, DayConsigne[]>>(new Map())
  useEffect(() => {
    if (!day) return
    let alive = true
    const days = Array.from({ length: extraDays + 1 }, (_, i) => shift(day, i))
    Promise.all(days.map((d) => api.get<Record<string, Omit<DayConsigne, 'day'>[]>>('/pdv-consignes/for-day', { params: { day: d } })
      .then((r) => ({ d, data: r.data })).catch(() => ({ d, data: {} as Record<string, Omit<DayConsigne, 'day'>[]> }))))
      .then((res) => {
        if (!alive) return
        const m = new Map<number, DayConsigne[]>()
        for (const { d, data } of res) {
          for (const [pid, list] of Object.entries(data)) {
            const arr = m.get(Number(pid)) ?? []
            for (const c of list) if (!arr.some((x) => x.id === c.id)) arr.push({ ...c, day: d })
            m.set(Number(pid), arr)
          }
        }
        setMap(m)
      })
    return () => { alive = false }
  }, [day, extraDays])
  return map
}

/* Texte d'infobulle / Tooltip text */
export function consigneTooltip(list: DayConsigne[]): string {
  return list.map((c) => `${c.day.split('-').reverse().slice(0, 2).join('/')} : ${c.summary}`).join('\n')
}
