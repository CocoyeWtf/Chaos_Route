/* Feuille de travail — placer les chauffeurs (#89 / #111) /
   Driver worksheet — place base drivers on the day's tours by drag & drop.

   V1 : une feuille large des tournées du jour (N° | H.Dép | Chauffeur | Trac |
   Semi | Départ | Arrivée | PDV n + E.Pn | Eqc | Km | T.Tour | Retour | Coût),
   un panneau « Chauffeurs » à droite (Tours / Km / Reste sur 12:00), et un
   glisser-déposer qui crée des affectations EN ATTENTE, contrôlées puis
   validées en lot via POST /api/tours/assign-drivers (dry_run puis ferme).

   Évolutions (retours de Gaetan / Guillaume, 27/11 → 03/12) :
   - #128 : la feuille montre un JOUR DE PRESTATION (date de livraison), plus
     la date de répartition. Le temps d'un chauffeur se compte par POSTE : une
     coupure d'au moins 9 h ouvre une nouvelle journée ; un poste qui passe
     minuit (21 h → 05 h, ou 15 h 30 puis 01 h) reste sur le jour où il a
     commencé. Deux tournées d'une même répartition livrées deux jours
     différents ne s'additionnent donc plus.
   - #89 / #131 : on ordonnance depuis la feuille. Heure de départ et
     priorité sont saisissables ; une tournée pas encore ordonnancée apparaît
     (avec sa répartition) et se planifie en lui donnant une heure et un
     chauffeur base + tracteur, ou un moyen presté.
   - #130 : les tournées qui ne portent que du Gel sont surlignées en bleu clair.

   Phase 2 (volontairement non construit) :
   - calendrier de présence hebdomadaire des chauffeurs ;
   - déplacer des PDV d'une tournée à l'autre ;
   - glisser une tournée entière pour réordonner la feuille ;
   - fenêtres détachables ;
   - export Excel de la feuille.
*/

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useApi } from '../hooks/useApi'
import { useAppStore } from '../stores/useAppStore'
import { useAuthStore } from '../stores/useAuthStore'
import api from '../services/api'
import { driverWorksOn } from '../types'
import type { Tour, BaseLogistics, Contract, PDV, Vehicle, BaseDriver } from '../types'

/* Journée de référence d'un chauffeur : 12 h / Driver's reference day: 12 h */
const DAY_MINUTES = 12 * 60

/* #128 — Coupure qui sépare deux journées de travail d'un même chauffeur :
   9 h, le repos journalier réduit. En dessous, la tournée suivante prolonge le
   poste en cours, même après minuit. / Rest gap that starts a new work day. */
const REST_GAP_MINUTES = 9 * 60

/* #128 — Répartitions dont on montre les tournées pas encore ordonnancées */
const UNSCHEDULED_LOOKBACK_DAYS = 7

/* Type MIME du glisser-déposer / Drag & drop payload type */
const DND_TYPE = 'application/x-chaos-driver'

/* Modification en attente d'une tournée. Un champ ABSENT = inchangé.
   driver_name null = retirer le chauffeur. / Pending change; absent = unchanged. */
interface PendingAssignment {
  driver_name?: string | null
  driver_code_infolog?: string | null
  /* #89 : moyen presté glissé sur la tournée (change le contrat). */
  contract_id?: number
  /* #131 : heure de départ et priorité saisies sur la feuille */
  departure_time?: string
  priority?: number | null
  /* #89 : tracteur du parc pour un chauffeur base sur une tournée à ordonnancer */
  tractor_id?: number | null
}

/* Jour ISO -> numéro de jour (UTC, sans fuseau) / ISO day -> day number */
function dayNum(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number)
  return Math.round(Date.UTC(y, m - 1, d) / 86400000)
}
/* Décaler un jour ISO / Shift an ISO day */
function shiftDay(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10)
}
function hmToMin(t: string): number {
  const [h, mi] = t.split(':').map(Number)
  return h * 60 + (mi || 0)
}
/* « 2026-12-02 » -> « 02/12 » */
function fmtDayShort(iso: string | null | undefined): string {
  if (!iso) return ''
  const [, m, d] = iso.split('-')
  return `${d}/${m}`
}

/* #89 — Ligne du panneau Chauffeurs : chauffeur base OU moyen presté (contrat).
   « loan » = vient d'un autre site que celui affiché ; « siteInconnu » = contrat
   sans site habituel renseigné. / Driver panel row: base driver or contract. */
interface PanelRow {
  key: string
  kind: 'driver' | 'contract'
  id: number
  name: string
  code: string | null
  trac: string | null
  tours: number
  km: number
  remaining: number
  works: boolean
  loan: boolean
  siteInconnu: boolean
  title: string
}

/* « 3|5 » -> [3, 5] ; vide = prêtable partout / Loanable sites */
function parseIds(v: string | null | undefined): number[] {
  return (v ?? '').split('|').map(Number).filter((n) => Number.isFinite(n) && n > 0)
}
function loanableTo(loanIds: string | null | undefined, baseId: number): boolean {
  const ids = parseIds(loanIds)
  return ids.length === 0 || ids.includes(baseId)
}

/* Chevauchement horaire de deux tournées du même jour (retour après minuit géré) */
function toursOverlap(a: Tour, b: Tour): boolean {
  if (!a.departure_time || !a.return_time || !b.departure_time || !b.return_time) return false
  if ((a.delivery_date || a.date) !== (b.delivery_date || b.date)) return false
  const m = (t: string) => { const [h, mi] = t.split(':').map(Number); return h * 60 + mi }
  const a0 = m(a.departure_time); let a1 = m(a.return_time); if (a1 <= a0) a1 += 1440
  const b0 = m(b.departure_time); let b1 = m(b.return_time); if (b1 <= b0) b1 += 1440
  return a0 < b1 && a1 > b0
}

interface AssignAlert {
  type: 'CHEVAUCHEMENT' | 'REPOS' | string
  driver_name: string
  tour_codes: string[]
  message: string
}

interface AssignResponse {
  dry_run: boolean
  modifies?: number
  alertes: AssignAlert[]
  recap: Record<string, { tours: number; minutes: number; km: number }>
  introuvables: number[]
}

/* Alerte rédigée pour l'écran / Alert phrased for display */
interface DisplayAlert {
  kind: string
  tourCode: string
  text: string
}

/* Minutes -> « H:MM » (négatif accepté) / Minutes -> "H:MM" (negative allowed) */
/* #89 — Gabarit imposé par les PDV de la tournée (fiche PDV, « types de
   véhicules autorisés »). Gaetan : « proposer une semi spécifique pour certains
   PDV afin que le quai ne se trompe pas : une semi courte pour le 9862, un
   porteur surbaissé pour le 13151 ». Rien à signaler si la semi standard passe
   partout ; sinon le plus grand gabarit accepté par TOUS les PDV. /
   Largest vehicle type accepted by every stop, when a standard semi is not. */
const GABARITS: [string, string][] = [
  ['SEMI_COURTE', 'Semi courte'],
  ['PORTEUR_REMORQUE', 'Porteur + remorque'],
  ['PORTEUR', 'Porteur'],
  ['PORTEUR_SURBAISSE', 'Porteur surbaissé'],
  ['CITY', 'City'],
  ['VL', 'VL'],
]

function gabaritImpose(pdvList: (PDV | undefined)[]): { label: string; pdvs: string[] } | null {
  const listes = pdvList
    .filter((p): p is PDV => !!p?.allowed_vehicle_types)
    .map((p) => ({ code: p.code, types: (p.allowed_vehicle_types ?? '').split('|').filter(Boolean) }))
  if (listes.length === 0) return null
  const contraints = listes.filter((l) => !l.types.includes('SEMI')).map((l) => l.code)
  const final = listes.slice(1).reduce((acc, l) => acc.filter((x) => l.types.includes(x)), listes[0].types)
  if (final.includes('SEMI')) return null
  const found = GABARITS.find(([k]) => final.includes(k))
  return { label: found ? found[1] : 'Aucun gabarit commun', pdvs: contraints }
}

