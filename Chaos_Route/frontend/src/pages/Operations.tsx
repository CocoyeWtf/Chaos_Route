/* Page Exploitant v2 — Vue split tableau/Gantt / Warehouse Operations page v2 — Split table/Gantt view */

import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import { QRCodeSVG } from 'qrcode.react'
import api, { downloadPostierPlanning } from '../services/api'
import type { Tour, BaseLogistics, Contract, PDV, Volume, ManifestLine, ManifestImportResult, MobileDevice, VehicleSummary, TemperatureClass } from '../types'
import { TEMPERATURE_COLORS, TOUR_TYPE_LABELS, stopTemperatures, contractLabel, compareContracts } from '../types'
import { TourWaybill } from '../components/tour/TourWaybill'
import { CmrOverlay } from '../components/tour/CmrOverlay'
import { confirmForceVehicle, vehicleViolationText } from '../utils/vehicleOverride'
import { DriverRouteSheet } from '../components/tour/DriverRouteSheet'
import { TourGantt } from '../components/operations/TourGantt'
import { computeTourDelay, detectSecondTourImpacts, DELAY_COLORS } from '../utils/tourDelay'
import type { TourWithDelay, TourImpact } from '../utils/tourDelay'
import { parseTime, displayDateTime, nowDateTimeLocal, formatDate } from '../utils/tourTimeUtils'
import { useAppStore } from '../stores/useAppStore'
import { useAuthStore } from '../stores/useAuthStore'

const REFRESH_INTERVAL = 30_000
const PREFS_KEY = 'ops-prefs'

/* --- Préférences persistées / Persisted preferences --- */

interface OpsPrefs {
  hiddenCols: string[]
  colWidths: Record<string, number>
  splitPct: number
}

function loadPrefs(): OpsPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return { hiddenCols: [], colWidths: {}, splitPct: 60 }
}

function savePrefs(p: OpsPrefs) {
  localStorage.setItem(PREFS_KEY, JSON.stringify(p))
}

/* --- Définition des colonnes / Column definitions --- */

interface OpsCol {
  key: string
  label: string
  defaultWidth: number
  align?: 'center'
}

const ALL_COLUMNS: OpsCol[] = [
  { key: 'code', label: 'common.code', defaultWidth: 90 },
  { key: 'vehicle', label: 'operations.vehicle', defaultWidth: 130 },
  { key: 'driver', label: 'operations.driverName', defaultWidth: 110 },
  { key: 'departure', label: 'operations.dep', defaultWidth: 60, align: 'center' },
  { key: 'priority', label: 'tourPlanning.priority', defaultWidth: 50, align: 'center' },
  { key: 'stops', label: 'tourPlanning.stops', defaultWidth: 55, align: 'center' },
  { key: 'eqc', label: 'EQC', defaultWidth: 55, align: 'center' },
  // Heure à laquelle la semi est disponible au chargement, saisie par le postier
  // dans la tournée (#44) : elle n'était lisible qu'en dépliant la tournée.
  { key: 'trailer_ready', label: 'Dispo semi', defaultWidth: 105, align: 'center' },
  // État du chargement (#45), déduit des heures saisies par le postier.
  { key: 'loading_state', label: 'Chargement', defaultWidth: 95, align: 'center' },
  { key: 'delay', label: 'operations.delay', defaultWidth: 75, align: 'center' },
  { key: 'exit', label: 'operations.barrierExit', defaultWidth: 60, align: 'center' },
]

/* ═══════════════════════════════════════════ */

