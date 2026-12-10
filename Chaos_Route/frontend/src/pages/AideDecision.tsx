/* Aide à la décision v2 + planification shadow (10/12) / Decision support v2.

   Remplace l'ancienne aide à la décision (retirée : « elle ne fonctionne pas
   bien et personne ne l'utilise »). Trois onglets :
   - Comparaison : chaque jour, l'outil planifie en silence une copie figée des
     volumes ; on compare ses tournées à celles des RCAM, notées avec les mêmes
     règles, et les RCAM expliquent les écarts ;
   - Simulation : faire planifier une journée à la demande (rien n'est créé) ;
   - Paramètres : cycle, échéances, rotations, amplitude, heures sup, objectif. */

import { useCallback, useEffect, useMemo, useState } from 'react'
import api from '../services/api'
import { useApi } from '../hooks/useApi'
import { useAuthStore } from '../stores/useAuthStore'
import type { BaseLogistics } from '../types'

/* ── Types renvoyés par l'API ── */
interface Kpis {
  cost_total: number; cost_fixed: number; cost_km: number; cost_tax: number; cost_overtime: number; cost_hours: number
  tours: number; resources: number; km: number; eqp_planned: number; eqp_to_plan: number | null
  fill_rate: number | null; cost_per_eqp: number | null; loads_measured: number; on_time_rate: number | null
  late_loads: number; late_minutes: number; violations: number
}
interface EvalStop { pdv_id: number; temp: string; eqp: number; arrival_label?: string | null; late_minutes?: number | null }
interface EvalTour {
  label: string; resource_label: string; trip: number | null; departure_label: string | null; return_label: string | null
  km: number; eqp: number; capacity: number; fill: number | null; work_minutes: number; stops: EvalStop[]
}
interface Evaluation { kpis: Kpis; tours: EvalTour[]; violations: { tour: string; type: string; text: string }[]; resources: { label: string; tours: number; work_minutes: number; overtime_minutes: number; amplitude_minutes: number | null; cost: number }[] }
interface DayRow {
  dispatch_date: string; base_id: number; snapshot_id: number; volume_count: number; total_eqp: number; captured_at: string
  run: null | { id: number; status: string; error: string | null; kpis: Kpis | null; duration_seconds: number | null }
}
interface PdvRow {
  pdv_id: number; pdv_code: string; pdv_name: string; temp: string; eqp: number
  rcam_tour: string | null; rcam_arrival: string | null; rcam_late: number | null
  outil_tour: string | null; outil_arrival: string | null; outil_late: number | null
  same_group: boolean; consignes: string[]
}
interface Gap { subject: string; kind: string; text: string }
interface Note { id: number; subject: string | null; reason_code: string; reason: string; comment: string | null; author: string | null; created_at: string }
interface Compare {
  run_id: number; warnings: string[]; dropped: { pdv_id: number; temp: string; eqp: number; reason: string }[]
  rcam: Evaluation; outil: Evaluation; pdvs: PdvRow[]; gaps: Gap[]; notes: Note[]; rcam_unscheduled: number
}
type Params = Record<string, number | string | boolean>

const INPUT = { backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }
const today = () => new Date().toISOString().slice(0, 10)
const shift = (iso: string, n: number) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10) }
const eur = (v: number | null | undefined) => v == null ? '—' : `${Math.round(v).toLocaleString('fr-FR')} €`
const pct = (v: number | null | undefined) => v == null ? '—' : `${Math.round(v * 100)} %`
const hm = (m: number | null | undefined) => m == null ? '—' : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
const dmy = (iso: string) => iso.split('-').reverse().join('/')
function err(e: unknown): string {
  const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof d === 'string' ? d : 'Erreur'
}

/* Libellés et aide des paramètres / Parameter labels and help.
   Organisation demandée par Dominic (10/12) : pas de pénalité (le cahier des
   charges est une règle, suivie par le KPI de ponctualité PDV) ; cahier des
   charges par température ; un bloc par base ; moyens et chauffeurs =
   réglementation. */
