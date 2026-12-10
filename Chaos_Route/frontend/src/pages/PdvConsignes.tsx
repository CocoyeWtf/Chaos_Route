/* Consignes magasins (10/12) / Store instructions.

   Dominic : « prendre en considération les infos magasins. Parfois ils
   appellent pour dire travaux donc accessibilité à certaines heures » ; « dire
   livrer au plus tôt même si plus cher, ou autoriser une livraison plus tardive
   si demande du PDV ». Une consigne s'affiche en alerte sur la feuille de
   travail et dans l'ordonnancement, et l'optimiseur la respecte. */

import { useCallback, useEffect, useMemo, useState } from 'react'
import api from '../services/api'
import { useApi } from '../hooks/useApi'
import { useAppStore } from '../stores/useAppStore'
import { useAuthStore } from '../stores/useAuthStore'
import type { PDV } from '../types'

export interface Consigne {
  id: number
  pdv_id: number
  pdv_code: string | null
  pdv_name: string | null
  kind: ConsigneKind
  kind_label: string
  date_from: string
  date_to: string | null
  weekdays: string | null
  temperature_class: string | null
  time_start: string | null
  time_end: string | null
  note: string | null
  source: string | null
  active: boolean
  created_by: string | null
  summary: string
}

type ConsigneKind = 'BLOCKED_WINDOW' | 'ONLY_WINDOW' | 'LATE_OK' | 'EARLY_PRIORITY' | 'INFO'

const KINDS: { value: ConsigneKind; label: string; help: string }[] = [
  { value: 'BLOCKED_WINDOW', label: 'Pas de livraison sur ce créneau', help: 'Travaux, marché, fermeture… (début et fin)' },
  { value: 'ONLY_WINDOW', label: 'Livrer uniquement sur ce créneau', help: 'Accès possible seulement entre deux heures' },
  { value: 'LATE_OK', label: 'Livraison plus tardive acceptée', help: 'Le PDV accepte une livraison jusqu’à l’heure de fin' },
  { value: 'EARLY_PRIORITY', label: 'Livrer au plus tôt (même si plus cher)', help: 'Priorité à l’heure plutôt qu’au coût' },
  { value: 'INFO', label: 'Information', help: 'Note pour les RCAM, sans effet sur le calcul' },
]
const SOURCES = [['APPEL_MAGASIN', 'Appel du magasin'], ['MAIL', 'Mail'], ['VISITE', 'Visite'], ['AUTRE', 'Autre']]
const DAYS = ['LUN', 'MAR', 'MER', 'JEU', 'VEN', 'SAM', 'DIM']
const INPUT = { backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }

const EMPTY = {
  pdv_id: '' as number | '', kind: 'BLOCKED_WINDOW' as ConsigneKind, date_from: new Date().toISOString().slice(0, 10),
  date_to: '', weekdays: [] as string[], temperature_class: '', time_start: '', time_end: '', note: '',
  source: 'APPEL_MAGASIN', active: true,
}

function apiError(e: unknown): string {
  const d = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  if (typeof d === 'string') return d
  if (Array.isArray(d)) return d.map((x: { msg?: string }) => x.msg).join(' ; ')
  return 'Enregistrement impossible'
}