function fmtHM(min: number | null | undefined): string {
  if (min == null || Number.isNaN(min)) return '—'
  const sign = min < 0 ? '-' : ''
  const abs = Math.round(Math.abs(min))
  return `${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}`
}

function fmtKm(km: number | null | undefined): string {
  return km == null ? '—' : Math.round(km).toLocaleString('fr-FR')
}

function fmtCost(c: number | null | undefined): string {
  return c == null ? '—' : `${c.toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: 0 })} €`
}

function fmtEqc(e: number | null | undefined): string {
  if (e == null) return ''
  return Number.isInteger(e) ? String(e) : e.toFixed(1)
}

function driverDisplayName(d: BaseDriver): string {
  return `${d.last_name} ${d.first_name}`
}

/* Message en clair d'une erreur API / Plain message from an API error */
function apiErrorMessage(e: unknown): string {
  const err = e as { response?: { data?: { detail?: unknown } }; message?: string }
  const detail = err?.response?.data?.detail
  if (typeof detail === 'string') return detail
  return err?.message || 'Erreur inconnue'
}

/* Style commun des champs / Shared input style */
const INPUT_STYLE = { backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }

/* Largeurs des colonnes figées (sticky) / Sticky column widths */
const W_CODE = 88
const W_TIME = 76
const W_DRIVER = 170

/* #130 — Tournées qui ne portent que du Gel : bleu clair, opaque pour les
   colonnes figées. / Frozen-only tours: light blue. */
const GEL_ROW_BG = 'color-mix(in srgb, #38bdf8 22%, var(--bg-secondary))'

/* Une tournée « Gel uniquement » : type de température de la tournée */
function isGelOnly(t: Tour): boolean {
  return t.temperature_type === 'GEL'
}