type ParamDef = { key: string; label: string; help: string; options?: [string, string][] }
const OBJECTIVE_DEFS: ParamDef[] = [
  { key: 'objective', label: 'Objectif du calcul', help: 'Coût minimum ; moins de moyens (quand ils manquent) ; au plus tôt (même si plus cher).', options: [['cost', 'Coût minimum'], ['vehicles', 'Moins de moyens'], ['punctuality', 'Au plus tôt']] },
  { key: 'vehicle_penalty', label: 'Poids d’un moyen de plus', help: 'Objectif « moins de moyens » : plus il est haut, plus l’outil évite d’ouvrir un moyen. Ce n’est pas un coût facturé.' },
  { key: 'early_cost_per_hour', label: 'Poids « au plus tôt » (par heure)', help: 'Objectif « au plus tôt » et consignes « au plus tôt ». Ce n’est pas un coût facturé.' },
]
const TEMPS: [string, string][] = [['sec', 'Sec'], ['frais', 'Frais'], ['gel', 'Gel']]
const BASE_DEFS: ParamDef[] = [
  { key: 'prep_start_day_offset', label: 'Préparation dès A+', help: '1 = jour B (cycle normal) ; 0 = avance de phase dès le jour A.' },
  { key: 'prep_start_time', label: 'Heure d’ouverture / début de prép', help: 'Souvent 05:00 ou 06:00.' },
  { key: 'release_offset_minutes', label: 'Délai mini volumes → prêts (min)', help: 'Après l’heure de répartition.' },
  { key: 'base_dock_minutes', label: 'Mise à quai (min)', help: 'À chaque rotation.' },
  { key: 'loading_eqc_per_hour', label: 'Cadence de chargement (EQC/h)', help: 'Ex. 30 palettes à l’heure.' },
  { key: 'semi_preloaded', label: 'Semi préchargée', help: 'Le chauffeur attache une remorque déjà chargée : seule la mise à quai compte dans sa journée.' },
]
const REGLEMENTATION_DEFS: ParamDef[] = [
  { key: 'max_amplitude_minutes', label: 'Amplitude maximum (min)', help: 'Jamais dépassée.' },
  { key: 'normal_work_minutes', label: 'Journée normale (min)', help: 'Au-delà : heures supplémentaires.' },
  { key: 'max_trip_minutes', label: 'Durée maximum d’une tournée (min)', help: 'Règle des 10 h.' },
  { key: 'max_trips', label: 'Rotations maximum par moyen', help: 'Plafond technique ; l’amplitude décide (souvent 1-2, parfois 3).' },
]
const COUTS_DEFS: ParamDef[] = [
  { key: 'overtime_cost_per_hour', label: 'Coût d’une heure sup (€/h)', help: 'Si le contrat n’a pas de coût horaire.' },
  { key: 'include_own_fleet', label: 'Utiliser le parc propre', help: 'Chauffeurs base ; à activer quand ses coûts sont validés.' },
  { key: 'own_cost_per_km', label: 'Parc propre : coût au km (€)', help: '' },
  { key: 'own_driver_cost_per_hour', label: 'Parc propre : coût horaire chauffeur (€)', help: '' },
  { key: 'own_capacity_eqp', label: 'Parc propre : capacité (EQC)', help: '' },
]
const CALCUL_DEFS: ParamDef[] = [
  { key: 'time_limit_seconds', label: 'Temps de calcul (s)', help: 'Plus long = meilleur résultat.' },
  { key: 'plan_tolerance_minutes', label: 'Tolérance « respect du plan » (min)', help: 'Pour le taux de respect du plan de tour.' },
]