export default function Operations() {
  const { t } = useTranslation()
  const { isFullscreen, toggleFullscreen } = useAppStore()
  const canModifyStops = useAuthStore((s) => s.hasPermission('tour-stop-modify', 'update'))
  const canDeleteTour = useAuthStore((s) => s.hasPermission('tour-planning', 'delete'))
  const canReassign = useAuthStore((s) => s.hasPermission('operations', 'update') || s.hasPermission('tour-planning', 'update'))
  const today = new Date().toISOString().slice(0, 10)
  const [date, setDate] = useState(today)
  const [baseId, setBaseId] = useState<number | ''>('')
  const [bases, setBases] = useState<BaseLogistics[]>([])
  const [tours, setTours] = useState<Tour[]>([])
  const [contracts, setContracts] = useState<Contract[]>([])
  const [pdvs, setPdvs] = useState<PDV[]>([])
  const [volumes, setVolumes] = useState<Volume[]>([])
  const [loading, setLoading] = useState(false)
  /* Filtres avances (#100). Repliés par defaut : la barre du haut doit rester
     lisible sur un ecran de poste. */
  const [showFilters, setShowFilters] = useState(false)
  const [fCode, setFCode] = useState('')
  const [fVehicle, setFVehicle] = useState('')
  const [fDriver, setFDriver] = useState('')
  const [fPdv, setFPdv] = useState('')
  const [fDeparture, setFDeparture] = useState('')
  const [fLoading, setFLoading] = useState('')
  const [saving, setSaving] = useState<number | null>(null)
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [waybillTourId, setWaybillTourId] = useState<number | null>(null)
  /* CMR en mode calque sur formulaire pre-imprime (#50) : le CMR complet
     dessine ses propres cadres, illisible sur le papier FEBETRA. */
  const [cmrOverlayTourId, setCmrOverlayTourId] = useState<number | null>(null)
  const [routeSheetTourId, setRouteSheetTourId] = useState<number | null>(null)
  const [assignQrTour, setAssignQrTour] = useState<{ id: number; code: string; driver_name?: string } | null>(null)
  const [assignMode, setAssignMode] = useState<'qr' | 'direct'>('qr')
  const [assignDevices, setAssignDevices] = useState<MobileDevice[]>([])
  const [assignDeviceId, setAssignDeviceId] = useState<number | ''>('')
  const [assignDriverName, setAssignDriverName] = useState('')
  const [assignBusy, setAssignBusy] = useState(false)
  const [lastRefresh, setLastRefresh] = useState<string>('')
  const [exportingPlanning, setExportingPlanning] = useState(false)

  const handleExportPlanning = useCallback(async () => {
    if (!baseId) return
    setExportingPlanning(true)
    try {
      await downloadPostierPlanning(date, baseId, 'postier')
    } catch (e) {
      console.error('Failed to export postier planning', e)
    } finally {
      setExportingPlanning(false)
    }
  }, [date, baseId])
  const refreshTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  /* Préférences colonnes et split / Column & split preferences */
  const [prefs, setPrefs] = useState<OpsPrefs>(loadPrefs)
  const hiddenCols = useMemo(() => new Set(prefs.hiddenCols), [prefs.hiddenCols])
  const [showColMenu, setShowColMenu] = useState(false)
  const colMenuRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const [measuredRowHeights, setMeasuredRowHeights] = useState<number[]>([])
  const [measuredTheadHeight, setMeasuredTheadHeight] = useState(26)

  const updatePrefs = useCallback((patch: Partial<OpsPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch }
      savePrefs(next)
      return next
    })
  }, [])

  const visibleCols = useMemo(
    () => ALL_COLUMNS.filter((c) => !hiddenCols.has(c.key)),
    [hiddenCols],
  )

  const getColWidth = (col: OpsCol) => prefs.colWidths[col.key] ?? col.defaultWidth

  /* Fermer menu colonnes si clic en dehors / Close column menu on outside click */
  useEffect(() => {
    if (!showColMenu) return
    const handler = (e: MouseEvent) => {
      if (colMenuRef.current && !colMenuRef.current.contains(e.target as Node)) setShowColMenu(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [showColMenu])

  /* Redimensionnement colonnes / Column resize */
  const resizingCol = useRef<string | null>(null)
  const resizeStartX = useRef(0)
  const resizeStartW = useRef(0)

  const handleColResize = useCallback((e: React.MouseEvent, colKey: string, thEl: HTMLTableCellElement) => {
    e.preventDefault()
    e.stopPropagation()
    resizingCol.current = colKey
    resizeStartX.current = e.clientX
    resizeStartW.current = thEl.offsetWidth

    const onMove = (ev: MouseEvent) => {
      const w = Math.max(40, resizeStartW.current + ev.clientX - resizeStartX.current)
      setPrefs((prev) => {
        const next = { ...prev, colWidths: { ...prev.colWidths, [colKey]: w } }
        savePrefs(next)
        return next
      })
    }
    const onUp = () => {
      resizingCol.current = null
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [])

  /* Redimensionnement split / Split resize */
  const splitContainerRef = useRef<HTMLDivElement>(null)

  const handleSplitResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const container = splitContainerRef.current
    if (!container) return

    const onMove = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect()
      const pct = Math.max(30, Math.min(80, ((ev.clientX - rect.left) / rect.width) * 100))
      updatePrefs({ splitPct: Math.round(pct) })
    }
    const onUp = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [updatePrefs])

  /* Toggle colonne / Toggle column visibility */
  const toggleCol = (key: string) => {
    const next = new Set(prefs.hiddenCols)
    if (next.has(key)) {
      next.delete(key)
    } else {
      if (ALL_COLUMNS.length - next.size <= 2) return
      next.add(key)
    }
    updatePrefs({ hiddenCols: [...next] })
  }

  /* Formulaires locaux / Local form state per tour */
  const [forms, setForms] = useState<Record<number, {
    driver_name: string
    driver_arrival_time: string
    loading_end_time: string
    total_weight_kg: string
    remarks: string
    loader_code: string
    loader_name: string
    trailer_number: string
    dock_door_number: string
    trailer_ready_time: string
    zur_ready_time: string
    eqp_loaded: string
    departure_signal_time: string
    trailer_ready_temp: string
    loading_end_temp: string
    vehicle_id: string
    tractor_id: string
  }>>({})
  const [fleetVehicles, setFleetVehicles] = useState<VehicleSummary[]>([])

  /* Charger référentiels / Load reference data */
  useEffect(() => {
    api.get('/bases/').then((r) => setBases(r.data))
    api.get('/contracts/').then((r) => setContracts(r.data))
    api.get('/pdvs/').then((r) => setPdvs(r.data))
    api.get('/vehicles/summary').then((r) => setFleetVehicles(r.data)).catch(() => {})
  }, [])

  const contractMap = useMemo(() => new Map(contracts.map((c) => [c.id, c])), [contracts])
  const pdvMap = useMemo(() => new Map(pdvs.map((p) => [p.id, p])), [pdvs])

  /* Charger tours / Load tours */
  const loadTours = useCallback(async (silent = false) => {
    if (!baseId) { setTours([]); setVolumes([]); return }
    if (!silent) setLoading(true)
    try {
      const params: Record<string, unknown> = { delivery_date: date, base_id: baseId }
      const toursRes = await api.get<Tour[]>('/tours/', { params })
      const data = toursRes.data

      /* Les volumes étaient chargés sans aucun filtre de date : la requête
         héritait du plafond serveur de 500 lignes prises au hasard de
         l'historique de la base (15 000 lignes en production). Les températures
         et les dates de répartition affichées par arrêt pouvaient donc être
         muettes, et les EQC encore disponibles (#54) faux. On ne charge que les
         journées de répartition réellement concernées par les tournées
         affichées — une ou deux en pratique. / The volumes query had no date
         filter and silently inherited the server's 500-row cap. */
      const journees = [...new Set(data.map((t) => t.date).filter(Boolean))]
      const volPages = await Promise.all(
        journees.map((d) => api.get<Volume[]>('/volumes/', {
          params: { base_origin_id: baseId, dispatch_date: d, limit: 5000 },
        })),
      )
      setVolumes(volPages.flatMap((r) => r.data))
      // Postier : ne montrer que les tours validés (planifiés non validés = en attente au transport)
      const scheduled = data.filter((t) => t.departure_time && t.status !== 'DRAFT')
      setTours(scheduled)
      setForms((prev) => {
        const next: typeof prev = {}
        for (const tour of scheduled) {
          next[tour.id] = prev[tour.id] ?? {
            driver_name: tour.driver_name ?? '',
            driver_arrival_time: tour.driver_arrival_time ?? '',
            loading_end_time: tour.loading_end_time ?? '',
            total_weight_kg: tour.total_weight_kg != null ? String(tour.total_weight_kg) : '',
            remarks: tour.remarks ?? '',
            loader_code: tour.loader_code ?? '',
            loader_name: tour.loader_name ?? '',
            trailer_number: tour.trailer_number ?? '',
            dock_door_number: tour.dock_door_number ?? '',
            trailer_ready_time: tour.trailer_ready_time ?? '',
            zur_ready_time: tour.zur_ready_time ?? '',
            eqp_loaded: tour.eqp_loaded != null ? String(tour.eqp_loaded) : '',
            departure_signal_time: tour.departure_signal_time ?? '',
            trailer_ready_temp: tour.trailer_ready_temp != null ? String(tour.trailer_ready_temp) : '',
            loading_end_temp: tour.loading_end_temp != null ? String(tour.loading_end_temp) : '',
            vehicle_id: tour.vehicle_id != null ? String(tour.vehicle_id) : '',
            tractor_id: tour.tractor_id != null ? String(tour.tractor_id) : '',
          }
        }
        return next
      })
      const now = new Date()
      setLastRefresh(`${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`)
    } catch (e) {
      console.error('Failed to load tours', e)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [date, baseId])

  useEffect(() => { loadTours() }, [loadTours])

  /* Auto-refresh */
  useEffect(() => {
    if (refreshTimer.current) clearInterval(refreshTimer.current)
    if (!baseId) return
    refreshTimer.current = setInterval(() => loadTours(true), REFRESH_INTERVAL)
    return () => { if (refreshTimer.current) clearInterval(refreshTimer.current) }
  }, [baseId, loadTours])

  /* Calcul retards / Delay computation */
  const toursWithDelay: TourWithDelay[] = useMemo(
    () => tours.map(computeTourDelay).sort((a, b) =>
      (parseTime(a.departure_time || '99:99') - parseTime(b.departure_time || '99:99'))
      || ((a.priority ?? Infinity) - (b.priority ?? Infinity))),
    [tours],
  )

  /* Filtrage (#100). Samuel demande de filtrer par numero de tournee, vehicule,
     chauffeur, point de vente, heure de depart et etat du chargement.

     Les cinq premiers sont des « contient » : on cherche un fragment de code,
     pas une valeur exacte. L'etat du chargement, lui, est un vocabulaire ferme
     de trois valeurs : liste deroulante et egalite stricte, comme les filtres
     de l'historique (#17). Le PDV cherche dans TOUS les arrets de la tournee,
     parce que c'est ainsi qu'on l'utilise : « quelle tournee passe au 01717 ? »
     / Advanced filters over the day's tours. */
  const loadingStateLabel = useCallback((tour: Tour): string => {
    if (tour.loading_end_time) return 'Chargé'
    // Même jalon que la colonne Chargement : le ZUR, pas la semi (#45, #46).
    if (tour.zur_ready_time) return 'En cours'
    return 'À charger'
  }, [])

  const filteredTours = useMemo(() => {
    const contient = (valeur: string | null | undefined, q: string) =>
      !q || (valeur ?? '').toLowerCase().includes(q.toLowerCase())
    return toursWithDelay.filter((t) => {
      if (!contient(t.code, fCode)) return false
      if (fVehicle) {
        /* Meme libelle que la colonne Vehicule, qui se lit sur le contrat. */
        const c = t.contract_id ? contractMap.get(t.contract_id) : null
        const libelle = c?.vehicle_code
          ? `${c.vehicle_code} ${c.vehicle_name ?? ''}`
          : (c?.code ?? '')
        if (!contient(libelle, fVehicle)) return false
      }
      if (!contient(t.driver_name, fDriver)) return false
      if (!contient(t.departure_time, fDeparture)) return false
      if (fLoading && loadingStateLabel(t) !== fLoading) return false
      if (fPdv) {
        const q = fPdv.toLowerCase()
        const touche = (t.stops ?? []).some((st) => {
          const pdv = pdvMap.get(st.pdv_id)
          return `${pdv?.code ?? ''} ${pdv?.name ?? ''}`.toLowerCase().includes(q)
        })
        if (!touche) return false
      }
      return true
    })
  }, [toursWithDelay, fCode, fVehicle, fDriver, fPdv, fDeparture, fLoading, pdvMap, contractMap, loadingStateLabel])

  const nbFiltresActifs = [fCode, fVehicle, fDriver, fPdv, fDeparture, fLoading]
    .filter((v) => v.length > 0).length

  const impacts: TourImpact[] = useMemo(
    () => detectSecondTourImpacts(toursWithDelay),
    [toursWithDelay],
  )

  /* Formulaire helpers */
  const updateForm = (tourId: number, field: string, value: string) => {
    setForms((prev) => ({ ...prev, [tourId]: { ...prev[tourId], [field]: value } }))
  }

  const handleLoaderLookup = async (tourId: number, code: string) => {
    if (!code || code.length < 2) return
    try {
      const res = await api.get(`/loaders/by-code/${encodeURIComponent(code)}`)
      updateForm(tourId, 'loader_name', res.data.name)
    } catch {
      updateForm(tourId, 'loader_name', '')
    }
  }

  const handleSave = async (tourId: number) => {
    setSaving(tourId)
    try {
      const f = forms[tourId]
      await api.put(`/tours/${tourId}/operations`, {
        ...f,
        zur_ready_time: f.zur_ready_time || null,
        total_weight_kg: f.total_weight_kg ? parseFloat(f.total_weight_kg) : null,
        eqp_loaded: f.eqp_loaded ? parseFloat(f.eqp_loaded) : null,  // demi-EQC acceptes (#47)
        trailer_ready_temp: f.trailer_ready_temp ? parseFloat(f.trailer_ready_temp) : null,
        loading_end_temp: f.loading_end_temp ? parseFloat(f.loading_end_temp) : null,
        vehicle_id: f.vehicle_id ? parseInt(f.vehicle_id, 10) : null,
        tractor_id: f.tractor_id ? parseInt(f.tractor_id, 10) : null,
      })
      await loadTours()
    } catch (e) {
      console.error('Failed to save operations', e)
    } finally {
      setSaving(null)
    }
  }

  /* Desaffecter un tour / Unassign a tour from device */
  const handleUnassignDevice = async (tour: Tour) => {
    if (!tour.device_assignment_id) return
    if (!confirm(`Desaffecter le tour ${tour.code} du telephone ?`)) return
    try {
      await api.delete(`/assignments/${tour.device_assignment_id}`)
      await loadTours()
    } catch (e) {
      console.error('Failed to unassign device', e)
    }
  }

  /* Retirer un stop / Remove a stop */
  const handleRemoveStop = async (tourId: number, stopId: number, pdvCode: string, temps: TemperatureClass[] = []) => {
    const tempLabel = temps.length > 0 ? ` [${temps.join(' + ')}]` : ''
    if (!confirm(`Retirer le PDV ${pdvCode}${tempLabel} du tour ?\nLes volumes seront libérés.`)) return
    try {
      await api.delete(`/tours/${tourId}/stops/${stopId}`)
      await loadTours(true)
    } catch (e: unknown) {
      const resp = (e as { response?: { status?: number; data?: { detail?: string } } })?.response
      alert(resp?.data?.detail || 'Erreur lors du retrait du stop')
    }
  }

  /* Ajouter un stop / Add a stop */
  const handleAddStop = async (tourId: number, pdvId: number, eqpCount: number = 0) => {
    try {
      await api.post(`/tours/${tourId}/stops`, { pdv_id: pdvId, eqp_count: eqpCount })
      await loadTours(true)
    } catch (e: unknown) {
      const resp = (e as { response?: { status?: number; data?: { detail?: string } } })?.response
      alert(resp?.data?.detail || 'Erreur lors de l\'ajout du stop')
    }
  }

  /* Corriger les EQC d'un arrêt (#37) / Fix a stop's EQC.
     Le postier constate la charge réelle au quai ; sans cela, une tournée à un
     seul PDV était figée, ce PDV étant exclu de la liste d'ajout. */
  const handleUpdateStopEqc = async (tourId: number, stopId: number, eqpCount: number) => {
    try {
      await api.patch(`/tours/${tourId}/stops/${stopId}`, { eqp_count: eqpCount })
      await loadTours(true)
    } catch (e: unknown) {
      const resp = (e as { response?: { data?: { detail?: string } } })?.response
      alert(resp?.data?.detail || 'Erreur lors de la modification des EQC')
    }
  }

  /* Réordonner les arrêts (#37) / Reorder stops */
  const handleReorderStops = async (tourId: number, stopOrder: number[]) => {
    try {
      await api.put(`/tours/${tourId}/reorder-stops`, { stop_order: stopOrder })
      await loadTours(true)
    } catch (e: unknown) {
      const resp = (e as { response?: { data?: { detail?: string } } })?.response
      alert(resp?.data?.detail || 'Erreur lors du changement d\'ordre')
    }
  }

  /* Supprimer la tournée (#37) / Delete the tour.
     Seule sortie pour libérer les volumes : retirer les PDV un par un butait
     sur le dernier, refusé par le serveur. */
  const handleDeleteTour = async (tourId: number, code: string, stopCount: number) => {
    if (!confirm(
      `Supprimer définitivement la tournée ${code} ?\n\n`
      + `Ses ${stopCount} point(s) de vente seront retirés et tous ses volumes `
      + `redeviendront disponibles à la planification.\n`
      + `Si un chauffeur a reçu cette tournée, prévenez-le : elle disparaîtra de son appareil.`
    )) return
    try {
      await api.delete(`/tours/${tourId}`)
      await loadTours(true)
    } catch (e: unknown) {
      const resp = (e as { response?: { data?: { detail?: string } } })?.response
      alert(resp?.data?.detail || 'Erreur lors de la suppression de la tournée')
    }
  }

  /* Déclarer un reste à quai (#68) / Declare goods left at the dock */
  const handleDeclareRaq = async (tourId: number, stopId: number, eqpCount: number, dispatchDate: string) => {
    try {
      await api.post(`/tours/${tourId}/stops/${stopId}/raq`, { eqp_count: eqpCount, dispatch_date: dispatchDate })
      await loadTours(true)
    } catch (e: unknown) {
      const resp = (e as { response?: { data?: { detail?: string } } })?.response
      alert(resp?.data?.detail || 'Erreur lors de la déclaration du reste à quai')
    }
  }

  /* Charger appareils quand modale ouvre / Load devices when modal opens */
  useEffect(() => {
    if (!assignQrTour) return
    setAssignMode('qr')
    setAssignDeviceId('')
    setAssignDriverName(assignQrTour.driver_name || '')
    if (baseId) {
      api.get<MobileDevice[]>('/devices/', { params: { base_id: baseId } })
        .then((r) => setAssignDevices(r.data.filter((d) => d.is_active && d.registered_at)))
        .catch(() => setAssignDevices([]))
    }
  }, [assignQrTour, baseId])

  /* Affecter tour directement a un telephone / Assign tour directly to a device */
  const handleDirectAssign = async () => {
    if (!assignQrTour || !assignDeviceId) return
    setAssignBusy(true)
    try {
      await api.post('/assignments/', {
        device_id: assignDeviceId,
        tour_id: assignQrTour.id,
        date,
        driver_name: assignDriverName || null,
      })
      setAssignQrTour(null)
      await loadTours()
    } catch (e: unknown) {
      const msg = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || 'Erreur'
      alert(msg)
    } finally {
      setAssignBusy(false)
    }
  }

  const getTourEqp = (tour: Tour) => tour.total_eqp ?? tour.stops.reduce((s, st) => s + st.eqp_count, 0)
  const toggleExpand = (id: number) => setExpandedId((prev) => (prev === id ? null : id))

  /* Mise à jour directe EQC stops après import manifeste / Direct stop EQC update after manifest import */
  const patchTourStopsEqc = useCallback((tourId: number, eqcByPdv: Record<string, number>) => {
    setTours((prev) =>
      prev.map((t) => {
        if (t.id !== tourId) return t
        const totalEqc = Object.values(eqcByPdv).reduce((s, v) => s + v, 0)
        return {
          ...t,
          total_eqp: totalEqc,
          eqp_loaded: totalEqc,
          stops: t.stops.map((stop) => {
            const pdv = pdvs.find((p) => p.id === stop.pdv_id)
            const pdvCode = pdv?.code?.trim()
            if (pdvCode && pdvCode in eqcByPdv) {
              return { ...stop, eqp_count: eqcByPdv[pdvCode] }
            }
            return stop
          }),
        }
      }),
    )
  }, [pdvs])

  const nowFormatted = () => nowDateTimeLocal()

  const colCount = visibleCols.length

  /* Mesurer les hauteurs de lignes pour aligner le Gantt / Measure row heights for Gantt alignment */
  useLayoutEffect(() => {
    const table = tableRef.current
    if (!table) return
    const thead = table.querySelector('thead')
    if (thead) setMeasuredTheadHeight(thead.getBoundingClientRect().height)
    const tbodies = table.querySelectorAll<HTMLElement>('tbody[data-tour-id]')
    const heights: number[] = []
    tbodies.forEach((tb) => heights.push(tb.getBoundingClientRect().height))
    setMeasuredRowHeights(heights)
  }, [filteredTours, expandedId, visibleCols, prefs.colWidths])

  return (
    <div className="p-6">
      {waybillTourId && <TourWaybill tourId={waybillTourId} onClose={() => setWaybillTourId(null)} />}
      {cmrOverlayTourId && <CmrOverlay tourId={cmrOverlayTourId} onClose={() => setCmrOverlayTourId(null)} />}
      {routeSheetTourId && <DriverRouteSheet tourId={routeSheetTourId} onClose={() => setRouteSheetTourId(null)} />}

      {/* Modale affectation telephone (QR + direct) / Device assignment modal (QR + direct) */}
      {assignQrTour && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ backgroundColor: 'rgba(0,0,0,0.6)' }}>
          <div className="rounded-2xl p-6 shadow-2xl" style={{ backgroundColor: 'var(--bg-secondary)', minWidth: 360, maxWidth: 420 }}>
            <h3 className="text-lg font-bold mb-1 text-center" style={{ color: 'var(--text-primary)' }}>Affecter au telephone</h3>
            <p className="text-sm mb-3 text-center" style={{ color: 'var(--color-primary)' }}>{assignQrTour.code}</p>

            {/* Onglets QR / Direct / Tabs QR / Direct */}
            <div className="flex mb-4 rounded-lg overflow-hidden border" style={{ borderColor: 'var(--border-color)' }}>
              <button
                onClick={() => setAssignMode('qr')}
                className="flex-1 py-2 text-sm font-semibold transition-all"
                style={{
                  backgroundColor: assignMode === 'qr' ? 'var(--color-primary)' : 'var(--bg-tertiary)',
                  color: assignMode === 'qr' ? '#fff' : 'var(--text-secondary)',
                }}
              >
                QR Code
              </button>
              <button
                onClick={() => setAssignMode('direct')}
                className="flex-1 py-2 text-sm font-semibold transition-all"
                style={{
                  backgroundColor: assignMode === 'direct' ? 'var(--color-primary)' : 'var(--bg-tertiary)',
                  color: assignMode === 'direct' ? '#fff' : 'var(--text-secondary)',
                }}
              >
                Affectation directe
              </button>
            </div>

            {assignMode === 'qr' ? (
              <div className="text-center">
                <div className="flex justify-center mb-4 p-4 rounded-xl" style={{ backgroundColor: '#fff' }}>
                  <QRCodeSVG value={`TOUR:${assignQrTour.id}`} size={200} level="H" />
                </div>
                <p className="text-xs mb-4" style={{ color: 'var(--text-muted)' }}>
                  Scannez ce QR avec l'application chauffeur pour affecter le tour.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {/* Dropdown telephone / Device dropdown */}
                <div>
                  <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-secondary)' }}>Telephone</label>
                  <select
                    value={assignDeviceId}
                    onChange={(e) => setAssignDeviceId(e.target.value ? Number(e.target.value) : '')}
                    className="w-full px-3 py-2 rounded-lg border text-sm"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  >
                    <option value="">-- Choisir un telephone --</option>
                    {assignDevices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.friendly_name || `Tel #${d.id}`} {d.device_identifier ? `(${d.device_identifier.slice(0, 8)}...)` : '(non enregistre)'}
                      </option>
                    ))}
                  </select>
                  {assignDevices.length === 0 && (
                    <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>Aucun telephone enregistre pour cette base.</p>
                  )}
                </div>
                {/* Nom chauffeur / Driver name */}
                <div>
                  <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-secondary)' }}>Nom du chauffeur</label>
                  <input
                    type="text"
                    value={assignDriverName}
                    onChange={(e) => setAssignDriverName(e.target.value)}
                    placeholder="Nom du chauffeur"
                    className="w-full px-3 py-2 rounded-lg border text-sm"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  />
                </div>
                {/* Bouton affecter / Assign button */}
                <button
                  onClick={handleDirectAssign}
                  disabled={!assignDeviceId || assignBusy}
                  className="w-full py-2.5 rounded-lg text-sm font-bold transition-all hover:opacity-80 disabled:opacity-40"
                  style={{ backgroundColor: 'var(--color-primary)', color: '#fff' }}
                >
                  {assignBusy ? 'Affectation...' : 'Affecter'}
                </button>
              </div>
            )}

            <button
              onClick={() => setAssignQrTour(null)}
              className="w-full mt-3 px-6 py-2 rounded-lg text-sm font-semibold transition-all hover:opacity-80"
              style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-primary)' }}
            >
              Fermer
            </button>
          </div>
        </div>
      )}

      {/* En-tête / Header */}
      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
          {t('operations.title')}
        </h1>
        <div className="flex items-center gap-2">
          {lastRefresh && (
            <span className="text-xs px-2 py-1 rounded-lg" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}>
              {t('operations.autoRefresh')} &middot; {lastRefresh}
            </span>
          )}
          {/* Menu colonnes / Column menu */}
          <div className="relative" ref={colMenuRef}>
            <button
              onClick={() => setShowColMenu((v) => !v)}
              className="px-3 py-2 rounded-lg border text-sm transition-all hover:opacity-80"
              style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)', backgroundColor: 'var(--bg-secondary)' }}
              title={t('common.columns')}
            >
              &#8801; {t('common.columns')}
            </button>
            {showColMenu && (
              <div
                className="absolute right-0 top-full mt-1 z-50 rounded-lg border shadow-lg py-1 min-w-[180px]"
                style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)' }}
              >
                {ALL_COLUMNS.map((col) => (
                  <label key={col.key} className="flex items-center gap-2 px-3 py-1.5 cursor-pointer text-sm hover:opacity-80" style={{ color: 'var(--text-primary)' }}>
                    <input type="checkbox" checked={!hiddenCols.has(col.key)} onChange={() => toggleCol(col.key)} className="accent-orange-500" />
                    {col.label === 'EQC' ? 'EQC' : t(col.label)}
                  </label>
                ))}
              </div>
            )}
          </div>
          <button
            className="px-3 py-2 rounded-lg border text-sm transition-all hover:opacity-80"
            style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)', backgroundColor: 'var(--bg-secondary)' }}
            onClick={toggleFullscreen}
            title={isFullscreen ? t('tourPlanning.exitFullscreen') : t('tourPlanning.enterFullscreen')}
          >
            {isFullscreen ? '\u229F' : '\u229E'}
          </button>
        </div>
      </div>

      {/* Filtres / Filters */}
      <div className="flex gap-4 mb-5 flex-wrap">
        <div>
          <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>{t('common.date')}</label>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="px-3 py-2 rounded-lg border text-sm"
            style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }} />
        </div>
        <div>
          <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>{t('operations.base')}</label>
          <select value={baseId} onChange={(e) => setBaseId(e.target.value ? Number(e.target.value) : '')} className="px-3 py-2 rounded-lg border text-sm"
            style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}>
            <option value="">{t('operations.selectBase')}</option>
            {bases.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
          </select>
        </div>
        <div className="flex items-end">
          {/* Filtres avances (#100) */}
          <button
            onClick={() => setShowFilters((v) => !v)}
            className="px-3 py-2 rounded-lg border text-sm font-medium transition-colors hover:opacity-80 mr-2"
            style={{
              borderColor: showFilters ? 'var(--color-primary)' : 'var(--border-color)',
              backgroundColor: showFilters ? 'rgba(249,115,22,0.1)' : 'var(--bg-secondary)',
              color: showFilters ? 'var(--color-primary)' : 'var(--text-secondary)',
            }}
          >
            {showFilters ? '▾' : '▸'} Filtres avancés
            {nbFiltresActifs > 0 && (
              <span className="ml-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold"
                style={{ backgroundColor: 'var(--color-primary)', color: '#fff' }}>
                {nbFiltresActifs}
              </span>
            )}
          </button>
        </div>
        <div className="flex items-end">
          <button
            onClick={handleExportPlanning}
            disabled={!baseId || exportingPlanning || tours.length === 0}
            className="px-3 py-2 rounded-lg border text-sm font-medium transition-colors hover:opacity-80 disabled:opacity-50"
            style={{ color: 'white', backgroundColor: 'var(--color-success)', borderColor: 'var(--color-success)' }}
            title="Exporter le planning du jour au format Excel (feuille Tours / Tournées ERT)"
          >
            {exportingPlanning ? '...' : '⬇ Export planning (Excel)'}
          </button>
        </div>
      </div>

      {/* Panneau des filtres avances (#100) */}
      {showFilters && (
        <div className="mb-5 p-3 rounded-xl border flex flex-wrap gap-3 items-end"
          style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)' }}>
          {([
            ['N° de tournée', fCode, setFCode],
            ['Véhicule', fVehicle, setFVehicle],
            ['Chauffeur', fDriver, setFDriver],
            ['Point de vente', fPdv, setFPdv],
            ['Heure de départ', fDeparture, setFDeparture],
          ] as [string, string, (v: string) => void][]).map(([label, valeur, set]) => (
            <div key={label}>
              <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>
                {label}
              </label>
              <input
                value={valeur}
                onChange={(e) => set(e.target.value)}
                placeholder="…"
                className="px-2 py-1.5 rounded-lg border text-sm"
                style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)', width: '150px' }}
              />
            </div>
          ))}
          <div>
            {/* Vocabulaire ferme : liste deroulante et egalite stricte, comme
                les filtres de l'historique (#17). */}
            <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>
              État du chargement
            </label>
            <select
              value={fLoading}
              onChange={(e) => setFLoading(e.target.value)}
              className="px-2 py-1.5 rounded-lg border text-sm"
              style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)', width: '150px' }}
            >
              <option value="">Tous</option>
              <option value="À charger">À charger</option>
              <option value="En cours">En cours</option>
              <option value="Chargé">Chargé</option>
            </select>
          </div>
          <button
            onClick={() => { setFCode(''); setFVehicle(''); setFDriver(''); setFPdv(''); setFDeparture(''); setFLoading('') }}
            disabled={nbFiltresActifs === 0}
            className="px-3 py-1.5 rounded-lg border text-xs disabled:opacity-40"
            style={{ borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
          >
            Effacer
          </button>
          <span className="text-xs ml-auto" style={{ color: 'var(--text-muted)' }}>
            {filteredTours.length} / {toursWithDelay.length} tournée(s)
          </span>
        </div>
      )}

      {/* Alertes impact 2e tour / Second tour impact alerts */}
      {impacts.map((imp, i) => (
        <div key={i} className="flex items-center gap-2 mb-3 px-4 py-2 rounded-lg border text-sm font-semibold"
          style={{ backgroundColor: 'rgba(239,68,68,0.08)', borderColor: 'var(--color-danger)', color: 'var(--color-danger)' }}>
          <span>&#9888;</span>
          {/* « Retour estimé » tant que le camion n'est pas rentré, « retour
              constaté » dès que le poste de garde l'a enregistré (#101) : le
              postier doit savoir s'il lit une prévision ou un fait. */}
          <span>{t(imp.fromActualReturn ? 'operations.tour2ImpactActual' : 'operations.tour2Impact', {
            code1: imp.delayedTour.code,
            time1: imp.delayedTour.effective_return,
            code2: imp.impactedTour.code, time2: imp.impactedTour.departure_time, overlap: imp.overlapMinutes,
          })}</span>
        </div>
      ))}

      {/* Contenu principal / Main content */}
      {loading ? (
        <p style={{ color: 'var(--text-muted)' }}>{t('common.loading')}</p>
      ) : tours.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }}>{baseId ? t('operations.noTours') : t('operations.selectBaseHint')}</p>
      ) : (
        <div ref={splitContainerRef} className="flex" style={{ alignItems: 'flex-start' }}>
          {/* Panneau gauche — Tableau accordéon / Left panel */}
          <div className="min-w-0 overflow-hidden" style={{ width: `${prefs.splitPct}%` }}>
            <div className="rounded-xl border overflow-hidden" style={{ backgroundColor: 'var(--bg-secondary)', borderColor: 'var(--border-color)' }}>
              <div className="overflow-x-auto">
                <table ref={tableRef} className="w-full" style={{ tableLayout: 'fixed', fontSize: '10px' }}>
                  <colgroup>
                    {visibleCols.map((col) => <col key={col.key} style={{ width: `${getColWidth(col)}px` }} />)}
                  </colgroup>
                  <thead>
                    <tr style={{ backgroundColor: 'var(--bg-tertiary)' }}>
                      {visibleCols.map((col) => (
                        <th
                          key={col.key}
                          className={`px-3 py-2 font-medium relative whitespace-nowrap ${col.align === 'center' ? 'text-center' : 'text-left'}`}
                          style={{ color: 'var(--text-muted)', overflow: 'hidden' }}
                        >
                          {col.label === 'EQC' ? 'EQC' : t(col.label)}
                          {/* Poignée redimensionnement / Resize handle */}
                          <div
                            className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-orange-500/30 transition-colors"
                            onMouseDown={(e) => {
                              const th = e.currentTarget.parentElement as HTMLTableCellElement
                              handleColResize(e, col.key, th)
                            }}
                            onClick={(e) => e.stopPropagation()}
                          />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  {filteredTours.map((tour) => {
                    const contract = tour.contract_id ? contractMap.get(tour.contract_id) : null
                    const isExpanded = expandedId === tour.id
                    const form = forms[tour.id]
                    const color = DELAY_COLORS[tour.delay_level]

                    return (
                      <tbody key={tour.id} data-tour-id={tour.id}>
                        <TourRow
                          tour={tour} contract={contract ?? null} form={form}
                          isExpanded={isExpanded} color={color} pdvMap={pdvMap} volumes={volumes}
                          saving={saving === tour.id} eqc={getTourEqp(tour)} fleetVehicles={fleetVehicles}
                          visibleCols={visibleCols} colCount={colCount} t={t}
                          onToggle={() => toggleExpand(tour.id)}
                          onFormChange={(field, value) => updateForm(tour.id, field, value)}
                          onSave={() => handleSave(tour.id)}
                          onRouteSheet={() => setRouteSheetTourId(tour.id)}
                          onWaybill={() => setWaybillTourId(tour.id)}
                          onCmrOverlay={() => setCmrOverlayTourId(tour.id)}
                          onAssignDevice={() => setAssignQrTour({ id: tour.id, code: tour.code, driver_name: tour.driver_name ?? undefined })}
                          onUnassignDevice={() => handleUnassignDevice(tour)}
                          onSetNow={(field) => updateForm(tour.id, field, nowFormatted())}
                          onLoaderLookup={(code) => handleLoaderLookup(tour.id, code)}
                          onRefresh={() => loadTours(true)}
                          onPatchStopsEqc={(eqcByPdv) => patchTourStopsEqc(tour.id, eqcByPdv)}
                          canModifyStops={canModifyStops}
                          canDeleteTour={canDeleteTour}
                          canReassign={canReassign}
                          onRemoveStop={handleRemoveStop}
                          onAddStop={handleAddStop}
                          onUpdateStopEqc={handleUpdateStopEqc}
                          onDeclareRaq={handleDeclareRaq}
                          onReorderStops={handleReorderStops}
                          onDeleteTour={handleDeleteTour}
                          pdvs={pdvs}
                        />
                      </tbody>
                    )
                  })}
                </table>
              </div>
            </div>
          </div>

          {/* Séparateur redimensionnable / Draggable split handle */}
          <div
            className="flex-shrink-0 cursor-col-resize flex items-center justify-center group"
            style={{ width: '12px' }}
            onMouseDown={handleSplitResize}
          >
            <div className="w-1 h-12 rounded-full transition-colors group-hover:bg-orange-500/50" style={{ backgroundColor: 'var(--border-color)' }} />
          </div>

          {/* Panneau droit — Gantt / Right panel */}
          <div className="min-w-[200px]" style={{ width: `${100 - prefs.splitPct}%` }}>
            <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border-color)' }}>
              <TourGantt
                tours={filteredTours}
                activeTourId={expandedId}
                onTourClick={(id) => toggleExpand(id)}
                rowHeights={measuredRowHeights}
                headerHeight={measuredTheadHeight}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ─── Composant ligne tour / Tour row component ─── */

/* Saisie d'un reste à quai (#68) / Inline RAQ entry.
   Le postier annonce ce qui n'est pas parti et la journée où la marchandise
   redevient planifiable ; le volume correspondant réapparaît alors dans les
   volumes disponibles, marqué RAQ. */
function RaqInline({ pdvCode, max, defaultDate, onCancel, onConfirm }: {
  pdvCode: string
  max: number
  defaultDate: string
  onCancel: () => void
  onConfirm: (eqpCount: number, dispatchDate: string) => void
}) {
  const [eqp, setEqp] = useState('')
  const [date, setDate] = useState(defaultDate)
  const parsed = Number(eqp)
  const valide = Number.isFinite(parsed) && parsed > 0 && parsed <= max && !!date

  return (
    <div
      className="flex flex-wrap items-center gap-2 mb-2 p-2 rounded-lg border"
      style={{ borderColor: 'var(--color-warning)', backgroundColor: 'rgba(234,179,8,0.06)' }}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="text-xs font-semibold" style={{ color: 'var(--color-warning)' }}>
        Reste à quai — {pdvCode}
      </span>
      <input
        type="number" min={0.01} max={max} step={0.5} autoFocus
        value={eqp}
        onChange={(e) => setEqp(e.target.value)}
        placeholder={`EQC (max ${max})`}
        className="w-28 px-2 py-1 rounded border text-xs text-center"
        style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
      />
      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>replanifiable le</span>
      <input
        type="date"
        value={date}
        onChange={(e) => setDate(e.target.value)}
        className="px-2 py-1 rounded border text-xs"
        style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
      />
      <button
        className="text-[10px] px-2 py-1 rounded font-semibold text-white transition-all hover:opacity-80 disabled:opacity-40"
        style={{ backgroundColor: 'var(--color-warning)' }}
        disabled={!valide}
        onClick={() => onConfirm(parsed, date)}
      >
        Confirmer
      </button>
      <button className="text-[10px] px-2 py-1 rounded" style={{ color: 'var(--text-muted)' }} onClick={onCancel}>
        Annuler
      </button>
      <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
        L'arrêt sera réduit d'autant ; ces EQC repartent dans les volumes disponibles.
      </span>
    </div>
  )
}

/* Saisie des EQC d'un arrêt (#37) / Inline stop EQC editor.
   Validation à la sortie du champ ou sur Entrée, et uniquement si la valeur a
   changé : on ne déclenche pas d'appel serveur au simple passage du curseur. */
function EditableEqc({ value, onSave }: { value: number; onSave: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value))

  useEffect(() => { setDraft(String(value)) }, [value])

  const commit = () => {
    const parsed = Number(draft)
    if (!Number.isFinite(parsed) || parsed < 0) { setDraft(String(value)); return }
    if (parsed === value) return
    onSave(parsed)
  }

  return (
    <input
      type="number"
      min={0}
      step={0.5}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.currentTarget.blur() }
        if (e.key === 'Escape') { setDraft(String(value)); e.currentTarget.blur() }
      }}
      onClick={(e) => e.stopPropagation()}
      className="w-16 px-1 py-0.5 rounded border text-xs text-center"
      style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
      title="EQC constatés — modifiable jusqu'au top départ"
    />
  )
}