export default function DriverWorksheet() {
  const { selectedRegionId } = useAppStore()
  const canUpdate = useAuthStore((s) => s.hasPermission('tour-planning', 'update'))

  const [selectedDate, setSelectedDate] = useState(() => new Date().toISOString().slice(0, 10))
  const [baseFilter, setBaseFilter] = useState<number | ''>('')
  const [driverBaseFilter, setDriverBaseFilter] = useState<number | ''>('')
  const [driverSearch, setDriverSearch] = useState('')
  const [hideNoTimeLeft, setHideNoTimeLeft] = useState(false)
  /* #89 : afficher aussi les chauffeurs / moyens d'autres sites prêtables ici */
  const [showLoans, setShowLoans] = useState(false)

  const regionParams = selectedRegionId ? { region_id: selectedRegionId } : undefined
  const { data: bases } = useApi<BaseLogistics>('/bases', regionParams)
  const { data: contracts } = useApi<Contract>('/contracts', regionParams)
  const { data: pdvs } = useApi<PDV>('/pdvs', regionParams)
  const { data: vehicles } = useApi<Vehicle>('/vehicles', regionParams)
  const { data: baseDrivers } = useApi<BaseDriver>('/base-drivers')

  const baseMap = useMemo(() => new Map(bases.map((b) => [b.id, b])), [bases])
  const contractMap = useMemo(() => new Map(contracts.map((c) => [c.id, c])), [contracts])
  const pdvMap = useMemo(() => new Map(pdvs.map((p) => [p.id, p])), [pdvs])
  const vehicleMap = useMemo(() => new Map(vehicles.map((v) => [v.id, v])), [vehicles])
  /* Tracteurs du parc en service, pour ordonnancer en chauffeur base (#89) */
  const tractors = useMemo(
    () => vehicles.filter((v) => v.fleet_vehicle_type === 'TRACTEUR' && v.status === 'ACTIVE')
      .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true })),
    [vehicles],
  )

  /* #128 — Tournées chargées : jour de prestation ± 1 (postes de nuit) et
     tournées à ordonnancer des dernières répartitions. / Loaded tours. */
  const [allTours, setAllTours] = useState<Tour[]>([])
  /* #89 : durée estimée des tournées pas encore ordonnancées (sans heure de
     départ, le serveur n'a pas encore calculé leur durée) / Estimated durations */
  const [estimated, setEstimated] = useState<Record<number, number>>({})
  const [loadingTours, setLoadingTours] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  /* Tournées de la feuille : livrées ce jour-là, ou pas encore datées ni
     ordonnancées (elles prendront ce jour en recevant leur heure). /
     Sheet tours: delivered that day, or not yet dated nor scheduled. */
  const tours = useMemo(
    () => allTours.filter((t) => t.delivery_date === selectedDate || (!t.delivery_date && !t.departure_time)),
    [allTours, selectedDate],
  )

  /* Affectations en attente, par tournée / Pending assignments per tour */
  const [pending, setPending] = useState<Map<number, PendingAssignment>>(new Map())
  const [checking, setChecking] = useState(false)
  const [saving, setSaving] = useState(false)
  /* Résultat du dernier contrôle (null = pas encore contrôlé) / Last check result */
  const [checkAlerts, setCheckAlerts] = useState<DisplayAlert[] | null>(null)
  const [flash, setFlash] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  /* Survol de dépôt / Drop hover */
  const [dropTourId, setDropTourId] = useState<number | null>(null)

  /* Ignorer une réponse arrivée après un changement de date / Drop stale responses */
  const loadSeq = useRef(0)
  const loadTours = useCallback(async () => {
    if (!selectedDate) return
    const seq = ++loadSeq.current
    setLoadingTours(true)
    setLoadError(null)
    try {
      /* limit explicite : l'endpoint plafonne à 200 par défaut (cf. TourScheduler). /
         Explicit limit: the endpoint defaults to 200. */
      const fromRepart = shiftDay(selectedDate, -UNSCHEDULED_LOOKBACK_DAYS)
      const [{ data: dated }, { data: unscheduled }, est] = await Promise.all([
        api.get<Tour[]>('/tours/', {
          params: { delivery_date_from: shiftDay(selectedDate, -1), delivery_date_to: shiftDay(selectedDate, 1), limit: 2000 },
        }),
        api.get<Tour[]>('/tours/', {
          params: { date_from: fromRepart, date_to: selectedDate, scheduled: false, limit: 2000 },
        }),
        api.get<Record<number, number>>('/tours/estimated-durations', { params: { date_from: fromRepart, date_to: selectedDate } })
          .catch(() => ({ data: {} as Record<number, number> })),
      ])
      if (seq === loadSeq.current) {
        const byId = new Map<number, Tour>()
        for (const t of dated) byId.set(t.id, t)
        for (const t of unscheduled) if (!t.delivery_date) byId.set(t.id, t)
        setAllTours([...byId.values()])
        setEstimated(est.data)
      }
    } catch (e) {
      if (seq === loadSeq.current) {
        setAllTours([])
        setLoadError(apiErrorMessage(e))
      }
    } finally {
      if (seq === loadSeq.current) setLoadingTours(false)
    }
  }, [selectedDate])

  useEffect(() => {
    loadTours()
  }, [loadTours])

  /* Changer de date abandonne les affectations en attente (elles visent d'autres
     tournées). / Changing the date drops pending assignments. */
  const changeDate = (d: string) => {
    if (pending.size > 0 && !window.confirm(`${pending.size} affectation(s) en attente seront abandonnées. Continuer ?`)) return
    setPending(new Map())
    setCheckAlerts(null)
    setFlash(null)
    setSelectedDate(d)
  }

  const changeBase = (v: number | '') => {
    setBaseFilter(v)
    /* Le panneau chauffeurs suit la base de la feuille / Driver panel follows */
    setDriverBaseFilter(v)
  }

  /* Chauffeur effectif d'une tournée (attente prioritaire) / Effective driver */
  const effectiveDriver = useCallback((t: Tour): string | null => {
    const p = pending.get(t.id)
    if (p?.contract_id) return null
    if (p && p.driver_name !== undefined) return p.driver_name
    return t.driver_name || null
  }, [pending])

  /* Contrat effectif d'une tournée (attente prioritaire) / Effective contract */
  const effectiveContract = useCallback((t: Tour): number | null => {
    const p = pending.get(t.id)
    if (p?.contract_id) return p.contract_id
    if (p?.tractor_id) return null
    return t.contract_id ?? null
  }, [pending])

  /* Tracteur effectif (parc propre) / Effective own tractor */
  const effectiveTractor = useCallback((t: Tour): number | null => {
    const p = pending.get(t.id)
    if (p?.contract_id) return null
    if (p?.tractor_id !== undefined) return p.tractor_id
    return t.tractor_id ?? null
  }, [pending])

  /* Heure de départ effective / Effective departure time */
  const effectiveTime = useCallback((t: Tour): string | null => {
    const p = pending.get(t.id)
    return p?.departure_time || t.departure_time || null
  }, [pending])

  /* #128 — Charge d'un moyen (chauffeur ou presté) sur le JOUR DE PRESTATION
     affiché, poste par poste. Les tournées du moyen (veille, jour, lendemain)
     sont rangées dans le temps ; une coupure ≥ 9 h ouvre un nouveau poste, et
     un poste compte pour le jour où il commence. Une tournée encore sans
     heure compte pour le jour affiché. / Load per work shift for the day. */
  const loadFor = useCallback((match: (t: Tour) => boolean) => {
    const D = dayNum(selectedDate)
    const res = { tours: 0, km: 0, minutes: 0, tractor: null as number | null }
    const add = (t: Tour, dur: number) => {
      res.tours += 1
      res.km += t.total_km ?? 0
      res.minutes += dur
      const tr = effectiveTractor(t)
      if (!res.tractor && tr) res.tractor = tr
    }
    const placed: { start: number; end: number; t: Tour; dur: number }[] = []
    for (const t of allTours) {
      if (!match(t)) continue
      const dur = t.total_duration_minutes ?? estimated[t.id] ?? 0
      const time = effectiveTime(t)
      const day = t.delivery_date || (pending.get(t.id)?.departure_time ? selectedDate : null)
      if (!time || !day) {
        /* Sans heure : comptée pour le jour affiché si elle y figure */
        if (!t.delivery_date || t.delivery_date === selectedDate) add(t, dur)
        continue
      }
      const start = dayNum(day) * 1440 + hmToMin(time)
      placed.push({ start, end: start + dur, t, dur })
    }
    placed.sort((a, b) => a.start - b.start)
    let curShift: number | null = null
    let lastEnd = -Infinity
    for (const x of placed) {
      if (curShift === null || x.start - lastEnd >= REST_GAP_MINUTES) curShift = Math.floor(x.start / 1440)
      lastEnd = Math.max(lastEnd, x.end)
      if (curShift === D) add(x.t, x.dur)
    }
    return res
  }, [allTours, estimated, effectiveTime, effectiveTractor, pending, selectedDate])

  /* Tournées affichées, triées par heure de départ puis code /
     Displayed tours, sorted by departure time then code */
  const visibleTours = useMemo(() => {
    const list = baseFilter === '' ? tours : tours.filter((t) => t.base_id === baseFilter)
    return [...list].sort((a, b) => {
      const ta = a.departure_time || '99:99'
      const tb = b.departure_time || '99:99'
      if (ta !== tb) return ta < tb ? -1 : 1
      return (a.code || '').localeCompare(b.code || '')
    })
  }, [tours, baseFilter])

  const maxStops = useMemo(
    () => visibleTours.reduce((m, t) => Math.max(m, t.stops?.length ?? 0), 0),
    [visibleTours],
  )

  const totals = useMemo(() => ({
    count: visibleTours.length,
    km: visibleTours.reduce((s, t) => s + (t.total_km ?? 0), 0),
    cost: visibleTours.reduce((s, t) => s + (t.total_cost ?? 0), 0),
  }), [visibleTours])

  /* Charge par chauffeur sur TOUTES les bases (pas seulement la base filtrée),
     affectations en attente comprises, par poste (#128). / Load per driver. */
  const driverLoad = useMemo(() => {
    const m = new Map<string, { tours: number; km: number; minutes: number; tractor: string | null; tractorId: number | null }>()
    const names = new Set(allTours.map((t) => effectiveDriver(t)).filter((n): n is string => !!n))
    for (const name of names) {
      const l = loadFor((t) => effectiveDriver(t) === name)
      if (l.tours === 0) continue
      m.set(name, { ...l, tractor: l.tractor ? (vehicleMap.get(l.tractor)?.code ?? null) : null, tractorId: l.tractor })
    }
    return m
  }, [allTours, effectiveDriver, loadFor, vehicleMap])

  const driverByName = useMemo(
    () => new Map(baseDrivers.map((d) => [driverDisplayName(d), d])),
    [baseDrivers],
  )

  /* #89 — Charge par moyen presté : les tournées confiées au contrat sans
     tracteur propre. / Load per contract (subcontracted tours). */
  const contractLoad = useMemo(() => {
    const m = new Map<number, { tours: number; km: number; minutes: number }>()
    const ids = new Set(allTours.filter((t) => !effectiveTractor(t)).map((t) => effectiveContract(t)).filter((c): c is number => !!c))
    for (const cid of ids) {
      const l = loadFor((t) => effectiveContract(t) === cid && !effectiveTractor(t))
      if (l.tours > 0) m.set(cid, l)
    }
    return m
  }, [allTours, effectiveContract, effectiveTractor, loadFor])

  /* Liste du panneau chauffeurs (#89) : chauffeurs base + moyens prestés.
     Un site choisi montre ses moyens habituels ; « Afficher aussi les prêts »
     ajoute, en italique, ceux des autres sites prêtables ici. Jamais bloquant :
     on peut toujours glisser un moyen d'un autre site. / Driver panel rows. */
  const driverRows = useMemo((): PanelRow[] => {
    const q = driverSearch.trim().toLowerCase()
    const B = driverBaseFilter
    const rows: PanelRow[] = []
    for (const d of baseDrivers) {
      if (d.status !== 'ACTIVE') continue
      const home = B === '' || d.base_id === B
      const loan = !home && loanableTo(d.loan_base_ids, B as number)
      if (!home && !(showLoans && loan)) continue
      const name = driverDisplayName(d)
      const load = driverLoad.get(name)
      const works = driverWorksOn(d.work_days, selectedDate)
      rows.push({
        key: `d${d.id}`, kind: 'driver', id: d.id, name, code: d.code_infolog || null,
        trac: load?.tractor ?? null, tours: load?.tours ?? 0, km: load?.km ?? 0,
        remaining: DAY_MINUTES - (load?.minutes ?? 0), works, loan: !home, siteInconnu: false,
        title: works ? `${d.code_infolog || ''} — glisser sur une tournée` : `Repos ce jour (régime : ${d.work_days})`,
      })
    }
    for (const c of contracts) {
      if (c.start_date && c.start_date > selectedDate) continue
      if (c.end_date && c.end_date < selectedDate) continue
      const indispo = (c.schedules ?? []).some((sc) => sc.date === selectedDate && !sc.is_available)
      const siteInconnu = c.home_base_id == null
      const home = B === '' || c.home_base_id === B
      const loan = !home && loanableTo(c.loan_base_ids, B as number)
      if (!home && !(showLoans && loan)) continue
      const load = contractLoad.get(c.id)
      const siteNom = c.home_base_id != null ? baseMap.get(c.home_base_id)?.code : undefined
      rows.push({
        key: `c${c.id}`, kind: 'contract', id: c.id,
        name: c.vehicle_name || c.transporter_name, code: null, trac: c.code,
        tours: load?.tours ?? 0, km: load?.km ?? 0, remaining: DAY_MINUTES - (load?.minutes ?? 0),
        works: !indispo, loan: !home, siteInconnu,
        title: `${c.code} — ${c.transporter_name} (presté${siteNom ? `, site ${siteNom}` : ', site habituel non renseigné'})`
          + (indispo ? ' — indisponible ce jour' : ' — glisser sur une tournée'),
      })
    }
    return rows
      .filter((r) => !q || r.name.toLowerCase().includes(q) || (r.code || '').toLowerCase().includes(q) || (r.trac || '').toLowerCase().includes(q))
      .filter((r) => !hideNoTimeLeft || r.remaining > 0)
      /* Les moyens du site d'abord, les prêts ensuite, chacun par ordre alphabétique */
      .sort((a, b) => (Number(a.loan) - Number(b.loan)) || a.name.localeCompare(b.name, 'fr', { numeric: true }))
  }, [baseDrivers, contracts, baseMap, driverBaseFilter, showLoans, driverSearch, hideNoTimeLeft, driverLoad, contractLoad, selectedDate])

  /* --- Affectations en attente / Pending assignments --- */

  /* Fusionner une modification dans l'attente de la tournée ; un champ revenu
     à sa valeur d'origine disparaît, et une attente vide est retirée. /
     Merge a change into the tour's pending entry; drop no-op fields. */
  const patchPending = (tour: Tour, patch: PendingAssignment | undefined) => {
    setPending((prev) => {
      const next = new Map(prev)
      if (patch === undefined) {
        next.delete(tour.id)
      } else {
        const p: PendingAssignment = { ...(prev.get(tour.id) ?? {}), ...patch }
        if (p.driver_name !== undefined && (p.driver_name || null) === (tour.driver_name || null) && !p.contract_id) {
          delete p.driver_name
          delete p.driver_code_infolog
        }
        if (p.contract_id !== undefined && p.contract_id === tour.contract_id && !tour.tractor_id) delete p.contract_id
        if (p.departure_time !== undefined && (p.departure_time || null) === (tour.departure_time || null)) delete p.departure_time
        if (p.priority !== undefined && (p.priority ?? null) === (tour.priority ?? null)) delete p.priority
        if (p.tractor_id !== undefined && (p.tractor_id ?? null) === (tour.tractor_id ?? null)) delete p.tractor_id
        if (Object.keys(p).length === 0) next.delete(tour.id)
        else next.set(tour.id, p)
      }
      return next
    })
    setCheckAlerts(null)
    setFlash(null)
  }

  const assignDriverToTour = (tourId: number, driverId: number) => {
    const tour = tours.find((t) => t.id === tourId)
    const driver = baseDrivers.find((d) => d.id === driverId)
    if (!tour || !driver) return
    const name = driverDisplayName(driver)
    const patch: PendingAssignment = { driver_name: name, driver_code_infolog: driver.code_infolog || null }
    /* #89 — Tournée à ordonnancer : il lui faudra un tracteur du parc ; on
       propose celui que le chauffeur a déjà ce jour-là. / Suggest his tractor. */
    if (!tour.departure_time && !tour.tractor_id) {
      const tr = driverLoad.get(name)?.tractorId ?? null
      if (tr) patch.tractor_id = tr
    }
    setPending((prev) => {
      const next = new Map(prev)
      const cur = { ...(prev.get(tour.id) ?? {}) }
      delete cur.contract_id
      next.set(tour.id, { ...cur, ...patch })
      return next
    })
    patchPending(tour, {})
  }

  /* #89 — Glisser un moyen presté = confier la tournée à ce contrat. Une
     tournée déjà ordonnancée est réattribuée ; une tournée à ordonnancer le
     sera à la validation, avec l'heure saisie sur la ligne (#131). /
     Drop a contract on a tour (scheduled: reassign; unscheduled: schedule). */
  const assignContractToTour = (tourId: number, contractId: number) => {
    const tour = tours.find((t) => t.id === tourId)
    if (!tour) return
    setPending((prev) => {
      const next = new Map(prev)
      const cur = { ...(prev.get(tour.id) ?? {}) }
      delete cur.driver_name
      delete cur.driver_code_infolog
      delete cur.tractor_id
      next.set(tour.id, { ...cur, contract_id: contractId })
      return next
    })
    patchPending(tour, {})
    if (!tour.departure_time && !pending.get(tour.id)?.departure_time) {
      setFlash({ kind: 'error', text: `${tour.code} n'est pas encore ordonnancée : saisissez son heure de départ sur la ligne, puis validez.` })
    }
  }

  /* --- Glisser-déposer natif / Native drag & drop --- */

  const onDriverDragStart = (e: DragEvent<HTMLElement>, row: PanelRow) => {
    e.dataTransfer.setData(DND_TYPE, `${row.kind === 'contract' ? 'c' : 'd'}:${row.id}`)
    e.dataTransfer.setData('text/plain', row.name)
    e.dataTransfer.effectAllowed = 'copy'
    /* Fantôme « 365 - BLAIMONT (reste 12:00) » / Custom drag ghost */
    const ghost = document.createElement('div')
    const prefix = row.kind === 'contract' ? row.trac : row.code
    ghost.textContent = `${prefix ? `${prefix} - ` : ''}${row.name} (reste ${fmtHM(row.remaining)})`
    Object.assign(ghost.style, {
      position: 'fixed', top: '-1000px', left: '-1000px', padding: '4px 10px',
      background: '#f97316', color: '#fff', fontSize: '12px', fontWeight: '700',
      borderRadius: '6px', whiteSpace: 'nowrap', fontFamily: 'sans-serif',
    })
    document.body.appendChild(ghost)
    e.dataTransfer.setDragImage(ghost, 10, 10)
    setTimeout(() => ghost.remove(), 0)
  }

  const onTourDragOver = (e: DragEvent<HTMLTableRowElement>, tourId: number) => {
    if (!canUpdate || !e.dataTransfer.types.includes(DND_TYPE)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (dropTourId !== tourId) setDropTourId(tourId)
  }

  const onTourDrop = (e: DragEvent<HTMLTableRowElement>, tourId: number) => {
    e.preventDefault()
    setDropTourId(null)
    const [kind, raw] = e.dataTransfer.getData(DND_TYPE).split(':')
    const id = Number(raw)
    if (!id) return
    if (kind === 'c') assignContractToTour(tourId, id)
    else assignDriverToTour(tourId, id)
  }

  /* --- Contrôle et validation / Check and commit --- */

  /* Ce que la validation fera pour une tournée / What validation will do.
     - schedule : PUT /schedule (heure, priorité, moyen) — tournée à
       ordonnancer, ou heure / priorité modifiées ;
     - reassign : PUT /reassign — changement de presté d'une tournée ordonnancée ;
     - erreur   : information manquante, nommée. */
  type Plan = { schedule: boolean; reassign: boolean; error: string | null }
  const planFor = (t: Tour, p: PendingAssignment): Plan => {
    const time = p.departure_time || t.departure_time
    const changedTime = p.departure_time !== undefined || p.priority !== undefined
    if (!t.departure_time) {
      const wantsSchedule = !!p.departure_time || !!p.contract_id || p.tractor_id !== undefined || p.priority !== undefined
      if (!wantsSchedule) return { schedule: false, reassign: false, error: null }
      if (!time) return { schedule: false, reassign: false, error: 'Heure de départ à saisir pour ordonnancer cette tournée.' }
      if (!effectiveContract(t) && !effectiveTractor(t)) {
        return { schedule: false, reassign: false, error: 'Glissez un presté, ou un chauffeur base avec son tracteur, pour ordonnancer cette tournée.' }
      }
      return { schedule: true, reassign: false, error: null }
    }
    return { schedule: changedTime, reassign: !!p.contract_id, error: null }
  }

  const buildPayload = (dryRun: boolean) => ({
    dry_run: dryRun,
    assignments: [...pending.entries()]
      .filter(([, p]) => !p.contract_id && p.driver_name !== undefined)
      .map(([tour_id, p]) => ({
        tour_id,
        driver_name: p.driver_name ?? null,
        driver_code_infolog: p.driver_code_infolog ?? null,
      })),
  })

  /* Rédiger les alertes du serveur + contrôles locaux / Phrase server alerts + local checks */
  const toDisplayAlerts = (res: AssignResponse): DisplayAlert[] => {
    const out: DisplayAlert[] = []
    for (const a of res.alertes) {
      if (a.type === 'CHEVAUCHEMENT') {
        const [c1, c2] = a.tour_codes
        out.push({ kind: 'Chevauchement', tourCode: c1, text: `${a.driver_name} est aussi sur ${c2} aux mêmes heures.` })
      } else if (a.type === 'REPOS') {
        const d = driverByName.get(a.driver_name)
        out.push({
          kind: 'Repos',
          tourCode: a.tour_codes[0] ?? '',
          text: `${a.driver_name} ne travaille pas ce jour-là${d?.work_days ? ` (régime : ${d.work_days})` : ''}.`,
        })
      } else {
        out.push({ kind: a.type, tourCode: a.tour_codes.join(', '), text: a.message })
      }
    }
    for (const id of res.introuvables) {
      out.push({ kind: 'Introuvable', tourCode: `#${id}`, text: 'Cette tournée n’existe plus (supprimée entre-temps ?).' })
    }
    /* Contrôles locaux : dépassement de 12 h (une fois par chauffeur), tournée
       prestée / Local checks: over 12 h (once per driver), subcontracted tour */
    const overtimeSeen = new Set<string>()
    for (const [tourId, p] of pending) {
      const t = tours.find((x) => x.id === tourId)
      if (!t) continue
      const plan = planFor(t, p)
      if (plan.error) out.push({ kind: 'À compléter', tourCode: t.code, text: plan.error })
      const name = effectiveDriver(t)
      if (!name) continue
      const load = driverLoad.get(name)
      if (load && load.minutes > DAY_MINUTES && !overtimeSeen.has(name)) {
        overtimeSeen.add(name)
        out.push({ kind: 'Temps', tourCode: t.code, text: `${name} dépasse 12:00 sur sa journée (${fmtHM(load.minutes)}).` })
      }
      if (p.driver_name && effectiveContract(t) && !t.vehicle_id && !effectiveTractor(t)) {
        const c = contractMap.get(effectiveContract(t)!)
        out.push({ kind: 'Prestée', tourCode: t.code, text: `Tournée confiée au transporteur${c ? ` ${c.code}` : ''} : vérifier qu’un chauffeur base doit bien y être.` })
      }
    }
    /* #89 — Moyens prestés glissés : même contrat sur deux tournées aux mêmes
       heures, ou contrat indisponible ce jour. Signalé, jamais bloquant. */
    for (const [tourId, p] of pending) {
      if (!p.contract_id) continue
      const t = tours.find((x) => x.id === tourId)
      const c = contractMap.get(p.contract_id)
      if (!t) continue
      const tt = { ...t, departure_time: effectiveTime(t) ?? t.departure_time, delivery_date: t.delivery_date || selectedDate }
      for (const o of allTours) {
        if (o.id === t.id || effectiveContract(o) !== p.contract_id || effectiveTractor(o)) continue
        const oo = { ...o, departure_time: effectiveTime(o) ?? o.departure_time, delivery_date: o.delivery_date || selectedDate }
        if (toursOverlap(tt, oo)) out.push({ kind: 'Chevauchement', tourCode: t.code, text: `${c?.code ?? 'Ce contrat'} est aussi sur ${o.code} aux mêmes heures.` })
      }
      if ((c?.schedules ?? []).some((sc) => sc.date === selectedDate && !sc.is_available)) {
        out.push({ kind: 'Indisponible', tourCode: t.code, text: `${c?.code} est marqué indisponible ce jour (calendrier du contrat).` })
      }
    }
    return out.sort((a, b) => a.tourCode.localeCompare(b.tourCode))
  }

  const handleCheck = async () => {
    if (pending.size === 0) return
    setChecking(true)
    setFlash(null)
    try {
      const payload = buildPayload(true)
      const data: AssignResponse = payload.assignments.length > 0
        ? (await api.post<AssignResponse>('/tours/assign-drivers', payload)).data
        : { dry_run: true, alertes: [], recap: {}, introuvables: [] }
      setCheckAlerts(toDisplayAlerts(data))
    } catch (e) {
      setFlash({ kind: 'error', text: `Contrôle impossible : ${apiErrorMessage(e)}` })
    } finally {
      setChecking(false)
    }
  }

  /* Ordonnancer une tournée depuis la feuille (#89 / #131) : même appel que le
     bouton « Planifier » de l'ordonnancement. Le chevauchement est accepté
     (signalé au contrôle) ; dépassement de 10 h et fenêtre de livraison se
     confirment, comme à l'ordonnancement. / Schedule from the sheet. */
  const scheduleFromSheet = async (t: Tour, p: PendingAssignment): Promise<void> => {
    const contractId = effectiveContract(t)
    const tractorId = effectiveTractor(t)
    const c = contractId ? contractMap.get(contractId) : undefined
    const driverName = effectiveDriver(t)
    const driver = driverName ? driverByName.get(driverName) : undefined
    const body = {
      contract_id: contractId,
      tractor_id: tractorId,
      /* Presté : la remorque est au transporteur ; mixte / propre : on garde la nôtre */
      vehicle_id: c && c.trailer_supply === 'CARRIER' ? null : (t.vehicle_id ?? null),
      departure_time: p.departure_time || t.departure_time,
      delivery_date: t.delivery_date || selectedDate,
      driver_name: tractorId ? driverName : (t.driver_name || null),
      driver_code_infolog: tractorId ? (p.driver_code_infolog ?? driver?.code_infolog ?? t.driver_code_infolog ?? null) : (t.driver_code_infolog ?? null),
      priority: p.priority !== undefined ? p.priority : (t.priority ?? null),
      return_base_id: t.return_base_id ?? null,
      final_pickup_supplier_id: t.final_pickup_supplier_id ?? null,
      final_pickup_duration_minutes: t.final_pickup_duration_minutes ?? null,
    }
    const call = (force: boolean) => api.put(`/tours/${t.id}/schedule`, body, { params: { allow_overlap: true, ...(force ? { force: true } : {}) } })
    try {
      await call(false)
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
      if (typeof detail === 'string' && (detail.startsWith('OVER_10H:') || detail.startsWith('DELIVERY_WINDOW:'))) {
        const msg = detail.startsWith('OVER_10H:')
          ? `${t.code} : la tournée dépasse 10 h (${detail.replace('OVER_10H:', '')}).`
          : `${t.code} : fenêtre de livraison non respectée — ${detail.replace('DELIVERY_WINDOW:', '')}.`
        if (window.confirm(`${msg}\n\nOrdonnancer quand même ?`)) {
          await call(true)
          return
        }
        throw new Error('non confirmé', { cause: e })
      }
      throw e
    }
  }

  const handleValidate = async () => {
    if (pending.size === 0) return
    setSaving(true)
    setFlash(null)
    try {
      const alerts: DisplayAlert[] = []
      let done = 0
      /* 1. Moyens et horaires, tournée par tournée (le serveur recalcule coûts
         et terme fixe des tournées sœurs à chaque écriture). */
      for (const [tourId, p] of pending) {
        const t = tours.find((x) => x.id === tourId)
        if (!t) continue
        const plan = planFor(t, p)
        if (plan.error) {
          alerts.push({ kind: 'Non appliqué', tourCode: t.code, text: plan.error })
          continue
        }
        try {
          if (plan.reassign) {
            await api.put(`/tours/${tourId}/reassign`, { contract_id: p.contract_id }, { params: { allow_overlap: true } })
          }
          if (plan.schedule) await scheduleFromSheet(t, p)
          if (plan.reassign || plan.schedule) done += 1
        } catch (e) {
          alerts.push({ kind: 'Refusé', tourCode: t.code, text: apiErrorMessage(e) })
        }
      }
      /* 2. Chauffeurs base, en lot (contrôles serveur : chevauchement, repos) */
      const payload = buildPayload(false)
      if (payload.assignments.length > 0) {
        const data = (await api.post<AssignResponse>('/tours/assign-drivers', payload)).data
        done += data.modifies ?? 0
        alerts.push(...toDisplayAlerts({ ...data }).filter((a) => a.kind !== 'À compléter'))
      }
      setPending(new Map())
      setCheckAlerts(alerts.length > 0 ? alerts : null)
      setFlash({
        kind: 'ok',
        text: `${done} mise(s) à jour${alerts.length > 0 ? ` — ${alerts.length} alerte(s) à garder en tête` : ''}.`,
      })
      await loadTours()
    } catch (e) {
      setFlash({ kind: 'error', text: `Validation impossible : ${apiErrorMessage(e)}` })
    } finally {
      setSaving(false)
    }
  }

  const handleCancel = () => {
    setPending(new Map())
    setCheckAlerts(null)
    setFlash(null)
  }

  /* --- Rendu / Render --- */

  const th = 'px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide whitespace-nowrap text-left border-b'
  const td = 'px-2 py-1 text-xs whitespace-nowrap border-b'
  const stickyTh = (left: number, width: number) => ({
    position: 'sticky' as const, left, zIndex: 3, minWidth: width, maxWidth: width, width,
    backgroundColor: 'var(--bg-tertiary)',
  })
  const stickyTd = (left: number, width: number, bg: string) => ({
    position: 'sticky' as const, left, zIndex: 1, minWidth: width, maxWidth: width, width, backgroundColor: bg,
  })

  return (
    <div className="flex flex-col gap-3" style={{ color: 'var(--text-primary)' }}>
      {/* En-tête / Header */}
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold">Feuille de travail</h1>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Glisser un chauffeur du panneau de droite sur une tournée, saisir l'heure si besoin, contrôler, puis valider.
            <span className="ml-2 inline-flex items-center gap-1">
              <span className="inline-block w-3 h-3 rounded-sm border" style={{ backgroundColor: GEL_ROW_BG, borderColor: 'var(--border-color)' }} />
              Gel uniquement
            </span>
          </p>
        </div>
        <div className="flex items-end gap-3 flex-wrap">
          <div>
            <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}
              title="Jour où les tournées partent (date de livraison), quelle que soit leur répartition. Les tournées pas encore ordonnancées des 7 dernières répartitions sont aussi affichées.">
              Jour de prestation
            </label>
            <input type="date" value={selectedDate} onChange={(e) => changeDate(e.target.value)}
              className="px-3 py-1.5 rounded-lg border text-sm" style={INPUT_STYLE} />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Base</label>
            <select value={baseFilter} onChange={(e) => changeBase(e.target.value ? Number(e.target.value) : '')}
              className="px-3 py-1.5 rounded-lg border text-sm" style={INPUT_STYLE}>
              <option value="">Toutes les bases</option>
              {bases.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </select>
          </div>
          <button onClick={loadTours} className="px-3 py-1.5 rounded-lg border text-sm hover:opacity-80"
            style={{ ...INPUT_STYLE, color: 'var(--text-secondary)' }} title="Recharger les tournées">
            ↻
          </button>
          <div className="px-3 py-1.5 rounded-lg text-sm font-semibold" style={{ backgroundColor: 'var(--bg-tertiary)' }}>
            {totals.count} tournée{totals.count > 1 ? 's' : ''} · {fmtKm(totals.km)} km · {fmtCost(totals.cost)}
          </div>
        </div>
      </div>

      {/* Barre des affectations en attente / Pending bar */}
      {(pending.size > 0 || flash || checkAlerts) && (
        <div className="rounded-lg border p-2 flex flex-col gap-2" style={{ backgroundColor: 'var(--bg-secondary)', borderColor: pending.size > 0 ? 'var(--color-primary)' : 'var(--border-color)' }}>
          <div className="flex items-center gap-3 flex-wrap">
            {pending.size > 0 && (
              <>
                <span className="text-sm font-semibold" style={{ color: 'var(--color-primary)' }}>
                  {pending.size} affectation{pending.size > 1 ? 's' : ''} en attente
                </span>
                <button onClick={handleCheck} disabled={checking || saving}
                  className="px-3 py-1 rounded-lg border text-sm hover:opacity-80 disabled:opacity-50"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--text-primary)', backgroundColor: 'var(--bg-tertiary)' }}>
                  {checking ? 'Contrôle…' : 'Contrôler'}
                </button>
                <button onClick={handleValidate} disabled={checking || saving}
                  className="px-3 py-1 rounded-lg text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  style={{ backgroundColor: 'var(--color-primary)' }}>
                  {saving ? 'Validation…' : 'Valider'}
                </button>
                <button onClick={handleCancel} disabled={checking || saving}
                  className="px-3 py-1 rounded-lg border text-sm hover:opacity-80 disabled:opacity-50"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}>
                  Annuler
                </button>
              </>
            )}
            {flash && (
              <span className="text-sm" style={{ color: flash.kind === 'ok' ? 'var(--color-success)' : 'var(--color-danger)' }}>
                {flash.text}
              </span>
            )}
          </div>
          {checkAlerts && (
            checkAlerts.length === 0 ? (
              <div className="text-sm" style={{ color: 'var(--color-success)' }}>✓ Aucune alerte : les affectations peuvent être validées.</div>
            ) : (
              <ul className="text-xs flex flex-col gap-0.5 max-h-40 overflow-auto">
                {checkAlerts.map((a, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="font-bold shrink-0" style={{ minWidth: 70 }}>{a.tourCode}</span>
                    <span className="font-semibold shrink-0 px-1.5 rounded" style={{
                      backgroundColor: a.kind === 'Chevauchement' || a.kind === 'Introuvable' ? 'rgba(239,68,68,0.15)' : 'rgba(234,179,8,0.15)',
                      color: a.kind === 'Chevauchement' || a.kind === 'Introuvable' ? 'var(--color-danger)' : 'var(--color-warning)',
                    }}>{a.kind}</span>
                    <span style={{ color: 'var(--text-secondary)' }}>{a.text}</span>
                  </li>
                ))}
              </ul>
            )
          )}
        </div>
      )}

      <div className="flex gap-3 items-start">
        {/* Tableau des tournées / Tours table */}
        <div className="flex-1 min-w-0 rounded-lg border overflow-auto" style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-secondary)', maxHeight: 'calc(100vh - 220px)' }}>
          {loadError ? (
            <div className="p-4 text-sm" style={{ color: 'var(--color-danger)' }}>Chargement impossible : {loadError}</div>
          ) : visibleTours.length === 0 ? (
            <div className="p-4 text-sm" style={{ color: 'var(--text-muted)' }}>
              {loadingTours ? 'Chargement…' : 'Aucune tournée pour cette date.'}
            </div>
          ) : (
            <table className="border-separate" style={{ borderSpacing: 0, borderColor: 'var(--border-color)' }}>
              <thead className="sticky top-0" style={{ zIndex: 4 }}>
                <tr style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}>
                  <th className={th} style={{ ...stickyTh(0, W_CODE), borderColor: 'var(--border-color)' }}>N°</th>
                  <th className={th} style={{ ...stickyTh(W_CODE, W_TIME), borderColor: 'var(--border-color)' }}>H.Dép</th>
                  <th className={th} style={{ ...stickyTh(W_CODE + W_TIME, W_DRIVER), borderColor: 'var(--border-color)' }}>Chauffeur</th>
                  {['Prio', 'Répart.', 'Trac', 'Semi', 'Départ', 'Arrivée'].map((h) => (
                    <th key={h} className={th} style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-tertiary)' }}>{h}</th>
                  ))}
                  {Array.from({ length: maxStops }, (_, i) => (
                    <th key={`pdv-${i}`} className={th} colSpan={2} style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-tertiary)' }}>
                      PDV {i + 1} <span className="opacity-70">/ E.P{i + 1}</span>
                    </th>
                  ))}
                  {['Eqc', 'Km', 'T.Tour', 'Retour', 'Coût'].map((h) => (
                    <th key={h} className={`${th} text-right`} style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-tertiary)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleTours.map((t) => {
                  const p = pending.get(t.id)
                  const isDrop = dropTourId === t.id
                  const rowBg = isDrop ? 'color-mix(in srgb, #f97316 18%, var(--bg-secondary))'
                    : isGelOnly(t) ? GEL_ROW_BG : 'var(--bg-secondary)'
                  const effContractId = effectiveContract(t)
                  const contract = effContractId ? contractMap.get(effContractId) : undefined
                  const effTractorId = effectiveTractor(t)
                  const unscheduled = !t.departure_time
                  const timeValue = p?.departure_time ?? t.departure_time ?? ''
                  /* Heure et priorité : modifiables tant que la tournée est en
                     brouillon, comme « Modifier » à l'ordonnancement */
                  const editable = canUpdate && t.status === 'DRAFT'
                  const prioValue = p?.priority !== undefined ? p.priority : (t.priority ?? null)
                  const depBase = baseMap.get(t.base_id)
                  /* Navette aller-retour (#123) : on affiche la base desservie */
                  const arrBase = baseMap.get(t.navette_via_base_id ?? t.return_base_id ?? t.base_id)
                  const stops = [...(t.stops ?? [])].sort((a, b) => a.sequence_order - b.sequence_order)
                  const over = t.capacity_eqp != null && (t.total_eqp ?? 0) > t.capacity_eqp
                  const semi = t.trailer_number
                    || (t.vehicle_id ? vehicleMap.get(t.vehicle_id)?.code : undefined)
                    // Pas le vehicle_code du contrat : c'est le code long Infolog (#114)
                    || ''
                  const cellBorder = { borderColor: 'var(--border-color)' }
                  return (
                    <tr
                      key={t.id}
                      onDragOver={(e) => onTourDragOver(e, t.id)}
                      onDragLeave={() => setDropTourId((cur) => (cur === t.id ? null : cur))}
                      onDrop={(e) => onTourDrop(e, t.id)}
                      style={{ backgroundColor: rowBg, outline: isDrop ? '2px solid var(--color-primary)' : undefined, outlineOffset: -2 }}
                    >
                      <td className={`${td} font-bold`} style={{ ...stickyTd(0, W_CODE, rowBg), ...cellBorder }} title={t.wms_tour_code ? `Infolog : ${t.wms_tour_code}` : undefined}>
                        {t.code}
                      </td>
                      <td className={td} style={{ ...stickyTd(W_CODE, W_TIME, rowBg), ...cellBorder }}>
                        {/* #131 : heure saisissable sur la feuille */}
                        {editable ? (
                          <input type="time" value={timeValue}
                            onChange={(e) => patchPending(t, { departure_time: e.target.value })}
                            className="w-full px-1 py-0.5 rounded border text-xs"
                            style={{
                              ...INPUT_STYLE,
                              borderColor: p?.departure_time !== undefined ? 'var(--color-primary)' : unscheduled ? 'var(--color-warning)' : 'var(--border-color)',
                              fontWeight: p?.departure_time !== undefined ? 700 : undefined,
                            }}
                            title={unscheduled ? 'Tournée pas encore ordonnancée : saisir l\u2019heure de départ' : 'Heure de départ'} />
                        ) : (t.departure_time || '—')}
                      </td>
                      <td className={td} style={{ ...stickyTd(W_CODE + W_TIME, W_DRIVER, rowBg), ...cellBorder }}>
                        <DriverCell
                          tour={t}
                          pendingAssignment={p}
                          pendingContractCode={p?.contract_id ? contractMap.get(p.contract_id)?.code : undefined}
                          contractCode={t.contract_id ? contractMap.get(t.contract_id)?.code : undefined}
                          canUpdate={canUpdate}
                          onRevert={() => patchPending(t, undefined)}
                          onClear={() => patchPending(t, { driver_name: null, driver_code_infolog: null })}
                        />
                      </td>
                      {/* #131 : priorité saisissable (ordre ERT de l'export WMS) */}
                      <td className={td} style={cellBorder}>
                        {editable ? (
                          <input type="number" step="0.5" min={0} value={prioValue ?? ''}
                            onChange={(e) => patchPending(t, { priority: e.target.value === '' ? null : Number(e.target.value) })}
                            className="w-14 px-1 py-0.5 rounded border text-xs" placeholder="Prio"
                            style={{ ...INPUT_STYLE, borderColor: p?.priority !== undefined ? 'var(--color-primary)' : 'var(--border-color)' }} />
                        ) : (t.priority ?? '')}
                      </td>
                      <td className={td} style={{ ...cellBorder, color: 'var(--text-muted)' }}
                        title={`Répartition du ${t.date}${t.delivery_date ? `, livraison le ${t.delivery_date}` : ', pas encore datée'}`}>
                        {fmtDayShort(t.date)}
                        {unscheduled && <span className="ml-1 font-semibold" style={{ color: 'var(--color-warning)' }}>à ordo.</span>}
                      </td>
                      {/* #114 : presté = code court du contrat (« 123 ») dans Trac */}
                      <td className={td} style={cellBorder}>
                        {/* #89 : tournée à ordonnancer avec un chauffeur base = choisir son tracteur */}
                        {canUpdate && unscheduled && !effContractId && effectiveDriver(t) ? (
                          <select value={effTractorId ?? ''}
                            onChange={(e) => patchPending(t, { tractor_id: e.target.value ? Number(e.target.value) : null })}
                            className="px-1 py-0.5 rounded border text-xs"
                            style={{ ...INPUT_STYLE, borderColor: effTractorId ? 'var(--border-color)' : 'var(--color-warning)' }}
                            title="Tracteur du parc">
                            <option value="">Tracteur…</option>
                            {tractors.map((v) => <option key={v.id} value={v.id}>{v.code}</option>)}
                          </select>
                        ) : effTractorId ? (vehicleMap.get(effTractorId)?.code ?? `#${effTractorId}`) : (contract?.code ?? '')}
                      </td>
                      <td className={td} style={cellBorder}>
                        {semi || (() => {
                          const g = gabaritImpose(stops.map((st) => pdvMap.get(st.pdv_id)))
                          return g ? (
                            <span className="font-semibold" style={{ color: 'var(--color-warning)' }}
                              title={`Gabarit imposé par la fiche PDV : ${g.pdvs.join(', ')}`}>
                              ⚠ {g.label}
                            </span>
                          ) : ''
                        })()}
                      </td>
                      <td className={td} style={cellBorder} title={depBase?.name}>{depBase?.code ?? ''}</td>
                      <td className={td} style={cellBorder} title={arrBase?.name}>{arrBase?.code ?? ''}</td>
                      {Array.from({ length: maxStops }, (_, i) => {
                        const s = stops[i]
                        const pdv = s ? pdvMap.get(s.pdv_id) : undefined
                        return [
                          <td key={`p${i}`} className={td} style={{ ...cellBorder, borderLeft: '1px solid var(--border-color)' }} title={pdv?.name}>
                            {s ? (
                              <div className="leading-tight">
                                <div className="font-bold">{pdv?.code ?? `#${s.pdv_id}`}</div>
                                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>{pdv?.city ?? ''}</div>
                              </div>
                            ) : null}
                          </td>,
                          <td key={`e${i}`} className={`${td} text-right`} style={{ ...cellBorder, color: 'var(--text-secondary)' }}>
                            {s ? fmtEqc(s.eqp_count) : ''}
                          </td>,
                        ]
                      })}
                      <td className={`${td} text-right font-semibold`} style={{
                        ...cellBorder,
                        color: over ? 'var(--color-danger)' : undefined,
                        backgroundColor: over ? 'rgba(239,68,68,0.12)' : undefined,
                      }} title={t.capacity_eqp != null ? `Capacité ${t.capacity_eqp}` : undefined}>
                        {fmtEqc(t.total_eqp ?? 0)}{t.capacity_eqp != null && <span className="opacity-60 font-normal">/{t.capacity_eqp}</span>}
                      </td>
                      <td className={`${td} text-right`} style={cellBorder}>{fmtKm(t.total_km)}</td>
                      <td className={`${td} text-right`} style={cellBorder}
                        title={t.total_duration_minutes == null && estimated[t.id] != null ? 'Estimation : tournée pas encore ordonnancée' : undefined}>
                        {t.total_duration_minutes != null ? fmtHM(t.total_duration_minutes)
                          : estimated[t.id] != null ? <span style={{ color: 'var(--text-muted)' }}>~{fmtHM(estimated[t.id])}</span> : '—'}
                      </td>
                      <td className={`${td} text-right`} style={cellBorder}>{t.return_time || '—'}</td>
                      <td className={`${td} text-right`} style={cellBorder}>{fmtCost(t.total_cost)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Panneau chauffeurs / Driver panel */}
        <div className="w-[340px] shrink-0 rounded-lg border flex flex-col" style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-secondary)', maxHeight: 'calc(100vh - 220px)' }}>
          <div className="p-2 border-b flex flex-col gap-2" style={{ borderColor: 'var(--border-color)' }}>
            <div>
              <div className="text-sm font-bold">Chauffeurs</div>
              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Glisser sur une tournée · italique = prêté par un autre site</div>
            </div>
            <select value={driverBaseFilter} onChange={(e) => setDriverBaseFilter(e.target.value ? Number(e.target.value) : '')}
              className="px-2 py-1 rounded border text-xs" style={INPUT_STYLE}>
              <option value="">Toutes les bases</option>
              {bases.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </select>
            {/* #89 : moyens d'autres sites prêtables ici, en italique */}
            <label className="flex items-center gap-2 text-xs cursor-pointer"
              style={{ color: driverBaseFilter === '' ? 'var(--text-muted)' : 'var(--text-secondary)' }}
              title={driverBaseFilter === ''
                ? 'Choisissez un site pour distinguer ses moyens des prêts'
                : 'Ajoute les chauffeurs et prestés des autres sites qui peuvent être prêtés à celui-ci (fiche contrat / chauffeur)'}>
              <input type="checkbox" checked={showLoans} disabled={driverBaseFilter === ''}
                onChange={(e) => setShowLoans(e.target.checked)} className="accent-orange-500" />
              Afficher aussi les prêts
            </label>
            <input type="text" value={driverSearch} onChange={(e) => setDriverSearch(e.target.value)}
              placeholder="Rechercher (nom, code)…" className="px-2 py-1 rounded border text-xs" style={INPUT_STYLE} />
            <label className="flex items-center gap-2 text-xs cursor-pointer" style={{ color: 'var(--text-secondary)' }}>
              <input type="checkbox" checked={hideNoTimeLeft} onChange={(e) => setHideNoTimeLeft(e.target.checked)} className="accent-orange-500" />
              Masquer les chauffeurs sans temps restant
            </label>
          </div>
          <div className="overflow-auto flex-1">
            <table className="w-full border-separate" style={{ borderSpacing: 0 }}>
              <thead className="sticky top-0" style={{ zIndex: 2 }}>
                <tr style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}>
                  <th className={th} style={{ borderColor: 'var(--border-color)' }}>Trac</th>
                  <th className={th} style={{ borderColor: 'var(--border-color)' }}>Chauffeur</th>
                  <th className={`${th} text-right`} style={{ borderColor: 'var(--border-color)' }}>Tours</th>
                  <th className={`${th} text-right`} style={{ borderColor: 'var(--border-color)' }}>Km</th>
                  <th className={`${th} text-right`} style={{ borderColor: 'var(--border-color)' }}>Reste</th>
                </tr>
              </thead>
              <tbody>
                {driverRows.length === 0 ? (
                  <tr><td colSpan={5} className="p-3 text-xs" style={{ color: 'var(--text-muted)' }}>Aucun chauffeur.</td></tr>
                ) : driverRows.map((r) => (
                  <tr
                    key={r.key}
                    draggable={canUpdate}
                    onDragStart={(e) => onDriverDragStart(e, r)}
                    onDragEnd={() => setDropTourId(null)}
                    className={canUpdate ? 'cursor-grab hover:opacity-80' : ''}
                    style={{ opacity: r.works ? (r.loan ? 0.75 : 1) : 0.55, fontStyle: r.loan ? 'italic' : undefined }}
                    title={r.title}
                  >
                    <td className={td} style={{ borderColor: 'var(--border-color)' }}>{r.trac ?? ''}</td>
                    <td className={td} style={{ borderColor: 'var(--border-color)' }}>
                      <span className={r.loan ? '' : 'font-semibold'}>{r.name}</span>
                      {r.code && <span className="ml-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>{r.code}</span>}
                      {r.loan && <span className="ml-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>· prêt{r.siteInconnu ? ' (site ?)' : ''}</span>}
                      {!r.works && <span className="ml-1 text-[10px] font-bold" style={{ color: 'var(--color-warning)' }}>{r.kind === 'contract' ? 'indispo' : 'repos'}</span>}
                    </td>
                    <td className={`${td} text-right`} style={{ borderColor: 'var(--border-color)' }}>{r.tours}</td>
                    <td className={`${td} text-right`} style={{ borderColor: 'var(--border-color)' }}>{fmtKm(r.km)}</td>
                    <td className={`${td} text-right font-semibold`} style={{
                      borderColor: 'var(--border-color)',
                      color: r.remaining < 0 ? 'var(--color-danger)' : r.remaining === 0 ? 'var(--text-muted)' : 'var(--color-success)',
                    }}>
                      {fmtHM(r.remaining)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}

/* Cellule « Chauffeur » d'une tournée / Tour driver cell */
function DriverCell({ tour, pendingAssignment, pendingContractCode, contractCode, canUpdate, onRevert, onClear }: {
  tour: Tour
  pendingAssignment: PendingAssignment | undefined
  pendingContractCode?: string
  contractCode: string | undefined
  canUpdate: boolean
  onRevert: () => void
  onClear: () => void
}) {
  const btn = 'ml-1 px-1 text-[11px] leading-none rounded hover:opacity-70 shrink-0'
  if (pendingAssignment?.contract_id) {
    /* #89 : moyen presté en attente / Pending contract change */
    return (
      <div className="flex items-center min-w-0">
        <span className="italic font-semibold truncate" style={{ color: 'var(--color-primary)' }}
          title={`Contrat en attente${contractCode ? ` (avant : ${contractCode})` : ''}`}>
          {pendingContractCode ?? `#${pendingAssignment.contract_id}`} (presté)
        </span>
        <button className={btn} style={{ color: 'var(--color-primary)' }} onClick={onRevert} title="Annuler cette affectation en attente">×</button>
      </div>
    )
  }
  if (pendingAssignment && pendingAssignment.driver_name !== undefined) {
    /* En attente : orange italique ; × annule l'attente / Pending: orange italic */
    return (
      <div className="flex items-center min-w-0">
        <span className="italic font-semibold truncate" style={{ color: 'var(--color-primary)' }}
          title={tour.driver_name ? `Avant : ${tour.driver_name}` : undefined}>
          {pendingAssignment.driver_name ?? <span className="line-through">{tour.driver_name}</span>}
          {!pendingAssignment.driver_name && ' (retiré)'}
        </span>
        <button className={btn} style={{ color: 'var(--color-primary)' }} onClick={onRevert} title="Annuler cette affectation en attente">×</button>
      </div>
    )
  }
  if (tour.driver_name) {
    return (
      <div className="flex items-center min-w-0">
        <span className="truncate font-semibold" title={tour.driver_name}>{tour.driver_name}</span>
        {canUpdate && (
          <button className={btn} style={{ color: 'var(--text-muted)' }} onClick={onClear} title="Retirer le chauffeur (en attente de validation)">×</button>
        )}
      </div>
    )
  }
  if (contractCode) {
    /* Tournée prestée : le « chauffeur » est le contrat / Subcontracted tour */
    return <span className="truncate" style={{ color: 'var(--text-secondary)' }} title="Contrat transporteur">{contractCode}</span>
  }
  return <span style={{ color: 'var(--text-muted)' }}>—</span>
}