function KpiTable({ a, b, labelA, labelB }: { a: Kpis; b?: Kpis; labelA: string; labelB?: string }) {
  const lines: [string, (k: Kpis) => string, (k: Kpis) => number | null, boolean][] = [
    ['Coût total', (k) => eur(k.cost_total), (k) => k.cost_total, true],
    ['dont termes fixes', (k) => eur(k.cost_fixed), (k) => k.cost_fixed, true],
    ['dont km + carburant', (k) => eur(k.cost_km), (k) => k.cost_km, true],
    ['dont taxe km', (k) => eur(k.cost_tax), (k) => k.cost_tax, true],
    ['dont heures sup / heures', (k) => eur(k.cost_overtime + k.cost_hours), (k) => k.cost_overtime + k.cost_hours, true],
    ['Coût par EQC', (k) => k.cost_per_eqp == null ? '—' : `${k.cost_per_eqp.toFixed(2)} €`, (k) => k.cost_per_eqp, true],
    ['Tournées', (k) => String(k.tours), (k) => k.tours, true],
    ['Moyens utilisés', (k) => String(k.resources), (k) => k.resources, true],
    ['Km', (k) => k.km.toLocaleString('fr-FR'), (k) => k.km, true],
    ['Remplissage', (k) => pct(k.fill_rate), (k) => k.fill_rate, false],
    ['EQC planifiés', (k) => `${k.eqp_planned}${k.eqp_to_plan != null ? ` / ${k.eqp_to_plan}` : ''}`, (k) => k.eqp_planned, false],
    ['À l’heure (CDC)', (k) => k.on_time_rate == null ? '—' : `${pct(k.on_time_rate)} (${k.loads_measured})`, (k) => k.on_time_rate, false],
    ['Livraisons en retard', (k) => `${k.late_loads} (${k.late_minutes} min)`, (k) => k.late_loads, true],
    ['Infractions', (k) => String(k.violations), (k) => k.violations, true],
  ]
  return (
    <table className="text-xs border-separate" style={{ borderSpacing: 0 }}>
      <thead><tr style={{ color: 'var(--text-muted)' }}>
        <th className="text-left px-2 py-1">Indicateur</th><th className="text-right px-2 py-1">{labelA}</th>
        {b && <><th className="text-right px-2 py-1">{labelB}</th><th className="text-right px-2 py-1">Écart</th></>}
      </tr></thead>
      <tbody>
        {lines.map(([label, fmt, num, lowerIsBetter]) => {
          const va = num(a), vb = b ? num(b) : null
          const d = va != null && vb != null ? vb - va : null
          const good = d == null || d === 0 ? null : (lowerIsBetter ? d < 0 : d > 0)
          return (
            <tr key={label}>
              <td className="px-2 py-0.5" style={{ color: 'var(--text-secondary)' }}>{label}</td>
              <td className="px-2 py-0.5 text-right font-semibold">{fmt(a)}</td>
              {b && <>
                <td className="px-2 py-0.5 text-right font-semibold">{fmt(b)}</td>
                <td className="px-2 py-0.5 text-right font-bold" style={{ color: good == null ? 'var(--text-muted)' : good ? 'var(--color-success)' : 'var(--color-danger)' }}>
                  {d == null || d === 0 ? '=' : `${d > 0 ? '+' : ''}${Math.abs(d) < 1 && d !== 0 ? d.toFixed(2) : Math.round(d).toLocaleString('fr-FR')}`}
                </td>
              </>}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function ToursList({ ev, title, selected, onToggle }: { ev: Evaluation; title: string; selected?: Set<string>; onToggle?: (label: string) => void }) {
  return (
    <div className="flex-1 min-w-[320px]">
      <div className="text-sm font-bold mb-1">{title} — {ev.tours.length} tournée(s)</div>
      <div className="flex flex-col gap-1 max-h-[420px] overflow-auto">
        {ev.tours.map((t) => (
          <div key={t.label} className="rounded border p-1.5 text-[11px]" style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-primary)' }}>
            <div className="flex justify-between gap-2">
              <span className="font-bold">
                {onToggle && <input type="checkbox" className="mr-1 accent-orange-500 align-middle" checked={!!selected?.has(t.label)} onChange={() => onToggle(t.label)} />}
                {t.label} · {t.resource_label}{t.trip ? ` · rotation ${t.trip}` : ''}
              </span>
              <span style={{ color: t.fill != null && t.fill < 0.7 ? 'var(--color-danger)' : 'var(--text-secondary)' }}>
                {t.eqp}/{t.capacity} EQC · {t.km} km
              </span>
            </div>
            <div style={{ color: 'var(--text-muted)' }}>
              Départ {t.departure_label?.slice(5) ?? 'non ordonnancée'} → retour {t.return_label?.slice(5) ?? '—'} ({hm(t.work_minutes)})
            </div>
            <div className="mt-0.5">
              {t.stops.map((s, i) => (
                <span key={i} className="mr-2" style={{ color: (s.late_minutes ?? 0) > 0 ? 'var(--color-danger)' : 'var(--text-secondary)' }}
                  title={s.arrival_label ?? ''}>
                  {i + 1}. #{s.pdv_id} {s.temp} {s.eqp}{s.arrival_label ? ` @${s.arrival_label.slice(11)}` : ''}{(s.late_minutes ?? 0) > 0 ? ` (+${s.late_minutes}′)` : ''}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export default function AideDecision() {
  const canUpdate = useAuthStore((s) => s.hasPermission('aide-decision', 'update'))
  const canCreateTours = useAuthStore((s) => s.hasPermission('tour-planning', 'create'))
  const { data: bases } = useApi<BaseLogistics>('/bases')
  const [tab, setTab] = useState<'shadow' | 'reports' | 'simulation' | 'params'>('shadow')
  const [baseId, setBaseId] = useState<number | ''>('')
  const [day, setDay] = useState(today())
  const baseMap = useMemo(() => new Map(bases.map((b) => [b.id, b])), [bases])

  /* ── Shadow ── */
  const [days, setDays] = useState<DayRow[]>([])
  const [cmp, setCmp] = useState<Compare | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [reasons, setReasons] = useState<{ code: string; label: string }[]>([])
  const [noteFor, setNoteFor] = useState<string | null>(null)
  const [noteReason, setNoteReason] = useState('')
  const [noteText, setNoteText] = useState('')

  const loadDays = useCallback(async () => {
    const { data } = await api.get<DayRow[]>('/aide-decision/shadow/days', { params: { date_from: shift(today(), -21), date_to: shift(today(), 2) } })
    setDays(data)
  }, [])
  useEffect(() => { loadDays().catch(() => setDays([])) }, [loadDays])
  useEffect(() => { api.get('/aide-decision/shadow/reasons').then((r) => setReasons(r.data)).catch(() => {}) }, [])

  const loadCompare = useCallback(async (d: string, b: number) => {
    setCmp(null); setMsg(null); setBusy('compare')
    try {
      const { data } = await api.get<Compare>('/aide-decision/shadow/compare', { params: { dispatch_date: d, base_id: b } })
      setCmp(data)
    } catch (e) {
      setMsg(err(e))
    } finally { setBusy(null) }
  }, [])
  useEffect(() => { if (tab === 'shadow' && baseId !== '') loadCompare(day, baseId) }, [tab, day, baseId, loadCompare])

  const runShadow = async () => {
    if (baseId === '') return
    setBusy('run'); setMsg('Calcul en cours (jusqu’à une minute)…')
    try {
      const { data } = await api.post('/aide-decision/shadow/run', { dispatch_date: day, base_id: baseId }, { timeout: 300000 })
      setMsg(data.status === 'DONE' ? null : `Échec : ${data.error}`)
      await loadDays()
      await loadCompare(day, baseId)
    } catch (e) { setMsg(err(e)) } finally { setBusy(null) }
  }
  const capture = async () => {
    if (baseId === '') return
    setBusy('snap')
    try {
      const { data } = await api.post('/aide-decision/shadow/snapshot', { dispatch_date: day, base_id: baseId })
      setMsg(`Copie prise : ${data.volume_count} volumes, ${data.total_eqp} EQC.`)
      await loadDays()
    } catch (e) { setMsg(err(e)) } finally { setBusy(null) }
  }
  const addNote = async () => {
    if (!noteReason || baseId === '' || !cmp) return
    await api.post('/aide-decision/shadow/notes', { dispatch_date: day, base_id: baseId, run_id: cmp.run_id, subject: noteFor, reason_code: noteReason, comment: noteText || null })
    setNoteFor(null); setNoteReason(''); setNoteText('')
    await loadCompare(day, baseId as number)
  }

  /* ── Simulation ── */
  const [simObjective, setSimObjective] = useState('cost')
  const [simTrips, setSimTrips] = useState(2)
  const [simUnassigned, setSimUnassigned] = useState(true)
  const [sim, setSim] = useState<{ plan: { tours: { label: string }[]; dropped: { pdv_id: number; temp: string; eqp: number; reason: string }[]; warnings: string[]; status: string }; evaluation: Evaluation | null } | null>(null)
  /* Valider des tournées de l'outil : elles deviennent de vraies tournées
     (ordonnancement, feuille de travail, postier, poste de garde) ; le reste
     reste à planifier à la main. */
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [adoptResult, setAdoptResult] = useState<{ label: string; status: string; code?: string; detail?: string; departure?: string }[] | null>(null)
  const togglePick = (l: string) => setPicked((prev) => { const n = new Set(prev); if (n.has(l)) n.delete(l); else n.add(l); return n })
  const adopt = async (all: boolean) => {
    if (!sim || baseId === '') return
    const tours = sim.plan.tours.filter((t) => all || picked.has(t.label))
    if (tours.length === 0) return
    if (!window.confirm(`Créer ${tours.length} tournée(s) dans la planification réelle ? Elles suivront le cycle normal (ordonnancement, feuille de travail, postier).`)) return
    setBusy('adopt')
    try {
      const { data } = await api.post('/aide-decision/adopt', { dispatch_date: day, base_id: baseId, tours }, { timeout: 300000 })
      setAdoptResult(data.results)
      setPicked(new Set())
    } catch (e) { setMsg(err(e)) } finally { setBusy(null) }
  }

  const simulate = async () => {
    if (baseId === '') return
    setBusy('sim'); setSim(null); setMsg(null); setAdoptResult(null); setPicked(new Set())
    try {
      const { data } = await api.post('/aide-decision/simulate', {
        dispatch_date: day, base_id: baseId, only_unassigned: simUnassigned,
        overrides: { objective: simObjective, max_trips: simTrips },
      }, { timeout: 300000 })
      setSim(data)
    } catch (e) { setMsg(err(e)) } finally { setBusy(null) }
  }

  /* ── Rapports PDF (routine quotidienne + à la demande) ── */
  const [reports, setReports] = useState<{ id: number; dispatch_date: string; base_id: number; trigger: string; run_id: number | null; created_by: string | null; created_at: string; summary: { rcam: Kpis; outil: Kpis; gaps: number } | null }[]>([])
  const loadReports = useCallback(async () => {
    const { data } = await api.get('/aide-decision/shadow/reports', { params: { date_from: shift(today(), -60), date_to: shift(today(), 2) } })
    setReports(data)
  }, [])
  useEffect(() => { if (tab === 'reports') loadReports().catch(() => setReports([])) }, [tab, loadReports])
  const makeReport = async (rerun: boolean) => {
    if (baseId === '') return
    setBusy('report'); setMsg(rerun ? 'Nouveau calcul puis rapport (jusqu’à une minute)…' : 'Rapport en cours…')
    try {
      await api.post('/aide-decision/shadow/reports', { dispatch_date: day, base_id: baseId, rerun }, { timeout: 300000 })
      setMsg(null)
      await loadReports()
    } catch (e) { setMsg(err(e)) } finally { setBusy(null) }
  }

  /* ── Paramètres ── */
  const [params, setParams] = useState<Params | null>(null)
  const [defaults, setDefaults] = useState<Params>({})
  const [baseParams, setBaseParams] = useState<Record<string, Params>>({})
  const [paramsMsg, setParamsMsg] = useState<string | null>(null)
  useEffect(() => {
    if (tab !== 'params' || params) return
    api.get('/aide-decision/params').then((r) => { setParams(r.data.values); setDefaults(r.data.defaults); setBaseParams(r.data.bases ?? {}) }).catch(() => {})
  }, [tab, params])
  const saveParams = async () => {
    if (!params) return
    try {
      /* Une case de base vide = revenir au réglage commun */
      const bases: Record<string, Params> = {}
      for (const b of bases_list()) {
        const cur = baseParams[String(b.id)] ?? {}
        bases[String(b.id)] = Object.fromEntries(BASE_DEFS.map((d) => [d.key, cur[d.key] ?? '']))
      }
      const { data } = await api.put('/aide-decision/params', { values: params, bases })
      setParams(data.values); setBaseParams(data.bases ?? {}); setParamsMsg('Paramètres enregistrés.')
    } catch (e) { setParamsMsg(err(e)) }
  }
  const bases_list = () => bases

  const tabBtn = (k: typeof tab, label: string) => (
    <button onClick={() => setTab(k)} className="px-3 py-1.5 rounded-lg text-sm font-semibold border"
      style={{ backgroundColor: tab === k ? 'rgba(249,115,22,0.12)' : 'var(--bg-tertiary)', borderColor: tab === k ? 'var(--color-primary)' : 'var(--border-color)', color: tab === k ? 'var(--color-primary)' : 'var(--text-secondary)' }}>
      {label}
    </button>
  )
  const box = { borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-secondary)' }

  return (
    <div className="flex flex-col gap-3" style={{ color: 'var(--text-primary)' }}>
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold">Aide à la décision</h1>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            L’optimiseur planifie chaque jour une copie cachée des volumes ; ses tournées sont comparées à celles des RCAM avec les mêmes règles. Rien n’est créé dans la planification.
          </p>
        </div>
        <div className="flex items-end gap-2">
          <div>
            <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Date de répartition</label>
            <input type="date" value={day} onChange={(e) => setDay(e.target.value)} className="px-3 py-1.5 rounded-lg border text-sm" style={INPUT} />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Base</label>
            <select value={baseId} onChange={(e) => setBaseId(e.target.value ? Number(e.target.value) : '')} className="px-3 py-1.5 rounded-lg border text-sm" style={INPUT}>
              <option value="">Choisir…</option>
              {bases.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </select>
          </div>
        </div>
      </div>
      <div className="flex gap-2">{tabBtn('shadow', 'Comparaison outil / RCAM')}{tabBtn('reports', 'Rapports PDF')}{tabBtn('simulation', 'Simulation')}{tabBtn('params', 'Paramètres')}</div>
      {msg && <div className="text-sm" style={{ color: busy ? 'var(--text-secondary)' : 'var(--color-danger)' }}>{msg}</div>}

      {tab === 'shadow' && (
        <div className="flex gap-3 items-start">
          {/* Journées capturées */}
          <div className="w-[300px] shrink-0 rounded-lg border p-2 max-h-[75vh] overflow-auto" style={box}>
            <div className="text-sm font-bold mb-1">Journées capturées</div>
            {days.length === 0 && <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Aucune copie encore. Elles sont prises automatiquement toutes les 15 minutes.</div>}
            {days.map((d) => {
              const sel = d.dispatch_date === day && d.base_id === baseId
              return (
                <button key={`${d.dispatch_date}-${d.base_id}`} onClick={() => { setDay(d.dispatch_date); setBaseId(d.base_id) }}
                  className="w-full text-left rounded border px-2 py-1 mb-1 text-xs"
                  style={{ borderColor: sel ? 'var(--color-primary)' : 'var(--border-color)', backgroundColor: sel ? 'rgba(249,115,22,0.08)' : 'transparent' }}>
                  <div className="flex justify-between"><b>{dmy(d.dispatch_date)} · {baseMap.get(d.base_id)?.code ?? d.base_id}</b><span>{d.total_eqp} EQC</span></div>
                  <div style={{ color: 'var(--text-muted)' }}>
                    {d.run == null ? 'pas encore calculée' : d.run.status === 'DONE' ? `outil : ${eur(d.run.kpis?.cost_total)} · ${d.run.kpis?.tours} tournées` : d.run.status === 'ERROR' ? 'échec du calcul' : 'calcul en cours'}
                  </div>
                </button>
              )
            })}
          </div>

          <div className="flex-1 min-w-0 flex flex-col gap-3">
            {baseId === '' ? (
              <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Choisissez une base et une date, ou une journée dans la liste.</div>
            ) : (
              <div className="flex gap-2">
                {canUpdate && <button disabled={!!busy} onClick={runShadow} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: 'var(--color-primary)' }}>{busy === 'run' ? 'Calcul…' : 'Relancer l’optimiseur'}</button>}
                {canUpdate && <button disabled={!!busy} onClick={capture} className="px-3 py-1.5 rounded-lg border text-sm disabled:opacity-50" style={{ borderColor: 'var(--border-color)' }}>Reprendre une copie des volumes</button>}
              </div>
            )}
            {busy === 'compare' && <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Chargement…</div>}
            {cmp && (
              <>
                <div className="flex gap-3 flex-wrap items-start">
                  <div className="rounded-lg border p-2" style={box}>
                    <div className="text-sm font-bold mb-1">Mêmes règles, deux plans</div>
                    <KpiTable a={cmp.rcam.kpis} b={cmp.outil.kpis} labelA="RCAM" labelB="Outil" />
                    {cmp.rcam_unscheduled > 0 && <div className="text-[11px] mt-1" style={{ color: 'var(--color-warning)' }}>{cmp.rcam_unscheduled} tournée(s) RCAM pas encore ordonnancée(s) : ponctualité non mesurée pour elles.</div>}
                  </div>
                  <div className="flex-1 min-w-[300px] rounded-lg border p-2" style={box}>
                    <div className="text-sm font-bold mb-1">Écarts à expliquer</div>
                    {cmp.gaps.length === 0 && <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Aucun écart marquant.</div>}
                    <ul className="flex flex-col gap-1 max-h-[300px] overflow-auto">
                      {cmp.gaps.map((g, i) => (
                        <li key={i} className="text-xs flex gap-2 items-start">
                          <span className="flex-1">{g.text}</span>
                          <button className="text-[11px] underline shrink-0" style={{ color: 'var(--color-primary)' }} onClick={() => { setNoteFor(g.subject); setNoteReason(''); setNoteText('') }}>Expliquer</button>
                        </li>
                      ))}
                    </ul>
                    {noteFor !== null && (
                      <div className="mt-2 p-2 rounded border flex flex-col gap-1" style={{ borderColor: 'var(--color-primary)' }}>
                        <div className="text-xs font-semibold">Explication pour {noteFor}</div>
                        <select value={noteReason} onChange={(e) => setNoteReason(e.target.value)} className="px-2 py-1 rounded border text-xs" style={INPUT}>
                          <option value="">Raison…</option>
                          {reasons.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
                        </select>
                        <input value={noteText} onChange={(e) => setNoteText(e.target.value)} placeholder="Précision (facultatif)" className="px-2 py-1 rounded border text-xs" style={INPUT} />
                        <div className="flex gap-2 justify-end">
                          <button className="text-xs" onClick={() => setNoteFor(null)}>Annuler</button>
                          <button className="text-xs font-semibold px-2 py-0.5 rounded text-white disabled:opacity-50" disabled={!noteReason} style={{ backgroundColor: 'var(--color-primary)' }} onClick={addNote}>Enregistrer</button>
                        </div>
                      </div>
                    )}
                    {cmp.notes.length > 0 && (
                      <div className="mt-2">
                        <div className="text-xs font-semibold">Explications reçues</div>
                        {cmp.notes.map((n) => <div key={n.id} className="text-[11px]" style={{ color: 'var(--text-secondary)' }}><b>{n.subject}</b> — {n.reason}{n.comment ? ` : ${n.comment}` : ''} <i>({n.author})</i></div>)}
                      </div>
                    )}
                  </div>
                </div>
                {(cmp.warnings.length > 0 || cmp.dropped.length > 0) && (
                  <div className="rounded-lg border p-2 text-xs" style={{ ...box, borderColor: 'var(--color-warning)' }}>
                    {cmp.warnings.map((w, i) => <div key={i}>⚠ {w}</div>)}
                    {cmp.dropped.map((d, i) => <div key={`d${i}`}>✖ PDV #{d.pdv_id} {d.temp} ({d.eqp} EQC) non planifié par l’outil : {d.reason}</div>)}
                  </div>
                )}
                <div className="rounded-lg border p-2 overflow-auto max-h-[420px]" style={box}>
                  <div className="text-sm font-bold mb-1">PDV par PDV</div>
                  <table className="text-xs w-full border-separate" style={{ borderSpacing: 0 }}>
                    <thead className="sticky top-0" style={{ backgroundColor: 'var(--bg-secondary)', color: 'var(--text-muted)' }}><tr>
                      {['PDV', 'Temp.', 'EQC', 'Tournée RCAM', 'Arrivée RCAM', 'Tournée outil', 'Arrivée outil', 'Même regroupement', 'Consignes'].map((h) => <th key={h} className="text-left px-2 py-1">{h}</th>)}
                    </tr></thead>
                    <tbody>
                      {cmp.pdvs.map((r) => (
                        <tr key={`${r.pdv_id}-${r.temp}`}>
                          <td className="px-2 py-0.5"><b>{r.pdv_code}</b> <span style={{ color: 'var(--text-muted)' }}>{r.pdv_name}</span></td>
                          <td className="px-2 py-0.5">{r.temp}</td>
                          <td className="px-2 py-0.5">{r.eqp}</td>
                          <td className="px-2 py-0.5">{r.rcam_tour ?? <span style={{ color: 'var(--color-danger)' }}>non planifié</span>}</td>
                          <td className="px-2 py-0.5" style={{ color: (r.rcam_late ?? 0) > 0 ? 'var(--color-danger)' : undefined }}>{r.rcam_arrival?.slice(5) ?? '—'}{(r.rcam_late ?? 0) > 0 ? ` (+${r.rcam_late}′)` : ''}</td>
                          <td className="px-2 py-0.5">{r.outil_tour ?? <span style={{ color: 'var(--color-danger)' }}>non planifié</span>}</td>
                          <td className="px-2 py-0.5" style={{ color: (r.outil_late ?? 0) > 0 ? 'var(--color-danger)' : undefined }}>{r.outil_arrival?.slice(5) ?? '—'}{(r.outil_late ?? 0) > 0 ? ` (+${r.outil_late}′)` : ''}</td>
                          <td className="px-2 py-0.5">{r.same_group ? '✓' : ''}</td>
                          <td className="px-2 py-0.5" style={{ color: 'var(--text-muted)' }}>{r.consignes.join(' · ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="flex gap-3 flex-wrap">
                  <ToursList ev={cmp.rcam} title="Tournées RCAM" />
                  <ToursList ev={cmp.outil} title="Tournées de l’outil" />
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'reports' && (
        <div className="flex flex-col gap-3">
          <div className="rounded-lg border p-3 text-xs flex items-center gap-3 flex-wrap" style={box}>
            <span style={{ color: 'var(--text-secondary)' }}>
              Chaque matin, un rapport est produit pour la veille et chaque base : indicateurs RCAM / outil, moyens, écarts avec cases à compléter par les RCAM, tournées des deux plans. Les calculs restent en mémoire : on peut relancer avec d’autres réglages.
            </span>
            {canUpdate && <>
              <button disabled={baseId === '' || !!busy} onClick={() => makeReport(false)} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: 'var(--color-primary)' }}>Rapport du {dmy(day)}</button>
              <button disabled={baseId === '' || !!busy} onClick={() => makeReport(true)} className="px-3 py-1.5 rounded-lg border text-sm disabled:opacity-50" style={{ borderColor: 'var(--border-color)' }} title="Relance l’optimiseur avec les réglages actuels ; le calcul précédent est conservé">Recalculer avec les réglages actuels</button>
            </>}
          </div>
          <div className="rounded-lg border overflow-auto" style={box}>
            <table className="text-xs w-full border-separate" style={{ borderSpacing: 0 }}>
              <thead><tr style={{ color: 'var(--text-muted)' }}>
                {['Répartition', 'Base', 'Coût RCAM', 'Coût outil', 'Moyens RCAM / outil', 'Écarts', 'Produit', ''].map((h) => <th key={h} className="text-left px-2 py-1.5">{h}</th>)}
              </tr></thead>
              <tbody>
                {reports.length === 0 && <tr><td colSpan={8} className="px-2 py-3" style={{ color: 'var(--text-muted)' }}>Aucun rapport pour l’instant.</td></tr>}
                {reports.map((r) => (
                  <tr key={r.id}>
                    <td className="px-2 py-1">{dmy(r.dispatch_date)}</td>
                    <td className="px-2 py-1">{baseMap.get(r.base_id)?.code ?? r.base_id}</td>
                    <td className="px-2 py-1">{eur(r.summary?.rcam.cost_total)}</td>
                    <td className="px-2 py-1">{eur(r.summary?.outil.cost_total)}</td>
                    <td className="px-2 py-1">{r.summary ? `${r.summary.rcam.resources} / ${r.summary.outil.resources}` : '—'}</td>
                    <td className="px-2 py-1">{r.summary?.gaps ?? '—'}</td>
                    <td className="px-2 py-1" style={{ color: 'var(--text-muted)' }}>{r.trigger === 'AUTO' ? 'routine' : r.created_by} · calcul n°{r.run_id}</td>
                    <td className="px-2 py-1"><a className="underline font-semibold" style={{ color: 'var(--color-primary)' }} href={`/api/aide-decision/shadow/reports/${r.id}/pdf`}>PDF</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'simulation' && (
        <div className="flex flex-col gap-3">
          <div className="rounded-lg border p-3 flex items-end gap-3 flex-wrap" style={box}>
            <div>
              <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Objectif</label>
              <select value={simObjective} onChange={(e) => setSimObjective(e.target.value)} className="px-2 py-1.5 rounded border text-sm" style={INPUT}>
                <option value="cost">Coût minimum</option><option value="vehicles">Moins de moyens</option><option value="punctuality">Au plus tôt</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Rotations max.</label>
              <input type="number" min={1} max={4} value={simTrips} onChange={(e) => setSimTrips(Number(e.target.value) || 1)} className="w-20 px-2 py-1.5 rounded border text-sm" style={INPUT} />
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={simUnassigned} onChange={(e) => setSimUnassigned(e.target.checked)} className="accent-orange-500" />
              Seulement les volumes pas encore en tournée
            </label>
            <button disabled={baseId === '' || !!busy} onClick={simulate} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: 'var(--color-primary)' }}>
              {busy === 'sim' ? 'Calcul…' : 'Simuler'}
            </button>
          </div>
          {sim && (
            <>
              {(sim.plan.warnings.length > 0 || sim.plan.dropped.length > 0) && (
                <div className="rounded-lg border p-2 text-xs" style={{ ...box, borderColor: 'var(--color-warning)' }}>
                  {sim.plan.warnings.map((w, i) => <div key={i}>⚠ {w}</div>)}
                  {sim.plan.dropped.map((d, i) => <div key={`d${i}`}>✖ PDV #{d.pdv_id} {d.temp} ({d.eqp} EQC) : {d.reason}</div>)}
                </div>
              )}
              {sim.evaluation && (
                <div className="flex gap-3 flex-wrap items-start">
                  <div className="rounded-lg border p-2" style={box}><KpiTable a={sim.evaluation.kpis} labelA="Outil" /></div>
                  <div className="flex-1 min-w-[320px] flex flex-col gap-2">
                    {canCreateTours && sim.plan.tours.length > 0 && (
                      <div className="flex gap-2 items-center flex-wrap">
                        <button disabled={!!busy || picked.size === 0} onClick={() => adopt(false)}
                          className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: 'var(--color-primary)' }}>
                          Valider la sélection ({picked.size})
                        </button>
                        <button disabled={!!busy} onClick={() => adopt(true)} className="px-3 py-1.5 rounded-lg border text-sm disabled:opacity-50" style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}>
                          Valider tout le plan
                        </button>
                        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Les tournées validées passent dans la planification ; le reste se planifie à la main.</span>
                      </div>
                    )}
                    {adoptResult && (
                      <div className="rounded border p-2 text-xs" style={{ borderColor: 'var(--border-color)' }}>
                        {adoptResult.map((r, i) => (
                          <div key={i} style={{ color: r.status === 'REFUSED' ? 'var(--color-danger)' : r.status === 'SCHEDULED' ? 'var(--color-success)' : 'var(--color-warning)' }}>
                            {r.label} → {r.status === 'SCHEDULED' ? `${r.code} ordonnancée (départ ${r.departure?.slice(5)})` : r.status === 'CREATED' ? `${r.code} créée` : 'refusée'}{r.detail ? ` — ${r.detail}` : ''}
                          </div>
                        ))}
                      </div>
                    )}
                    <ToursList ev={sim.evaluation} title="Tournées proposées" selected={picked} onToggle={togglePick} />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'params' && params && (() => {
        const field = (d: ParamDef, value: unknown, onChange: (v: number | string | boolean | '') => void, placeholder?: string) => (
          d.options ? (
            <select disabled={!canUpdate} value={String(value)} onChange={(e) => onChange(e.target.value)} className="w-full px-2 py-1 rounded border text-sm" style={INPUT}>
              {d.options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          ) : typeof defaults[d.key] === 'boolean' ? (
            placeholder !== undefined ? (
              <select disabled={!canUpdate} value={value === undefined || value === '' ? '' : String(value)} onChange={(e) => onChange(e.target.value === '' ? '' : e.target.value === 'true')} className="w-full px-2 py-1 rounded border text-sm" style={INPUT}>
                <option value="">Commun ({placeholder})</option><option value="true">Oui</option><option value="false">Non</option>
              </select>
            ) : <input disabled={!canUpdate} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} className="accent-orange-500" />
          ) : typeof defaults[d.key] === 'number' ? (
            <input disabled={!canUpdate} type="number" step="any" value={value === undefined || value === '' ? '' : String(value)} placeholder={placeholder}
              onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} className="w-full px-2 py-1 rounded border text-sm" style={INPUT} />
          ) : (
            <input disabled={!canUpdate} value={value === undefined ? '' : String(value)} placeholder={placeholder}
              onChange={(e) => onChange(e.target.value)} className="w-full px-2 py-1 rounded border text-sm" style={INPUT} />
          )
        )
        const block = (title: string, defs: ParamDef[], note?: string) => (
          <div className="rounded-lg border p-3" style={box}>
            <div className="text-sm font-bold">{title}</div>
            {note && <div className="text-[11px] mb-1" style={{ color: 'var(--text-muted)' }}>{note}</div>}
            <div className="grid gap-2 mt-1" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }}>
              {defs.map((d) => (
                <div key={d.key} title={d.help}>
                  <label className="block text-[11px] font-semibold" style={{ color: 'var(--text-muted)' }}>{d.label}</label>
                  {field(d, params[d.key], (v) => setParams({ ...params, [d.key]: v as number | string | boolean }))}
                  {d.help && <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>{d.help}</div>}
                </div>
              ))}
            </div>
          </div>
        )
        return (
          <div className="flex flex-col gap-3 max-w-[1100px]">
            {block('Objectif', OBJECTIVE_DEFS, 'Pas de pénalité : le cahier des charges est une règle à respecter, suivie par le KPI de ponctualité PDV.')}

            <div className="rounded-lg border p-3" style={box}>
              <div className="text-sm font-bold">Cahier des charges (par température)</div>
              <div className="text-[11px] mb-1" style={{ color: 'var(--text-muted)' }}>Commande le jour A (date de répartition) : livraison au plus tard le jour C = A + n, avant l’heure limite.</div>
              <table className="text-xs border-separate" style={{ borderSpacing: '6px 2px' }}>
                <thead><tr style={{ color: 'var(--text-muted)' }}><th className="text-left">Température</th><th className="text-left">Jour C = A +</th><th className="text-left">Heure limite PDV avec SAS</th><th className="text-left">Heure limite PDV sans SAS</th></tr></thead>
                <tbody>
                  {TEMPS.map(([t, label]) => (
                    <tr key={t}>
                      <td className="font-semibold pr-2">{label}</td>
                      {(['deadline_day_offset_', 'sas_deadline_', 'non_sas_deadline_'] as const).map((k) => (
                        <td key={k} className="w-40">
                          {field({ key: k + t, label: '', help: '' }, params[k + t], (v) => setParams({ ...params, [k + t]: v as number | string }))}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="rounded-lg border p-3" style={box}>
              <div className="text-sm font-bold">Bases</div>
              <div className="text-[11px] mb-2" style={{ color: 'var(--text-muted)' }}>Valeurs communes, puis un bloc par base : une case vide reprend la valeur commune.</div>
              <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))' }}>
                {BASE_DEFS.map((d) => (
                  <div key={d.key} title={d.help}>
                    <label className="block text-[11px] font-semibold" style={{ color: 'var(--text-muted)' }}>{d.label} — commun</label>
                    {field(d, params[d.key], (v) => setParams({ ...params, [d.key]: v as number | string | boolean }))}
                  </div>
                ))}
              </div>
              <div className="flex flex-col gap-2 mt-3">
                {bases.map((b) => {
                  const cur = baseParams[String(b.id)] ?? {}
                  const custom = Object.keys(cur).length > 0
                  return (
                    <div key={b.id} className="rounded border p-2" style={{ borderColor: custom ? 'var(--color-primary)' : 'var(--border-color)' }}>
                      <div className="text-xs font-bold mb-1">{b.code} — {b.name}{custom ? '' : ' (réglages communs)'}</div>
                      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))' }}>
                        {BASE_DEFS.map((d) => (
                          <div key={d.key} title={d.help}>
                            <label className="block text-[10px]" style={{ color: 'var(--text-muted)' }}>{d.label}</label>
                            {field(d, cur[d.key], (v) => {
                              const next = { ...cur }
                              if (v === '') delete next[d.key]; else next[d.key] = v
                              setBaseParams({ ...baseParams, [String(b.id)]: next })
                            }, String(params[d.key] === true ? 'oui' : params[d.key] === false ? 'non' : params[d.key]))}
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {block('Réglementation (temps de travail)', REGLEMENTATION_DEFS, 'Règles légales et internes : à ne modifier qu’en cas d’évolution de la réglementation ou d’accord d’entreprise.')}
            {block('Coûts', COUTS_DEFS)}
            {block('Calcul', CALCUL_DEFS)}
            {canUpdate && (
              <div className="flex items-center gap-3">
                <button onClick={saveParams} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white" style={{ backgroundColor: 'var(--color-primary)' }}>Enregistrer</button>
                {paramsMsg && <span className="text-sm">{paramsMsg}</span>}
              </div>
            )}
          </div>
        )
      })()}
    </div>
  )
}