export default function PdvConsignes() {
  const { selectedRegionId } = useAppStore()
  const canCreate = useAuthStore((s) => s.hasPermission('pdv-consignes', 'create'))
  const canUpdate = useAuthStore((s) => s.hasPermission('pdv-consignes', 'update'))
  const canDelete = useAuthStore((s) => s.hasPermission('pdv-consignes', 'delete'))
  const { data: pdvs } = useApi<PDV>('/pdvs', selectedRegionId ? { region_id: selectedRegionId } : undefined)
  const [rows, setRows] = useState<Consigne[]>([])
  const [includePast, setIncludePast] = useState(false)
  const [search, setSearch] = useState('')
  const [form, setForm] = useState<typeof EMPTY | null>(null)
  const [editId, setEditId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pdvQuery, setPdvQuery] = useState('')

  const load = useCallback(async () => {
    const { data } = await api.get<Consigne[]>('/pdv-consignes/', { params: { include_past: includePast } })
    setRows(data)
  }, [includePast])
  useEffect(() => { load().catch(() => setRows([])) }, [load])

  const pdvOptions = useMemo(() => {
    const q = pdvQuery.trim().toLowerCase()
    return [...pdvs].filter((p) => !q || p.code.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || (p.city ?? '').toLowerCase().includes(q))
      .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true })).slice(0, 300)
  }, [pdvs, pdvQuery])

  const visible = rows.filter((r) => {
    const q = search.trim().toLowerCase()
    return !q || (r.pdv_code ?? '').toLowerCase().includes(q) || (r.pdv_name ?? '').toLowerCase().includes(q) || r.summary.toLowerCase().includes(q)
  })

  const openNew = () => { setForm({ ...EMPTY }); setEditId(null); setError(null); setPdvQuery('') }
  const openEdit = (c: Consigne) => {
    setForm({
      pdv_id: c.pdv_id, kind: c.kind, date_from: c.date_from, date_to: c.date_to ?? '',
      weekdays: (c.weekdays ?? '').split(',').filter(Boolean), temperature_class: c.temperature_class ?? '',
      time_start: c.time_start ?? '', time_end: c.time_end ?? '', note: c.note ?? '', source: c.source ?? 'AUTRE', active: c.active,
    })
    setEditId(c.id); setError(null); setPdvQuery(c.pdv_code ?? '')
  }

  const save = async () => {
    if (!form) return
    if (!form.pdv_id) { setError('Choisissez un PDV.'); return }
    const body = {
      ...form, date_to: form.date_to || null, weekdays: form.weekdays.length ? form.weekdays.join(',') : null,
      temperature_class: form.temperature_class || null, time_start: form.time_start || null, time_end: form.time_end || null,
      note: form.note || null,
    }
    try {
      if (editId) await api.put(`/pdv-consignes/${editId}`, body)
      else await api.post('/pdv-consignes/', body)
      setForm(null)
      await load()
    } catch (e) {
      setError(apiError(e))
    }
  }

  const remove = async (c: Consigne) => {
    if (!window.confirm(`Supprimer la consigne « ${c.summary} » (${c.pdv_code}) ?`)) return
    await api.delete(`/pdv-consignes/${c.id}`)
    await load()
  }

  const needsWindow = form && (form.kind === 'BLOCKED_WINDOW' || form.kind === 'ONLY_WINDOW')
  const th = 'px-2 py-1.5 text-[11px] font-semibold uppercase text-left border-b'
  const td = 'px-2 py-1.5 text-xs border-b align-top'

  return (
    <div className="flex flex-col gap-3" style={{ color: 'var(--text-primary)' }}>
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold">Consignes magasins</h1>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Travaux, créneau imposé, livraison tardive acceptée, au plus tôt… Affichées en alerte sur la feuille de travail et dans l’ordonnancement, et respectées par l’optimiseur.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Rechercher (PDV, texte)…"
            className="px-3 py-1.5 rounded-lg border text-sm" style={INPUT} />
          <label className="flex items-center gap-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
            <input type="checkbox" checked={includePast} onChange={(e) => setIncludePast(e.target.checked)} className="accent-orange-500" />
            Afficher les terminées
          </label>
          {canCreate && (
            <button onClick={openNew} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white" style={{ backgroundColor: 'var(--color-primary)' }}>
              + Nouvelle consigne
            </button>
          )}
        </div>
      </div>

      <div className="rounded-lg border overflow-auto" style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-secondary)' }}>
        <table className="w-full border-separate" style={{ borderSpacing: 0 }}>
          <thead>
            <tr style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}>
              {['PDV', 'Consigne', 'Période', 'Jours', 'Source', 'Saisie par', ''].map((h) => (
                <th key={h} className={th} style={{ borderColor: 'var(--border-color)' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr><td colSpan={7} className="p-4 text-sm" style={{ color: 'var(--text-muted)' }}>Aucune consigne en cours.</td></tr>
            ) : visible.map((c) => (
              <tr key={c.id} style={{ opacity: c.active ? 1 : 0.5 }}>
                <td className={td} style={{ borderColor: 'var(--border-color)' }}>
                  <div className="font-bold">{c.pdv_code}</div>
                  <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>{c.pdv_name}</div>
                </td>
                <td className={td} style={{ borderColor: 'var(--border-color)' }}>{c.summary}{!c.active && ' (désactivée)'}</td>
                <td className={td} style={{ borderColor: 'var(--border-color)' }}>
                  du {c.date_from.split('-').reverse().join('/')} {c.date_to ? `au ${c.date_to.split('-').reverse().join('/')}` : '(sans fin)'}
                </td>
                <td className={td} style={{ borderColor: 'var(--border-color)' }}>{c.weekdays || 'tous'}</td>
                <td className={td} style={{ borderColor: 'var(--border-color)' }}>{SOURCES.find(([k]) => k === c.source)?.[1] ?? c.source ?? ''}</td>
                <td className={td} style={{ borderColor: 'var(--border-color)' }}>{c.created_by}</td>
                <td className={`${td} whitespace-nowrap text-right`} style={{ borderColor: 'var(--border-color)' }}>
                  {canUpdate && <button onClick={() => openEdit(c)} className="text-xs underline mr-2" style={{ color: 'var(--color-primary)' }}>Modifier</button>}
                  {canDelete && <button onClick={() => remove(c)} className="text-xs underline" style={{ color: 'var(--color-danger)' }}>Supprimer</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={() => setForm(null)}>
          <div className="w-[560px] max-w-[95vw] max-h-[90vh] overflow-auto rounded-xl border p-4 flex flex-col gap-3"
            style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)' }} onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-bold">{editId ? 'Modifier la consigne' : 'Nouvelle consigne'}</h2>
            <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>PDV</label>
            <input value={pdvQuery} onChange={(e) => setPdvQuery(e.target.value)} placeholder="Filtrer (code, nom, ville)…"
              className="px-2 py-1.5 rounded border text-sm" style={INPUT} />
            <select value={form.pdv_id} onChange={(e) => setForm({ ...form, pdv_id: e.target.value ? Number(e.target.value) : '' })}
              className="px-2 py-1.5 rounded border text-sm" style={INPUT} size={5}>
              {pdvOptions.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}{p.city ? ` (${p.city})` : ''}</option>)}
            </select>
            <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>Consigne</label>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as ConsigneKind })}
              className="px-2 py-1.5 rounded border text-sm" style={INPUT}>
              {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </select>
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{KINDS.find((k) => k.value === form.kind)?.help}</div>
            {(needsWindow || form.kind === 'LATE_OK') && (
              <div className="flex gap-3">
                {needsWindow && (
                  <div className="flex-1">
                    <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>De</label>
                    <input type="time" value={form.time_start} onChange={(e) => setForm({ ...form, time_start: e.target.value })}
                      className="w-full px-2 py-1.5 rounded border text-sm" style={INPUT} />
                  </div>
                )}
                <div className="flex-1">
                  <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>{form.kind === 'LATE_OK' ? 'Jusqu’à' : 'À'}</label>
                  <input type="time" value={form.time_end} onChange={(e) => setForm({ ...form, time_end: e.target.value })}
                    className="w-full px-2 py-1.5 rounded border text-sm" style={INPUT} />
                </div>
              </div>
            )}
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>Jour de livraison, du</label>
                <input type="date" value={form.date_from} onChange={(e) => setForm({ ...form, date_from: e.target.value })}
                  className="w-full px-2 py-1.5 rounded border text-sm" style={INPUT} />
              </div>
              <div className="flex-1">
                <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>au (vide = sans fin)</label>
                <input type="date" value={form.date_to} onChange={(e) => setForm({ ...form, date_to: e.target.value })}
                  className="w-full px-2 py-1.5 rounded border text-sm" style={INPUT} />
              </div>
            </div>
            <div>
              <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>Jours concernés (aucun = tous)</label>
              <div className="flex gap-1 mt-1">
                {DAYS.map((d) => {
                  const on = form.weekdays.includes(d)
                  return (
                    <button key={d} type="button" onClick={() => setForm({ ...form, weekdays: on ? form.weekdays.filter((x) => x !== d) : [...form.weekdays, d] })}
                      className="px-2 py-1 rounded border text-xs font-semibold"
                      style={{ borderColor: on ? 'var(--color-primary)' : 'var(--border-color)', color: on ? 'var(--color-primary)' : 'var(--text-secondary)' }}>
                      {d}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="flex gap-3">
              <div className="flex-1">
                <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>Température</label>
                <select value={form.temperature_class} onChange={(e) => setForm({ ...form, temperature_class: e.target.value })}
                  className="w-full px-2 py-1.5 rounded border text-sm" style={INPUT}>
                  <option value="">Toutes</option><option value="SEC">Sec</option><option value="FRAIS">Frais</option><option value="GEL">Gel</option>
                </select>
              </div>
              <div className="flex-1">
                <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>Source</label>
                <select value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}
                  className="w-full px-2 py-1.5 rounded border text-sm" style={INPUT}>
                  {SOURCES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
            </div>
            <label className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>Note</label>
            <textarea value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} rows={2}
              className="px-2 py-1.5 rounded border text-sm" style={INPUT} placeholder="Ex. : travaux du parking, livrer par l’arrière" />
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} className="accent-orange-500" />
              Active
            </label>
            {error && <div className="text-sm" style={{ color: 'var(--color-danger)' }}>{error}</div>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setForm(null)} className="px-3 py-1.5 rounded-lg border text-sm" style={{ borderColor: 'var(--border-color)' }}>Annuler</button>
              <button onClick={save} className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white" style={{ backgroundColor: 'var(--color-primary)' }}>Enregistrer</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