/* Mini-composant pour ajouter un PDV dans un tour / Inline add-stop widget */
function AddStopInline({ pdvs, tourStopPdvIds, availableEqcByPdv, onAdd }: {
  pdvs: PDV[]
  tourStopPdvIds: Set<number>
  availableEqcByPdv: Map<number, number>
  onAdd: (pdvId: number, eqpCount: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [selectedPdv, setSelectedPdv] = useState<PDV | null>(null)
  const [eqpCount, setEqpCount] = useState('')

  const reset = () => { setOpen(false); setSearch(''); setSelectedPdv(null); setEqpCount('') }

  if (!open) {
    return (
      <button
        className="text-[10px] px-2 py-1 rounded border font-semibold transition-all hover:opacity-80 mb-2"
        style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}
        onClick={(e) => { e.stopPropagation(); setOpen(true) }}
      >
        + Ajouter un PDV
      </button>
    )
  }

  if (selectedPdv) {
    const dispo = availableEqcByPdv.get(selectedPdv.id) ?? 0
    return (
      <div className="flex items-center gap-2 mb-2 p-2 rounded-lg border" style={{ borderColor: 'var(--color-primary)', backgroundColor: 'rgba(249,115,22,0.05)' }} onClick={(e) => e.stopPropagation()}>
        <span className="text-xs font-semibold" style={{ color: 'var(--color-primary)' }}>{selectedPdv.code} — {selectedPdv.name}</span>
        {dispo > 0 && (
          <span className="text-[10px]" style={{ color: 'var(--color-success)' }}>
            {Math.round(dispo * 100) / 100} EQC disponibles ce jour
          </span>
        )}
        <input
          type="number"
          min={0}
          step={0.5}
          value={eqpCount}
          onChange={(e) => setEqpCount(e.target.value)}
          placeholder="EQC"
          className="w-20 px-2 py-1 rounded border text-xs text-center"
          style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
          autoFocus
        />
        <button
          className="text-[10px] px-2 py-1 rounded font-semibold text-white transition-all hover:opacity-80"
          style={{ backgroundColor: 'var(--color-primary)' }}
          onClick={() => { onAdd(selectedPdv.id, Number(eqpCount) || 0); reset() }}
        >
          Confirmer
        </button>
        <button className="text-[10px] px-2 py-1 rounded" style={{ color: 'var(--text-muted)' }} onClick={reset}>Annuler</button>
      </div>
    )
  }

  const q = search.toLowerCase()
  /* Les points de vente qui ont encore des volumes non attribués remontent en
     tête : c'est ce que le postier cherche en priorité (#54). */
  const filtered = pdvs
    .filter((p) => !tourStopPdvIds.has(p.id) && p.latitude && p.longitude
      && (p.code.toLowerCase().includes(q) || (p.name ?? '').toLowerCase().includes(q) || (p.city ?? '').toLowerCase().includes(q)))
    .sort((a, b) => (availableEqcByPdv.get(b.id) ?? 0) - (availableEqcByPdv.get(a.id) ?? 0))
    .slice(0, 15)
  return (
    <div className="flex items-center gap-2 mb-2" onClick={(e) => e.stopPropagation()}>
      <input
        type="text"
        placeholder="Chercher un PDV (code, nom, ville)..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="px-2 py-1 rounded border text-xs flex-1"
        style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
        autoFocus
      />
      {search.length >= 2 && filtered.length > 0 && (
        <div className="flex gap-1 overflow-x-auto">
          {filtered.slice(0, 5).map((p) => (
            <button
              key={p.id}
              className="text-[10px] px-2 py-1 rounded border font-semibold whitespace-nowrap transition-all hover:opacity-80"
              style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}
              onClick={() => {
                setSelectedPdv(p)
                const dispo = availableEqcByPdv.get(p.id) ?? 0
                if (dispo > 0) setEqpCount(String(Math.round(dispo * 100) / 100))
              }}
            >
              {p.code} — {p.name}
              {(availableEqcByPdv.get(p.id) ?? 0) > 0 && (
                <span className="ml-1" style={{ color: 'var(--color-success)' }}>
                  · {Math.round((availableEqcByPdv.get(p.id) ?? 0) * 100) / 100} EQC
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      <button className="text-[10px] px-2 py-1 rounded" style={{ color: 'var(--text-muted)' }} onClick={reset}>Annuler</button>
    </div>
  )
}

/* Changer de moyen depuis le postier (#115). Avant, seul l'ordonnancement le
   permettait : le postier supprimait la tournée pour la refaire, ce qui
   menait au #116. Le serveur rejoue la planification complète (coût,
   horaires, chevauchement) sans toucher à l'heure de départ. /
   Reassign the tour's means from the postier screen. */
function ReassignInline({ tour, onDone }: { tour: Tour; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'preste' | 'propre'>(tour.contract_id ? 'preste' : 'propre')
  const [contracts, setContracts] = useState<Contract[]>([])
  const [tractors, setTractors] = useState<{ id: number; label: string }[]>([])
  const [drivers, setDrivers] = useState<{ id: number; last_name: string; first_name: string; code_infolog?: string | null }[]>([])
  const [contractId, setContractId] = useState<number | ''>('')
  const [tractorId, setTractorId] = useState<number | ''>('')
  const [driverName, setDriverName] = useState('')
  const [busy, setBusy] = useState(false)
  /* #43 (solution b) : « au niveau de la poste […] le moyen de transport
     pourra aussi être forcé selon les besoins, MAIS avec un garde-fou ». Le
     titulaire du droit voit aussi les moyens non adaptés, à part. */
  const canForceVehicle = useAuthStore((s) => s.hasPermission('vehicle-override', 'update'))
  const [otherContracts, setOtherContracts] = useState<Contract[]>([])

  useEffect(() => {
    if (!open) return
    const params = {
      date: tour.delivery_date || tour.date, base_id: tour.base_id,
      vehicle_type: tour.vehicle_type || undefined,
      temperature_type: tour.temperature_type || undefined, tour_id: tour.id,
    }
    api.get<Contract[]>('/tours/available-contracts', { params }).then((r) => setContracts(r.data)).catch(() => setContracts([]))
    if (canForceVehicle) {
      api.get<Contract[]>('/tours/available-contracts', {
        params: { date: params.date, base_id: params.base_id, temperature_type: params.temperature_type },
      }).then((r) => setOtherContracts(r.data)).catch(() => setOtherContracts([]))
    }
    if (tour.vehicle_type) {
      api.get<{ id: number; label: string; is_tractor: boolean }[]>('/tours/available-vehicles', { params })
        .then((r) => setTractors(r.data.filter((v) => v.is_tractor))).catch(() => setTractors([]))
    }
    api.get('/base-drivers/', { params: { base_id: tour.base_id } }).then((r) => setDrivers(r.data)).catch(() => setDrivers([]))
  }, [open, tour, canForceVehicle])

  const submit = async (allowOverlap = false, forceVehicle = false): Promise<void> => {
    const driver = drivers.find((d) => `${d.last_name} ${d.first_name}` === driverName)
    const body = mode === 'preste'
      ? { contract_id: contractId || null, driver_name: driverName || null }
      : { tractor_id: tractorId || null, driver_name: driverName || null, driver_code_infolog: driver?.code_infolog ?? null }
    setBusy(true)
    try {
      await api.put(`/tours/${tour.id}/reassign`, body, {
        params: { ...(allowOverlap ? { allow_overlap: true } : {}), ...(forceVehicle ? { force_vehicle: true } : {}) },
      })
      setOpen(false)
      await onDone()
    } catch (e: unknown) {
      const err = e as { response?: { status?: number; data?: { detail?: string } } }
      const detail = err.response?.data?.detail
      if (err.response?.status === 409 && detail?.startsWith('Overlap')) {
        if (window.confirm(`Chevauchement détecté (${detail}).\nLes heures calculées peuvent différer du réel. Confirmer ?`)) {
          setBusy(false)
          return submit(true, forceVehicle)
        }
      } else if (err.response?.status === 422 && detail?.startsWith('VEHICLE_TYPE:')) {
        const why = vehicleViolationText(detail)
        if (!canForceVehicle) {
          alert(`Moyen non adapté :\n\n${why}\n\nLe forcer demande le droit « Forcer un moyen de transport non adapté ».`)
        } else if (confirmForceVehicle(why)) {
          setBusy(false)
          return submit(allowOverlap, true)
        }
      } else {
        alert(detail ?? 'Changement impossible')
      }
    } finally {
      setBusy(false)
    }
  }

  const sel = 'px-1.5 py-1 rounded border text-xs'
  const selStyle = { backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }
  if (!open) {
    return (
      <button
        className="text-[10px] px-2 py-1 rounded border font-semibold transition-all hover:opacity-80 mb-2"
        style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}
        title="Changer le chauffeur ou le moyen sans supprimer la tournée"
        onClick={(e) => { e.stopPropagation(); setOpen(true) }}
      >
        Changer de chauffeur
      </button>
    )
  }
  const ready = mode === 'preste' ? !!contractId : !!tractorId
  return (
    <div className="flex flex-wrap items-center gap-1.5 mb-2" onClick={(e) => e.stopPropagation()}>
      <select value={mode} onChange={(e) => setMode(e.target.value as 'preste' | 'propre')} className={sel} style={selStyle}>
        <option value="preste">Presté (contrat)</option>
        <option value="propre">Chauffeur base</option>
      </select>
      {mode === 'preste' ? (
        <select value={contractId} onChange={(e) => setContractId(e.target.value ? Number(e.target.value) : '')} className={sel} style={selStyle}>
          <option value="">Contrat…</option>
          {[...contracts].sort(compareContracts).map((c) => (
            <option key={c.id} value={c.id}>{contractLabel(c)}</option>
          ))}
          {canForceVehicle && (() => {
            const ok = new Set(contracts.map((c) => c.id))
            const autres = otherContracts.filter((c) => !ok.has(c.id)).sort(compareContracts)
            return autres.length > 0 ? (
              <optgroup label="⚠ Non adaptés à cette tournée (forçage)">
                {autres.map((c) => <option key={c.id} value={c.id}>{contractLabel(c)}</option>)}
              </optgroup>
            ) : null
          })()}
        </select>
      ) : (
        <>
          <select value={tractorId} onChange={(e) => setTractorId(e.target.value ? Number(e.target.value) : '')} className={sel} style={selStyle}>
            <option value="">Tracteur…</option>
            {tractors.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
          </select>
          <select value={driverName} onChange={(e) => setDriverName(e.target.value)} className={sel} style={selStyle}>
            <option value="">Chauffeur…</option>
            {[...drivers].sort((a, b) => a.last_name.localeCompare(b.last_name, 'fr')).map((d) => (
              <option key={d.id} value={`${d.last_name} ${d.first_name}`}>{d.last_name} {d.first_name}</option>
            ))}
          </select>
        </>
      )}
      <button disabled={!ready || busy} onClick={() => submit()}
        className="text-[10px] px-2 py-1 rounded font-semibold text-white disabled:opacity-40"
        style={{ backgroundColor: 'var(--color-primary)' }}>
        {busy ? '…' : 'Valider'}
      </button>
      <button onClick={() => setOpen(false)} className="text-[10px] px-2 py-1 rounded" style={{ color: 'var(--text-muted)' }}>Annuler</button>
    </div>
  )
}

interface TourRowProps {
  tour: TourWithDelay
  contract: Contract | null
  form: { driver_name: string; driver_arrival_time: string; loading_end_time: string; total_weight_kg: string; remarks: string; loader_code: string; loader_name: string; trailer_number: string; dock_door_number: string; trailer_ready_time: string; zur_ready_time: string; eqp_loaded: string; departure_signal_time: string; trailer_ready_temp: string; loading_end_temp: string; vehicle_id: string; tractor_id: string } | undefined
  fleetVehicles: VehicleSummary[]
  isExpanded: boolean
  color: string
  pdvMap: Map<number, PDV>
  volumes: Volume[]
  saving: boolean
  eqc: number
  visibleCols: OpsCol[]
  colCount: number
  t: (key: string, opts?: Record<string, unknown>) => string
  onToggle: () => void
  onFormChange: (field: string, value: string) => void
  onSave: () => void
  onRouteSheet: () => void
  onWaybill: () => void
  onCmrOverlay: () => void
  onAssignDevice: () => void
  onUnassignDevice: () => void
  onSetNow: (field: string) => void
  onLoaderLookup: (code: string) => void
  onRefresh: () => Promise<void>
  onPatchStopsEqc: (eqcByPdv: Record<string, number>) => void
  canModifyStops: boolean
  canDeleteTour: boolean
  canReassign: boolean
  onRemoveStop: (tourId: number, stopId: number, pdvCode: string, temps?: TemperatureClass[]) => void
  onAddStop: (tourId: number, pdvId: number, eqpCount: number) => void
  onUpdateStopEqc: (tourId: number, stopId: number, eqpCount: number) => void
  onDeclareRaq: (tourId: number, stopId: number, eqpCount: number, dispatchDate: string) => void
  onReorderStops: (tourId: number, stopOrder: number[]) => void
  onDeleteTour: (tourId: number, code: string, stopCount: number) => void
  pdvs: PDV[]
}

function TourRow({
  tour, contract, form, isExpanded, color, pdvMap, volumes, saving, eqc, fleetVehicles,
  visibleCols, colCount, t,
  onToggle, onFormChange, onSave, onRouteSheet, onWaybill, onCmrOverlay, onAssignDevice, onUnassignDevice, onSetNow, onLoaderLookup, onPatchStopsEqc, onRefresh,
  canModifyStops, canDeleteTour, canReassign, onRemoveStop, onAddStop, pdvs,
  onUpdateStopEqc, onDeclareRaq, onReorderStops, onDeleteTour,
}: TourRowProps) {
  const vehicleLabel = contract?.vehicle_code
    ? `${contract.vehicle_code} — ${contract.vehicle_name ?? ''}`
    : (contract?.code ?? '—')

  /* État du chargement (#45) et couleur de préparation (#46).

     Les deux se lisent sur des données déjà saisies ailleurs :
     - la PRÉPARATION vient des volumes (heure de fin de préparation) ;
     - « ZUR à quai » est l'heure de disponibilité de la semi, saisie par le
       postier dans la tournée ;
     - le CHARGEMENT est terminé quand l'heure de fin de chargement est posée.

     Tant que ces heures ne sont pas renseignées, l'état reste « à charger » et
     la ligne reste rouge : c'est fidèle, l'application ne peut pas inventer une
     préparation qu'on ne lui a pas déclarée. /
     Loading state and preparation colour, derived from times entered elsewhere. */
  const tourVolumes = volumes.filter((v) => v.tour_id === tour.id)
  const prepDone = tourVolumes.length > 0 && tourVolumes.every((v) => !!v.preparation_end)
  /* « ZUR à quai » est son propre jalon (#45, #46). Il se lisait sur l'heure de
     mise à disposition de la SEMI, ce qui était faux : Samuel a précisé que le
     ZUR est un circuit de préparation à part, disponible avant, après ou en
     même temps que la préparation classique. C'est précisément ce que le code
     couleur doit distinguer. */
  const zurAtDock = !!tour.zur_ready_time
  const loadingDone = !!tour.loading_end_time

  const loadingState: { label: string; color: string } = loadingDone
    ? { label: 'Chargé', color: 'var(--color-success)' }
    : zurAtDock
      ? { label: 'En cours', color: 'var(--color-warning)' }
      : { label: 'À charger', color: 'var(--text-muted)' }

  /* Vert : prêt à charger. Jaune : semi à quai mais préparation en retard.
     Bleu : préparation finie, on attend la semi. Rouge : rien n'est prêt. */
  const prepColor = prepDone
    ? (zurAtDock ? '#22c55e' : '#3b82f6')
    : (zurAtDock ? '#eab308' : '#ef4444')
  const prepLabel = prepDone
    ? (zurAtDock ? 'Préparation finie, ZUR à quai — prêt à charger'
                 : 'Préparation finie, ZUR pas encore à quai')
    : (zurAtDock ? 'ZUR à quai, préparation pas terminée'
                 : 'Ni la préparation ni le ZUR ne sont prêts')

  /* Une tournée reste modifiable jusqu'au top départ (#37) : c'est la règle que
     le serveur applique, l'écran s'y aligne au lieu de figer plus tôt. /
     A tour stays editable until the departure signal — same rule as the server. */
  const stopsEditable = canModifyStops && !tour.departure_signal_time
    && (tour.status === 'DRAFT' || tour.status === 'VALIDATED')

  const orderedStops = [...tour.estimated_stops].sort((a, b) => a.sequence_order - b.sequence_order)

  /* EQC encore disponibles par point de vente pour la journée de cette tournée
     (#54). Le postier doit pouvoir piocher dans les volumes non attribués —
     navette paramétrée trop tard, volume supplémentaire, post-facturation — et
     non plus seulement taper un nombre au clavier. Le rattachement lui-même est
     déjà fait par le serveur à l'ajout du point de vente. /
     Unassigned EQC per PDV for this tour's day, so the postier can pick from
     what is actually available instead of typing a number blind. */
  const availableEqcByPdv = useMemo(() => {
    const m = new Map<number, number>()
    for (const v of volumes) {
      if (v.tour_id) continue
      if (v.dispatch_date !== tour.date) continue
      m.set(v.pdv_id, (m.get(v.pdv_id) ?? 0) + Number(v.eqp_count || 0))
    }
    return m
  }, [volumes, tour.date])

  /* Reste à quai en cours de saisie (#68) / RAQ being declared */
  const [raqStop, setRaqStop] = useState<{ id: number; pdvCode: string; max: number } | null>(null)

  /* Par défaut, un reste à quai repart le lendemain de la livraison — le postier
     le constate en fin de chargement. La date reste modifiable : un RAQ du matin
     peut être replacé le jour même. / Default to the day after delivery, editable. */
  const defaultRaqDate = (() => {
    const ref = tour.delivery_date || tour.date
    if (!ref) return ''
    const d = new Date(`${ref}T00:00:00`)
    d.setDate(d.getDate() + 1)
    return d.toISOString().slice(0, 10)
  })()

  /* Déplacer un arrêt d'un cran / Move a stop one position */
  const moveStop = (index: number, delta: number) => {
    const next = [...orderedStops]
    const target = index + delta
    if (target < 0 || target >= next.length) return
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    onReorderStops(tour.id, next.map((s) => s.id))
  }

  /* Rendu cellule / Cell render */
  const cells: Record<string, React.ReactNode> = {
    code: (
      <span className="flex items-center gap-1">
        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{isExpanded ? '▾' : '▸'}</span>
        <span style={{ color: 'var(--color-primary)', fontSize: 11, fontWeight: 400 }}>{tour.code}</span>
        {tour.tour_type && tour.tour_type !== 'LIVRAISON' && (
          <span className="text-[9px] px-1 py-0.5 rounded font-bold" style={{ backgroundColor: '#6366f122', color: '#6366f1' }} title={tour.destination ?? ''}>
            {TOUR_TYPE_LABELS[tour.tour_type]}
          </span>
        )}
        {tour.device_assignment_id ? (
          (tour.status === 'DRAFT' || tour.status === 'VALIDATED') ? (
            <button
              onClick={(e) => { e.stopPropagation(); onUnassignDevice() }}
              className="text-[9px] px-1 py-0.5 rounded font-bold cursor-pointer border-0 transition-all hover:opacity-70"
              style={{ backgroundColor: '#3b82f622', color: '#3b82f6' }}
              title="Cliquer pour desaffecter le telephone"
            >TEL ✕</button>
          ) : (
            <span className="text-[9px] px-1 py-0.5 rounded font-bold" style={{ backgroundColor: '#3b82f622', color: '#3b82f6' }}>TEL</span>
          )
        ) : null}
      </span>
    ),
    vehicle: <span className="truncate" title={vehicleLabel}>{vehicleLabel}</span>,
    driver: <span className="truncate">{tour.driver_name || '—'}</span>,
    departure: <span className="font-mono text-xs">{tour.departure_time}</span>,
    priority: <span className="font-semibold" style={{ color: tour.priority != null ? 'var(--color-primary)' : 'var(--text-muted)' }}>{tour.priority ?? '—'}</span>,
    stops: <>{tour.stops.length}</>,
    eqc: <>{eqc}</>,
    trailer_ready: (
      <span className="font-mono text-xs" style={{ color: tour.trailer_ready_time ? 'var(--text-primary)' : 'var(--text-muted)' }}>
        {displayDateTime(tour.trailer_ready_time)}
      </span>
    ),
    loading_state: (
      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full"
        style={{ backgroundColor: `${loadingState.color}22`, color: loadingState.color }}>
        {loadingState.label}
      </span>
    ),
    delay: <DelayBadge delay={tour.delay_minutes} color={color} t={t} />,
    exit: <span className="font-mono text-xs" style={{ color: tour.barrier_exit_time ? 'var(--text-primary)' : 'var(--text-muted)' }}>{displayDateTime(tour.barrier_exit_time)}</span>,
  }

  return (
    <>
      <tr
        className="border-t cursor-pointer transition-colors"
        style={{
          borderColor: 'var(--border-color)',
          backgroundColor: isExpanded ? 'rgba(249,115,22,0.06)' : undefined,
          /* Code couleur de l'état de préparation (#46) — voir prepColor. */
          borderLeft: `4px solid ${prepColor}`,
        }}
        title={prepLabel}
        onClick={onToggle}
        onMouseEnter={(e) => { if (!isExpanded) e.currentTarget.style.backgroundColor = 'var(--bg-hover)' }}
        onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = isExpanded ? 'rgba(249,115,22,0.06)' : 'transparent' }}
      >
        {visibleCols.map((col) => (
          <td key={col.key} className={`px-3 py-2 whitespace-nowrap ${col.align === 'center' ? 'text-center' : ''}`} style={{ color: 'var(--text-primary)' }}>
            {cells[col.key]}
          </td>
        ))}
      </tr>

      {/* Détail déplié / Expanded detail */}
      {isExpanded && form && (
        <tr style={{ backgroundColor: 'rgba(249,115,22,0.03)' }}>
          <td colSpan={colCount} className="px-3 py-3 whitespace-nowrap">
            {/* Info répartition + livraison / Dispatch + delivery info */}
            {(() => {
              const tourVolumes = volumes.filter((v) => v.tour_id === tour.id)
              const dispatchVol = tourVolumes.find((v) => v.dispatch_date)
              return (
                <div className="flex flex-wrap gap-x-4 gap-y-1 mb-3 text-xs px-1 py-1.5 rounded-lg" style={{ backgroundColor: 'var(--bg-tertiary)' }}>
                  {dispatchVol && (
                    <span style={{ color: 'var(--text-muted)' }}>
                      {t('tourPlanning.dispatchInfo')} <strong style={{ color: 'var(--text-primary)' }}>{formatDate(dispatchVol.dispatch_date)}{dispatchVol.dispatch_time ? ` ${dispatchVol.dispatch_time}` : ''}</strong>
                    </span>
                  )}
                  {tour.delivery_date && (
                    <span style={{ color: 'var(--text-muted)' }}>
                      {t('tourPlanning.deliveryDate')}: <strong style={{ color: 'var(--text-primary)' }}>{formatDate(tour.delivery_date)}</strong>
                    </span>
                  )}
                  <span style={{ color: 'var(--text-muted)' }}>
                    {t('tourPlanning.departureTime')}: <strong style={{ color: 'var(--text-primary)' }}>{tour.departure_time ?? '—'}</strong>
                  </span>
                </div>
              )
            })()}
            {/* Arrêts / Stops */}
            <div className="mb-3 overflow-x-auto">
              <table className="w-full text-xs" style={{ tableLayout: 'auto' }}>
                <thead>
                  <tr>
                    <th className="px-2 py-1 text-left font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>#</th>
                    <th className="px-2 py-1 text-left font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>PDV</th>
                    <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{t('operations.planned')}</th>
                    <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{t('operations.estimated')}</th>
                    <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>EQC</th>
                    <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{t('operations.pickups')}</th>
                    {canModifyStops && !tour.departure_signal_time && (tour.status === 'DRAFT' || tour.status === 'VALIDATED') && (
                      <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}></th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {orderedStops
                    .map((stop, stopIdx) => {
                      const pdv = pdvMap.get(stop.pdv_id)
                      const pickups = [
                        stop.pickup_cardboard && 'C',
                        stop.pickup_containers && 'B',
                        stop.pickup_returns && 'R',
                      ].filter(Boolean).join(' ')
                      const stopDispatch = volumes.find((v) => v.tour_id === tour.id && v.pdv_id === stop.pdv_id && v.dispatch_date)
                      /* Un volume scindé porte un groupe de découpage : l'arrêt ne
                         transporte qu'une part de la commande d'origine (#49). */
                      const stopIsSplit = volumes.some((v) => v.tour_id === tour.id
                        && v.pdv_id === stop.pdv_id && v.split_group_id != null)
                      /* Température de CET arrêt (#71).

                         On cherchait « les volumes du PDV dans cette tournée » :
                         un point de vente livré en sec ET en frais voyait donc
                         ses deux arrêts étiquetés « FRAIS SEC », et on ne savait
                         plus lequel transportait quoi. L'arrêt connaît pourtant
                         son volume d'origine — c'est le même piège que le #84 et
                         que #3/#6 : deviner par point de vente au lieu de lire le
                         volume réellement rattaché.

                         Ordre : le volume de l'arrêt, sinon la classe portée par
                         l'arrêt lui-même, sinon seulement l'ensemble des volumes
                         du point de vente (arrêts anciens, sans volume source). /
                         Temperature of THIS stop: read its own volume instead of
                         guessing from every volume of the PDV. */
                      const stopTemps: TemperatureClass[] = stopTemperatures(stop, tour.id, volumes)

                      return (
                        <tr key={stop.id} className="border-t" style={{ borderColor: 'var(--border-color)' }}>
                          <td className="px-2 py-1 whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{stop.sequence_order}</td>
                          <td className="px-2 py-1 whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                            {stopTemps.map((tc) => (
                              <span
                                key={tc}
                                className="mr-1 inline-block px-1.5 py-0.5 rounded text-[10px] font-bold align-middle"
                                style={{
                                  backgroundColor: `${TEMPERATURE_COLORS[tc]}25`,
                                  color: TEMPERATURE_COLORS[tc],
                                  border: `1px solid ${TEMPERATURE_COLORS[tc]}`,
                                }}
                                title={`Volume ${tc}`}
                              >
                                {tc}
                              </span>
                            ))}
                            {/* Volume scindé (#49) : cet arrêt ne porte qu'une PARTIE
                                du volume d'origine, l'autre est ailleurs. Rien ne le
                                signalait, alors que cela change la lecture des EQC. */}
                            {stopIsSplit && (
                              <span
                                className="mr-1 inline-block px-1.5 py-0.5 rounded text-[10px] font-bold align-middle"
                                style={{ backgroundColor: 'rgba(99,102,241,0.18)', color: '#6366f1' }}
                                title="Volume scindé : cet arrêt ne porte qu'une partie du volume d'origine"
                              >
                                SCINDÉ
                              </span>
                            )}
                            <span className="font-semibold">{pdv?.code ?? ''}</span>
                            <span className="ml-1">{pdv?.name ?? `#${stop.pdv_id}`}</span>
                            {pdv?.city && <span className="ml-1" style={{ color: 'var(--text-muted)' }}>({pdv.city})</span>}
                            {stopDispatch && (
                              <span className="ml-2 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                                {t('tourPlanning.dispatchInfo')} {formatDate(stopDispatch.dispatch_date)}{stopDispatch.dispatch_time ? ` ${stopDispatch.dispatch_time}` : ''}
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-1 text-center font-mono whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{stop.arrival_time ?? '—'}</td>
                          <td className="px-2 py-1 text-center font-mono font-semibold whitespace-nowrap" style={{ color: tour.delay_minutes > 0 ? color : 'var(--text-primary)' }}>
                            {stop.estimated_arrival ?? '—'}
                          </td>
                          {/* EQC corrigeables par le postier (#37) : sur une tournée à un
                              seul PDV, c'était le seul moyen d'ajuster la charge, le PDV
                              étant exclu de la liste d'ajout. */}
                          <td className="px-2 py-1 text-center whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                            {stopsEditable ? (
                              <EditableEqc
                                value={Number(stop.eqp_count)}
                                onSave={(v) => onUpdateStopEqc(tour.id, stop.id, v)}
                              />
                            ) : stop.eqp_count}
                          </td>
                          <td className="px-2 py-1 text-center whitespace-nowrap" style={{ color: pickups ? 'var(--color-primary)' : 'var(--text-muted)' }}>
                            {pickups || '—'}
                          </td>
                          {stopsEditable && (
                            <td className="px-2 py-1 text-center whitespace-nowrap">
                              {/* Ordre de livraison modifiable (#37) : il ne l'était pas
                                  une fois un PDV ajouté. */}
                              {orderedStops.length > 1 && (
                                <>
                                  <button
                                    className="text-[10px] px-1 py-0.5 rounded border mr-1 transition-all hover:opacity-80 disabled:opacity-25"
                                    style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
                                    disabled={stopIdx === 0}
                                    title="Monter dans l'ordre de livraison"
                                    onClick={(e) => { e.stopPropagation(); moveStop(stopIdx, -1) }}
                                  >
                                    ↑
                                  </button>
                                  <button
                                    className="text-[10px] px-1 py-0.5 rounded border mr-2 transition-all hover:opacity-80 disabled:opacity-25"
                                    style={{ borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
                                    disabled={stopIdx === orderedStops.length - 1}
                                    title="Descendre dans l'ordre de livraison"
                                    onClick={(e) => { e.stopPropagation(); moveStop(stopIdx, 1) }}
                                  >
                                    ↓
                                  </button>
                                </>
                              )}
                              {/* Reste à quai (#68) : ce qui n'a pas pu être chargé
                                  repart dans les volumes disponibles. */}
                              {Number(stop.eqp_count) > 0 && (
                                <button
                                  className="text-[10px] px-1.5 py-0.5 rounded border font-semibold mr-1 transition-all hover:opacity-80"
                                  style={{ borderColor: 'var(--color-warning)', color: 'var(--color-warning)' }}
                                  title="Déclarer des EQC restés à quai — ils redeviennent planifiables"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setRaqStop({ id: stop.id, pdvCode: pdv?.code ?? '', max: Number(stop.eqp_count) })
                                  }}
                                >
                                  RAQ
                                </button>
                              )}
                              {tour.stops.length > 1 && (
                                <button
                                  className="text-[10px] px-1.5 py-0.5 rounded border font-semibold transition-all hover:opacity-80"
                                  style={{ borderColor: 'var(--color-danger)', color: 'var(--color-danger)' }}
                                  onClick={(e) => { e.stopPropagation(); onRemoveStop(tour.id, stop.id, pdv?.code ?? '', stopTemps) }}
                                >
                                  Retirer
                                </button>
                              )}
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  <tr className="border-t" style={{ borderColor: 'var(--border-color)' }}>
                    <td className="px-2 py-1 whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>&#8617;</td>
                    <td className="px-2 py-1 font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{t('tourPlanning.returnBase')}</td>
                    <td className="px-2 py-1 text-center font-mono whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{tour.return_time ?? '—'}</td>
                    <td className="px-2 py-1 text-center font-mono font-semibold whitespace-nowrap" style={{ color: tour.delay_minutes > 0 ? color : 'var(--text-primary)' }}>
                      {tour.estimated_return ?? '—'}
                    </td>
                    <td /><td />
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Saisie du reste à quai (#68) / RAQ entry */}
            {raqStop && (
              <RaqInline
                pdvCode={raqStop.pdvCode}
                max={raqStop.max}
                defaultDate={defaultRaqDate}
                onCancel={() => setRaqStop(null)}
                onConfirm={(eqp, date) => { onDeclareRaq(tour.id, raqStop.id, eqp, date); setRaqStop(null) }}
              />
            )}

            {/* Ajouter un PDV / supprimer la tournée / Add PDV, delete tour */}
            <div className="flex items-center gap-2">
              {stopsEditable && (
                <AddStopInline
                  pdvs={pdvs}
                  tourStopPdvIds={new Set(tour.stops.map((s) => s.pdv_id))}
                  availableEqcByPdv={availableEqcByPdv}
                  onAdd={(pdvId, eqpCount) => onAddStop(tour.id, pdvId, eqpCount)}
                />
              )}
              {/* #115 : le top départ = papiers faits, pas camion parti. Le
                  chauffeur se change jusqu'à la sortie de barrière. */}
              {canReassign && !tour.barrier_exit_time && !['IN_PROGRESS', 'RETURNING', 'COMPLETED'].includes(tour.status) && tour.departure_time && (
                <ReassignInline tour={tour} onDone={onRefresh} />
              )}
              {/* Supprimer la tournée (#37) : sans ce bouton, retirer les PDV un
                  par un butait sur le dernier et les volumes restaient bloqués. */}
              {canDeleteTour && !tour.departure_signal_time && (
                <button
                  className="text-[10px] px-2 py-1 rounded border font-semibold transition-all hover:opacity-80 mb-2"
                  style={{ borderColor: 'var(--color-danger)', color: 'var(--color-danger)' }}
                  title="Supprime la tournée et rend ses volumes à la planification"
                  onClick={(e) => { e.stopPropagation(); onDeleteTour(tour.id, tour.code, tour.stops.length) }}
                >
                  Supprimer la tournée
                </button>
              )}
            </div>

            {/* Ligne 1 — Prépa semi / Trailer preparation */}
            <div className="grid gap-2 mb-2" style={{ gridTemplateColumns: '2fr 2fr 0.8fr 1fr 1fr' }}>
              {/* Dispo ZUR (#45, #46) : jalon distinct de la mise à disposition
                  de la semi. Le ZUR est un circuit de préparation à part, qui
                  peut arriver à quai avant, après ou en même temps que la
                  préparation classique — c'est ce que le code couleur de la
                  ligne distingue, et il se lisait jusqu'ici sur la semi. */}
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: '#8b5cf6' }}>Dispo ZUR</label>
                <div className="flex gap-1">
                  <input type="datetime-local" value={form.zur_ready_time} onChange={(e) => onFormChange('zur_ready_time', e.target.value)}
                    className="flex-1 min-w-0 px-1.5 py-1.5 rounded border text-xs"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: '#8b5cf6', color: 'var(--text-primary)' }}
                    title="Heure à laquelle le ZUR est disponible à quai — commande la couleur de la ligne"
                    onClick={(e) => e.stopPropagation()} />
                  <button onClick={(e) => { e.stopPropagation(); onSetNow('zur_ready_time') }}
                    className="px-1.5 rounded text-xs font-bold shrink-0" style={{ backgroundColor: 'var(--bg-tertiary)', color: '#8b5cf6' }} title="Maintenant">&#9201;</button>
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Dispo semi</label>
                <div className="flex gap-1">
                  <input type="datetime-local" value={form.trailer_ready_time} onChange={(e) => onFormChange('trailer_ready_time', e.target.value)}
                    className="flex-1 min-w-0 px-1.5 py-1.5 rounded border text-xs"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                    onClick={(e) => e.stopPropagation()} />
                  <button onClick={(e) => { e.stopPropagation(); onSetNow('trailer_ready_time') }}
                    className="px-1.5 rounded text-xs font-bold shrink-0" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--color-primary)' }} title="Maintenant">&#9201;</button>
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: '#3b82f6' }}>T° dispo</label>
                <input type="number" step="0.1" value={form.trailer_ready_temp} onChange={(e) => onFormChange('trailer_ready_temp', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: '#3b82f6', color: 'var(--text-primary)' }}
                  placeholder="°C" onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>N° semi</label>
                <input type="text" value={form.trailer_number} onChange={(e) => onFormChange('trailer_number', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                {/* Code Infolog du contrat (#61) : le postier l'a sous les yeux au
                    moment d'encoder, à côté du numéro de semi. Il vient du contrat,
                    il n'est donc pas saisissable ici. /
                    Contract's Infolog code, shown next to the trailer number. */}
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Code Infolog</label>
                <input type="text" value={contract?.vehicle_code ?? ''} readOnly
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-tertiary)', borderColor: 'var(--border-color)', color: 'var(--text-secondary)' }}
                  title="Code Infolog du véhicule, repris du contrat transporteur"
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Porte quai</label>
                <input type="text" value={form.dock_door_number} onChange={(e) => onFormChange('dock_door_number', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  onClick={(e) => e.stopPropagation()} />
              </div>
            </div>

            {/* Ligne 2 — Chargement / Loading */}
            <div className="grid gap-2 mb-2" style={{ gridTemplateColumns: '1fr 1.5fr 2fr 0.8fr 0.8fr' }}>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Code charg.</label>
                <input type="text" value={form.loader_code} onChange={(e) => onFormChange('loader_code', e.target.value)}
                  onBlur={(e) => onLoaderLookup(e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Chargeur</label>
                <input type="text" value={form.loader_name} readOnly
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-tertiary)', borderColor: 'var(--border-color)', color: 'var(--text-muted)' }}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>{t('operations.loadingEnd')}</label>
                <div className="flex gap-1">
                  <input type="datetime-local" value={form.loading_end_time} onChange={(e) => onFormChange('loading_end_time', e.target.value)}
                    className="flex-1 min-w-0 px-1.5 py-1.5 rounded border text-xs"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                    onClick={(e) => e.stopPropagation()} />
                  <button onClick={(e) => { e.stopPropagation(); onSetNow('loading_end_time') }}
                    className="px-1.5 rounded text-xs font-bold shrink-0" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--color-primary)' }} title="Maintenant">&#9201;</button>
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: '#3b82f6' }}>T° fin charg.</label>
                <input type="number" step="0.1" value={form.loading_end_temp} onChange={(e) => onFormChange('loading_end_temp', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: '#3b82f6', color: 'var(--text-primary)' }}
                  placeholder="°C" onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                {/* EQC réellement chargés (#47). Le champ était en lecture seule,
                    alimenté par le seul import WMS : quand le chargement ne
                    correspondait pas, le postier n'avait aucun moyen de corriger.
                    L'import continue de le pré-remplir, la saisie prime ensuite. /
                    Final loaded EQC: was read-only and WMS-fed only. */}
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>EQC chargés</label>
                <input
                  type="number" min={0} step={0.5}
                  value={form.eqp_loaded}
                  onChange={(e) => onFormChange('eqp_loaded', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  title="Nombre d'EQC réellement chargés — pré-rempli par l'import WMS, corrigeable. Les décimales sont acceptées (demi-EQC)."
                  onClick={(e) => e.stopPropagation()} />
              </div>
            </div>

            {/* Ligne 3 — Départ / Departure */}
            <div className="grid gap-2 mb-3" style={{ gridTemplateColumns: '1.2fr 2fr 0.8fr 2fr 1.5fr' }}>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>{t('operations.driverName')}</label>
                <input type="text" value={form.driver_name} onChange={(e) => onFormChange('driver_name', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>{t('operations.driverArrival')}</label>
                <div className="flex gap-1">
                  <input type="datetime-local" value={form.driver_arrival_time} onChange={(e) => onFormChange('driver_arrival_time', e.target.value)}
                    className="flex-1 min-w-0 px-1.5 py-1.5 rounded border text-xs"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                    onClick={(e) => e.stopPropagation()} />
                  <button onClick={(e) => { e.stopPropagation(); onSetNow('driver_arrival_time') }}
                    className="px-1.5 rounded text-xs font-bold shrink-0" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--color-primary)' }} title="Maintenant">&#9201;</button>
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Poids</label>
                <input type="number" step="0.01" min="0" value={form.total_weight_kg} onChange={(e) => onFormChange('total_weight_kg', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  placeholder="kg" onClick={(e) => e.stopPropagation()} />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>Top départ</label>
                <div className="flex gap-1">
                  <input type="datetime-local" value={form.departure_signal_time} onChange={(e) => onFormChange('departure_signal_time', e.target.value)}
                    className="flex-1 min-w-0 px-1.5 py-1.5 rounded border text-xs"
                    style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                    onClick={(e) => e.stopPropagation()} />
                  <button onClick={(e) => { e.stopPropagation(); onSetNow('departure_signal_time') }}
                    className="px-1.5 rounded text-xs font-bold shrink-0" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--color-primary)' }} title="Maintenant">&#9201;</button>
                </div>
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>{t('operations.remarks')}</label>
                <input type="text" value={form.remarks} onChange={(e) => onFormChange('remarks', e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                  style={{ backgroundColor: 'var(--bg-primary)', borderColor: 'var(--border-color)', color: 'var(--text-primary)' }}
                  onClick={(e) => e.stopPropagation()} />
              </div>
            </div>

            {/* Remorque propre (mode propre ou mixte) / Own trailer (own or mixed mode) */}
            {(() => {
              // Mode propre = tractor_id set, pas de contract_id
              // Mode mixte = contract_id set, pas de vehicle_id initialement
              // Dans les deux cas le postier doit pouvoir assigner la remorque
              const isPropre = !!tour.tractor_id && !tour.contract_id
              const isMixte = !!tour.contract_id && !tour.vehicle_id
              const needsTrailer = isPropre || isMixte
              if (!needsTrailer || fleetVehicles.length === 0) return null
              const trailers = fleetVehicles.filter((v) =>
                v.fleet_vehicle_type === 'SEMI_REMORQUE' || v.fleet_vehicle_type === 'REMORQUE'
              )
              return (
                <div className="grid gap-2 mb-3" style={{ gridTemplateColumns: '1fr 1fr' }}>
                  <div className="min-w-0">
                    <label className="block text-xs font-semibold mb-1" style={{ color: '#3b82f6' }}>
                      Remorque {isPropre ? '(propre)' : '(mixte)'}
                    </label>
                    <select value={form.vehicle_id} onChange={(e) => onFormChange('vehicle_id', e.target.value)}
                      className="w-full min-w-0 px-1.5 py-1.5 rounded border text-xs"
                      style={{ backgroundColor: 'var(--bg-primary)', borderColor: '#3b82f6', color: 'var(--text-primary)' }}
                      onClick={(e) => e.stopPropagation()}>
                      <option value="">— Choisir une remorque —</option>
                      {trailers.map((v) => (
                        <option key={v.id} value={v.id}>{v.code} — {v.name || v.license_plate || ''}</option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-0 flex items-end">
                    <span className="text-[10px] px-2 py-1.5 rounded" style={{ backgroundColor: isPropre ? '#8b5cf620' : '#f59e0b20', color: isPropre ? '#8b5cf6' : '#f59e0b' }}>
                      {isPropre ? 'Mode Propre — tracteur + chauffeur assignés' : 'Mode Mixte — tracteur presté'}
                    </span>
                  </div>
                </div>
              )
            })()}

            {/* Actions */}
            <div className="flex gap-2 justify-end">
              {tour.device_assignment_id ? (
                <>
                  <button onClick={(e) => { e.stopPropagation(); onAssignDevice() }}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:opacity-80"
                    style={{ borderColor: '#22c55e', color: '#22c55e', backgroundColor: '#22c55e11' }}>Affecte</button>
                  {(tour.status === 'DRAFT' || tour.status === 'VALIDATED') && (
                    <button onClick={(e) => { e.stopPropagation(); onUnassignDevice() }}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:opacity-80"
                      style={{ borderColor: 'var(--color-danger)', color: 'var(--color-danger)' }}>Desaffecter</button>
                  )}
                </>
              ) : (
                <button onClick={(e) => { e.stopPropagation(); onAssignDevice() }}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:opacity-80"
                  style={{ borderColor: '#3b82f6', color: '#3b82f6' }}>Affecter tel.</button>
              )}
              <button onClick={(e) => { e.stopPropagation(); onRouteSheet() }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:opacity-80"
                style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}>{t('operations.driverRoute')}</button>
              <button onClick={(e) => { e.stopPropagation(); onWaybill() }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:opacity-80"
                style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}>{t('operations.waybill')}</button>
              {/* CMR sur formulaire pre-imprime (#50) : texte seul, sans cadres */}
              <button onClick={(e) => { e.stopPropagation(); onCmrOverlay() }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:opacity-80"
                title="Imprimer uniquement le texte, pour un formulaire CMR pré-imprimé (FEBETRA)"
                style={{ borderColor: '#8b5cf6', color: '#8b5cf6' }}>CMR pré-imprimé</button>
              <button onClick={(e) => { e.stopPropagation(); onSave() }} disabled={saving}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold transition-all hover:opacity-80"
                style={{ backgroundColor: 'var(--color-primary)', color: '#fff', opacity: saving ? 0.5 : 1 }}>{saving ? '...' : t('common.save')}</button>
            </div>

            {/* Manifeste WMS / WMS Manifest */}
            <ManifestSection tourId={tour.id} wmsTourCode={tour.wms_tour_code} stops={tour.stops} pdvMap={pdvMap} onImported={(eqcLoaded, eqcByPdv) => { onFormChange('eqp_loaded', String(eqcLoaded)); onPatchStopsEqc(eqcByPdv) }} />
          </td>
        </tr>
      )}
    </>
  )
}

/* ─── Section Manifeste WMS / WMS Manifest section ─── */

interface ManifestSummaryRow {
  pdv_code: string
  eqc_announced: number
  eqc_loaded: number
  supports_total: number
  supports_scanned: number
  lines: ManifestLine[]
}

function ManifestSection({ tourId, wmsTourCode, stops, pdvMap, onImported }: {
  tourId: number; wmsTourCode?: string; stops: Tour['stops']; pdvMap: Map<number, PDV>; onImported: (eqcLoaded: number, eqcByPdv: Record<string, number>) => void
}) {
  const [manifest, setManifest] = useState<ManifestLine[]>([])
  const [importing, setImporting] = useState(false)
  const [importMsg, setImportMsg] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [expandedPdv, setExpandedPdv] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const loadManifest = useCallback(async () => {
    try {
      const res = await api.get<ManifestLine[]>(`/tours/${tourId}/manifest`)
      setManifest(res.data)
      setLoaded(true)
    } catch { /* no manifest */ setLoaded(true) }
  }, [tourId])

  useEffect(() => { loadManifest() }, [loadManifest])

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    setImportMsg('')
    try {
      const fd = new FormData()
      fd.append('file', file)
      const res = await api.post<ManifestImportResult>(`/imports/manifest/${tourId}`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
      const d = res.data
      setImportMsg(`${d.created} supports importes${d.skipped ? `, ${d.skipped} ignores (hors tour)` : ''} — ${d.total_rows} lignes${d.errors.length ? ` — ${d.errors.length} erreurs` : ''}`)
      // Recharger manifeste / Reload manifest
      const freshManifest = (await api.get<ManifestLine[]>(`/tours/${tourId}/manifest`)).data
      setManifest(freshManifest)
      // Construire EQC par PDV (arrondi) / Build EQC per PDV (rounded)
      const eqcByPdv: Record<string, number> = {}
      for (const ml of freshManifest) {
        const code = ml.pdv_code.trim()
        eqcByPdv[code] = Math.round((eqcByPdv[code] ?? 0) + ml.eqc)
      }
      const totalEqc = Object.values(eqcByPdv).reduce((s, v) => s + v, 0)
      onImported(totalEqc, eqcByPdv)
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { detail?: string } } })?.response?.data?.detail ?? 'Erreur import'
      setImportMsg(msg)
    } finally {
      setImporting(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  // Construire le tableau comparaison par PDV / Build comparison table per PDV
  const summaryRows = useMemo<ManifestSummaryRow[]>(() => {
    if (!manifest.length) return []

    const announcedMap = new Map<string, number>()
    for (const stop of stops) {
      const pdv = pdvMap.get(stop.pdv_id)
      if (pdv) {
        const code = pdv.code.trim()
        announcedMap.set(code, (announcedMap.get(code) ?? 0) + stop.eqp_count)
      }
    }

    const grouped = new Map<string, ManifestLine[]>()
    for (const ml of manifest) {
      const code = ml.pdv_code.trim()
      const arr = grouped.get(code) ?? []
      arr.push(ml)
      grouped.set(code, arr)
    }

    const rows: ManifestSummaryRow[] = []
    const allCodes = new Set([...announcedMap.keys(), ...grouped.keys()])
    for (const code of [...allCodes].sort()) {
      const lines = grouped.get(code) ?? []
      rows.push({
        pdv_code: code,
        eqc_announced: announcedMap.get(code) ?? 0,
        eqc_loaded: lines.reduce((s, l) => s + l.eqc, 0),
        supports_total: lines.length,
        supports_scanned: lines.filter((l) => l.scanned).length,
        lines,
      })
    }
    return rows
  }, [manifest, stops, pdvMap])

  if (!loaded) return null

  return (
    <div className="mt-3 pt-3 border-t" style={{ borderColor: 'var(--border-color)' }}>
      <div className="flex items-center gap-3 mb-2">
        <span className="text-xs font-bold" style={{ color: 'var(--text-primary)' }}>Manifeste WMS</span>
        {wmsTourCode && (
          <span className="text-xs px-1.5 py-0.5 rounded font-mono font-semibold" style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--color-primary)' }}>
            WMS {wmsTourCode}
          </span>
        )}
        <label
          className="px-3 py-1 rounded-lg text-xs font-semibold border cursor-pointer transition-all hover:opacity-80"
          style={{ borderColor: 'var(--color-primary)', color: 'var(--color-primary)' }}
          onClick={(e) => e.stopPropagation()}
        >
          {importing ? '...' : manifest.length ? 'Reimporter .xls' : 'Importer .xls'}
          <input ref={fileRef} type="file" accept=".xls" className="hidden" onChange={handleImport} onClick={(e) => e.stopPropagation()} />
        </label>
        {importMsg && <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{importMsg}</span>}
        {manifest.length > 0 && (
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {manifest.length} supports — {manifest.filter((m) => m.scanned).length} scannes
          </span>
        )}
      </div>

      {summaryRows.length > 0 && (
        <table className="w-full text-xs mb-1" style={{ tableLayout: 'auto' }}>
          <thead>
            <tr>
              <th className="px-2 py-1 text-left font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>PDV</th>
              <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>EQC annonce</th>
              <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>EQC charge</th>
              <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>Supports</th>
              <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>Scannes</th>
              <th className="px-2 py-1 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>Statut</th>
            </tr>
          </thead>
          <tbody>
            {summaryRows.map((row) => {
              const noManifest = row.supports_total === 0 && row.eqc_announced > 0
              const allScanned = row.supports_total > 0 && row.supports_scanned === row.supports_total
              const someScanned = row.supports_scanned > 0 && row.supports_scanned < row.supports_total
              const statusColor = noManifest ? '#ef4444' : allScanned ? '#22c55e' : someScanned ? '#f59e0b' : '#3b82f6'
              const statusLabel = noManifest ? 'Manquant' : allScanned ? 'Livre' : someScanned ? 'En cours' : 'Charge'
              const isOpen = expandedPdv === row.pdv_code
              return (
                <Fragment key={row.pdv_code}>
                  <tr
                    className="border-t cursor-pointer transition-colors hover:opacity-80"
                    style={{ borderColor: 'var(--border-color)' }}
                    onClick={(e) => { e.stopPropagation(); setExpandedPdv(isOpen ? null : row.pdv_code) }}
                  >
                    <td className="px-2 py-1 font-semibold whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                      <span className="text-[10px] mr-1" style={{ color: 'var(--text-muted)' }}>{isOpen ? '▾' : '▸'}</span>
                      {row.pdv_code}
                    </td>
                    <td className="px-2 py-1 text-center whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>{row.eqc_announced}</td>
                    <td className="px-2 py-1 text-center whitespace-nowrap" style={{ color: Math.abs(row.eqc_announced - row.eqc_loaded) < 0.01 ? 'var(--text-primary)' : '#f59e0b' }}>{row.eqc_loaded.toFixed(2)}</td>
                    <td className="px-2 py-1 text-center whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>{row.supports_total}</td>
                    <td className="px-2 py-1 text-center whitespace-nowrap" style={{ color: row.supports_scanned === row.supports_total && row.supports_total > 0 ? '#22c55e' : 'var(--text-muted)' }}>
                      {row.supports_scanned}/{row.supports_total}
                    </td>
                    <td className="px-2 py-1 text-center whitespace-nowrap">
                      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold" style={{ backgroundColor: `${statusColor}18`, color: statusColor }}>
                        {statusLabel}
                      </span>
                    </td>
                  </tr>
                  {isOpen && row.lines.length > 0 && (
                    <tr>
                      <td colSpan={6} className="px-2 py-1 whitespace-nowrap" style={{ backgroundColor: 'var(--bg-tertiary)' }}>
                        <table className="w-full text-[11px]">
                          <thead>
                            <tr>
                              <th className="px-2 py-0.5 text-left font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>N° Support</th>
                              <th className="px-2 py-0.5 text-left font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>Libelle</th>
                              <th className="px-2 py-0.5 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>EQC</th>
                              <th className="px-2 py-0.5 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>Colis</th>
                              <th className="px-2 py-0.5 text-center font-semibold whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>Scan</th>
                            </tr>
                          </thead>
                          <tbody>
                            {row.lines.map((line) => (
                              <tr key={line.id} className="border-t" style={{ borderColor: 'var(--border-color)' }}>
                                <td className="px-2 py-0.5 font-mono whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>{line.support_number}</td>
                                <td className="px-2 py-0.5 whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{line.support_label || '—'}</td>
                                <td className="px-2 py-0.5 text-center whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>{line.eqc}</td>
                                <td className="px-2 py-0.5 text-center whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>{line.nb_colis}</td>
                                <td className="px-2 py-0.5 text-center whitespace-nowrap">
                                  {line.scanned
                                    ? <span style={{ color: '#22c55e' }}>&#10003;</span>
                                    : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      )}
    </div>
  )
}

/* ─── Badge retard / Delay badge ─── */

function DelayBadge({ delay, color, t }: { delay: number; color: string; t: (k: string) => string }) {
  if (delay <= 0) {
    return <span className="text-xs px-1.5 py-0.5 rounded-full font-semibold" style={{ color: '#22c55e' }}>{t('operations.onTime')}</span>
  }
  return <span className="text-xs px-1.5 py-0.5 rounded-full font-bold" style={{ backgroundColor: `${color}18`, color }}>+{delay}&#8242;</span>
}
