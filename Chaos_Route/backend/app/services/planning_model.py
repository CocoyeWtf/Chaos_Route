"""Modèle commun de planification (optimiseur v2 + évaluateur) /
Shared planning model (v2 optimizer + plan evaluator).

Un seul endroit décrit « la réalité » : charges à livrer, heure à laquelle
elles sont prêtes, échéances du cahier des charges, fenêtres et consignes des
PDV, moyens disponibles et leur coût. L'optimiseur s'en sert pour CONSTRUIRE
un plan, l'évaluateur pour NOTER n'importe quel plan — celui de l'outil comme
celui des RCAM. C'est ce qui rend la comparaison honnête : mêmes distances,
mêmes temps, mêmes coûts, mêmes règles.

Temps : minutes absolues depuis le jour B (date de répartition) à 00:00.

Cahier des charges (Dominic, 10/12) : commande le jour A, livrée au plus tard
le jour C avant 06:00 (PDV avec SAS) ou 09:00 (sans SAS). Cycle normal : prép
en B, livraison au plus tard en C = A + n, par température (`PlannerParams.cdc`).
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field, asdict
from datetime import date as _date, timedelta

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.base_driver import BaseDriver, DriverStatus
from app.models.base_logistics import BaseLogistics
from app.models.contract import Contract, effective_trailer_supply, effective_vacation, TrailerSupply
from app.models.contract_schedule import ContractSchedule
from app.models.distance_matrix import DistanceMatrix
from app.models.km_tax import KmTax
from app.models.parameter import Parameter
from app.models.pdv import PDV
from app.models.pdv_consigne import ConsigneKind, PdvConsigne, consigne_applies
from app.utils.fuel_pricing import load_fuel_unit_prices, price_for_contract

log = logging.getLogger(__name__)

DEFAULT_CAPACITY_EQP = 54
DEFAULT_DISTANCE_KM = 50.0   # même repli que l'aide à la décision historique
AVERAGE_SPEED_KMH = 60
TEMPS = ("SEC", "FRAIS", "GEL")
MULTI_TEMP_TYPES = {"BI_TEMP", "TRI_TEMP"}


# ── Paramètres / Parameters ──────────────────────────────────────────────

@dataclass
class PlannerParams:
    """Réglages de l'optimiseur v2. Stockés dans `parameters` sous la clé
    `shadow.<nom>` ; modifiables depuis l'écran Shadow. / v2 optimizer knobs."""
    # Cahier des charges PAR TEMPÉRATURE (Dominic, 10/12) : commande le jour A
    # (date de répartition), livraison au plus tard le jour C = A + n avant
    # l'heure limite (PDV avec SAS / sans SAS). Ce n'est pas un coût : c'est une
    # règle, mesurée par le KPI de ponctualité PDV.
    deadline_day_offset_sec: int = 2
    sas_deadline_sec: str = "06:00"
    non_sas_deadline_sec: str = "09:00"
    deadline_day_offset_frais: int = 2
    sas_deadline_frais: str = "06:00"
    non_sas_deadline_frais: str = "09:00"
    deadline_day_offset_gel: int = 2
    sas_deadline_gel: str = "06:00"
    non_sas_deadline_gel: str = "09:00"
    # ── Réglages PAR BASE (clé shadow.base.<id>.<nom>, sinon valeur commune) ──
    # Début de préparation : jour A + n à HH:MM (1 = jour B ; 0 = avance de phase)
    prep_start_day_offset: int = 1
    prep_start_time: str = "05:00"
    # Délai minimal entre l'arrivée des volumes (heure de répartition) et leur disponibilité
    release_offset_minutes: int = 0
    # Chargement à la base avant chaque rotation (Dominic, 10/12) : mise à quai
    # 15 min + chargement à 30 palettes (EQC) par heure.
    base_dock_minutes: int = 15
    loading_eqc_per_hour: float = 30.0
    # Semi : la remorque est chargée à quai pendant que le chauffeur roule ; il
    # n'attache qu'une remorque prête (seule la mise à quai compte dans sa
    # journée). Porteur : le chargement se fait camion présent.
    semi_preloaded: bool = True
    default_dock_minutes: int = 15
    default_unload_per_eqp_minutes: float = 2.0
    # Réglementation (temps de travail) : rotations, durée d'une tournée, journée
    max_trips: int = 3                    # l'amplitude et le plan décident : souvent 1-2, parfois 3
    max_trip_minutes: int = 600           # règle des 10 h de l'ordonnancement
    normal_work_minutes: int = 540        # au-delà : heures supplémentaires
    max_amplitude_minutes: int = 780      # amplitude légale maximale (13 h)
    # Coûts
    overtime_cost_per_hour: float = 45.0
    # Objectif : cost (coût minimum) | vehicles (moins de moyens) | punctuality (au plus tôt)
    # Les « poids » ne sont pas des pénalités facturées : ils orientent le calcul.
    objective: str = "cost"
    vehicle_penalty: float = 2000.0       # poids par moyen supplémentaire (objectif « vehicles »)
    early_cost_per_hour: float = 30.0     # poids par heure après le plus tôt possible (« au plus tôt »)
    # Parc propre (chauffeurs base) : désactivé tant que ses coûts ne sont pas validés
    include_own_fleet: bool = False
    own_cost_per_km: float = 0.9
    own_driver_cost_per_hour: float = 35.0
    own_capacity_eqp: int = 54
    # Résolution
    time_limit_seconds: int = 30
    # Tolérance du respect du plan de tour (KPI), en minutes
    plan_tolerance_minutes: int = 30

    # Retard au cahier des charges : PAS une pénalité (Dominic : « chez nous il
    # n'y a pas de pénalité »). Le calcul le traite comme une règle quasi stricte
    # (poids interne très élevé) ; s'il est vraiment impossible, la livraison est
    # signalée en retard dans le KPI, jusqu'à late_tolerance_minutes, sinon non
    # livrable. / Lateness is a rule, not a cost: huge internal weight.
    late_cost_per_minute = 1000.0
    late_tolerance_minutes = 240

    def to_dict(self) -> dict:
        return asdict(self)

    def cdc(self, temp: str) -> tuple[int, str, str]:
        """(jour C = A + n, heure limite avec SAS, sans SAS) pour une température."""
        t = (temp or "SEC").lower()
        if t not in ("sec", "frais", "gel"):
            t = "sec"
        return (getattr(self, f"deadline_day_offset_{t}"), getattr(self, f"sas_deadline_{t}"),
                getattr(self, f"non_sas_deadline_{t}"))

    @property
    def max_deadline_offset(self) -> int:
        return max(self.deadline_day_offset_sec, self.deadline_day_offset_frais, self.deadline_day_offset_gel)

    def driver_prep(self, r: "Resource", eqp: float) -> int:
        """Minutes du chauffeur à la base avant le départ / Driver time before departure."""
        if self.semi_preloaded and r.vehicle_type in (None, "SEMI", "SEMI_COURTE"):
            return int(self.base_dock_minutes)
        return self.loading_time(eqp)

    def loading_time(self, eqp: float) -> int:
        """Minutes passées à quai à la base pour charger `eqp` EQC."""
        rate = self.loading_eqc_per_hour or 30.0
        return int(round(self.base_dock_minutes + float(eqp) * 60.0 / rate))


PARAM_PREFIX = "shadow."


def _coerce(value: str, default):
    if isinstance(default, bool):
        return str(value).strip().lower() in ("1", "true", "oui", "yes", "vrai")
    if isinstance(default, int):
        return int(float(value))
    if isinstance(default, float):
        return float(value)
    return str(value)


BASE_KEYS = ("prep_start_day_offset", "prep_start_time", "release_offset_minutes",
             "base_dock_minutes", "loading_eqc_per_hour", "semi_preloaded")
BASE_PREFIX = f"{PARAM_PREFIX}base."
FIELDS = PlannerParams.__dataclass_fields__


async def load_params(db: AsyncSession, overrides: dict | None = None, base_id: int | None = None) -> PlannerParams:
    """Paramètres enregistrés (clé `shadow.*`), puis ceux de la base
    (`shadow.base.<id>.*`), puis surcharges ponctuelles."""
    p = PlannerParams()
    rows = (await db.execute(select(Parameter).where(Parameter.key.like(f"{PARAM_PREFIX}%")))).scalars().all()
    scoped = []
    for r in rows:
        name = r.key[len(PARAM_PREFIX):]
        if name.startswith("base."):
            scoped.append(r)
            continue
        if name in FIELDS:
            try:
                setattr(p, name, _coerce(r.value, getattr(PlannerParams, name)))
            except (TypeError, ValueError):
                log.warning("Paramètre shadow illisible : %s=%s", r.key, r.value)
    if base_id is not None:
        for r in scoped:
            parts = r.key[len(PARAM_PREFIX):].split(".", 2)
            if len(parts) == 3 and parts[1] == str(base_id) and parts[2] in BASE_KEYS:
                try:
                    setattr(p, parts[2], _coerce(r.value, getattr(PlannerParams, parts[2])))
                except (TypeError, ValueError):
                    log.warning("Paramètre shadow illisible : %s=%s", r.key, r.value)
    for name, value in (overrides or {}).items():
        if name in FIELDS and value is not None:
            setattr(p, name, _coerce(value, getattr(PlannerParams, name)))
    return p


async def _upsert(db: AsyncSession, key: str, name: str, value) -> None:
    default = getattr(PlannerParams, name)
    v = _coerce(value, default)
    row = (await db.execute(select(Parameter).where(Parameter.key == key))).scalar_one_or_none()
    vtype = ("bool" if isinstance(default, bool) else "int" if isinstance(default, int)
             else "float" if isinstance(default, float) else "string")
    if row:
        row.value = str(v)
    else:
        db.add(Parameter(key=key, value=str(v), value_type=vtype))


async def save_params(db: AsyncSession, values: dict, base_values: dict | None = None) -> PlannerParams:
    """values : réglages communs ; base_values : {base_id: {nom: valeur}} (vide = revenir au commun)."""
    for name, value in (values or {}).items():
        if name in FIELDS:
            await _upsert(db, f"{PARAM_PREFIX}{name}", name, value)
    for bid, vals in (base_values or {}).items():
        for name, value in (vals or {}).items():
            if name not in BASE_KEYS:
                continue
            key = f"{BASE_PREFIX}{int(bid)}.{name}"
            if value is None or value == "":
                row = (await db.execute(select(Parameter).where(Parameter.key == key))).scalar_one_or_none()
                if row:
                    await db.delete(row)
            else:
                await _upsert(db, key, name, value)
    await db.flush()
    return await load_params(db)


async def base_overrides(db: AsyncSession) -> dict[int, dict]:
    """Réglages propres à chaque base / Per-base overrides."""
    out: dict[int, dict] = {}
    rows = (await db.execute(select(Parameter).where(Parameter.key.like(f"{BASE_PREFIX}%")))).scalars().all()
    for r in rows:
        parts = r.key[len(PARAM_PREFIX):].split(".", 2)
        if len(parts) == 3 and parts[1].isdigit() and parts[2] in BASE_KEYS:
            out.setdefault(int(parts[1]), {})[parts[2]] = _coerce(r.value, getattr(PlannerParams, parts[2]))
    return out


# ── Temps / Time helpers ─────────────────────────────────────────────────

def hm(t: str | None) -> int | None:
    if not t:
        return None
    try:
        h, m = t.strip()[:5].split(":")
        return int(h) * 60 + int(m)
    except (ValueError, AttributeError):
        return None


def day_offset(base_day: str, day: str) -> int:
    return (_date.fromisoformat(day) - _date.fromisoformat(base_day)).days * 1440


def shift_day(day: str, n: int) -> str:
    return (_date.fromisoformat(day) + timedelta(days=n)).isoformat()


def abs_to_label(base_day: str, minutes: int | None) -> str | None:
    """Minutes absolues -> « 2026-12-11 05:40 »."""
    if minutes is None:
        return None
    d = shift_day(base_day, minutes // 1440)
    m = minutes % 1440
    return f"{d} {m // 60:02d}:{m % 60:02d}"


# ── Charges et moyens / Loads and resources ──────────────────────────────

@dataclass
class Load:
    key: str
    pdv_id: int
    temp: str
    eqp: float
    release: int                  # minutes absolues : marchandise prête
    volume_ids: list[int] = field(default_factory=list)
    # (volume_id, EQC) : pour rattacher les volumes si le plan est validé
    volumes: list[tuple[int, float]] = field(default_factory=list)
    service: int = 0              # minutes sur place
    deadline: int = 0             # échéance CDC (minutes absolues)
    hard_end: int = 0             # au-delà : refusé
    domain: list[tuple[int, int]] = field(default_factory=list)   # créneaux autorisés
    early_priority: bool = False
    notes: list[str] = field(default_factory=list)
    # Mise en avant (MEAV) : échéance propre, le samedi précédant la semaine de
    # promo à 23:59 (même règle que le KPI de ponctualité). / Promo deadline.
    meav_deadline: int | None = None


@dataclass
class Resource:
    key: str
    kind: str                      # contract | own
    label: str
    contract: Contract | None
    capacity: float
    vehicle_type: str | None
    short_semi: bool
    has_tailgate: bool
    tailgate_type: str | None
    temps: set[str] | None         # None = toutes
    multi_temp: bool
    fixed_cost: float              # € par jour s'il roule (terme fixe)
    km_cost: float                 # € par km
    hour_cost: float               # € par heure de travail (parc propre)
    overtime_cost_per_min: float
    billing_flat: bool             # forfait journalier sans terme km


@dataclass
class PlanContext:
    dispatch_date: str
    base: BaseLogistics
    params: PlannerParams
    loads: list[Load]
    pdvs: dict[int, PDV]
    resources: list[Resource]
    dist: dict[tuple, float]
    dur: dict[tuple, int]
    tax: dict[tuple, float]
    consignes: dict[int, list[PdvConsigne]]
    fuel: dict[str, float] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    _rules: dict[tuple, Load] = field(default_factory=dict)

    def rules(self, pdv_id: int, temp: str) -> Load:
        """Échéance et créneaux d'un PDV pour une température (sans charge) —
        pour noter un plan quelconque, y compris celui des RCAM."""
        k = (pdv_id, temp)
        if k not in self._rules:
            ld = Load(key=f"{pdv_id}-{temp}", pdv_id=pdv_id, temp=temp, eqp=0.0, release=0)
            _domain_for(ld, self.pdvs.get(pdv_id), self.consignes.get(pdv_id, []), self.dispatch_date, self.params)
            self._rules[k] = ld
        return self._rules[k]

    # Distances / durées / taxe entre deux « lieux » : 0 = base, sinon pdv_id
    def _key(self, a: int, b: int) -> tuple:
        A = ("BASE", self.base.id) if a == 0 else ("PDV", a)
        B = ("BASE", self.base.id) if b == 0 else ("PDV", b)
        return (*A, *B)

    def km(self, a: int, b: int) -> float:
        if a == b:
            return 0.0
        return self.dist.get(self._key(a, b), DEFAULT_DISTANCE_KM)

    def minutes(self, a: int, b: int) -> int:
        if a == b:
            return 0
        k = self._key(a, b)
        if k in self.dur:
            return self.dur[k]
        return int(self.km(a, b) / AVERAGE_SPEED_KMH * 60)

    def km_tax(self, a: int, b: int) -> float:
        if a == b:
            return 0.0
        return self.tax.get(self._key(a, b), 0.0)


def _vt(v) -> str | None:
    return v.value if (v is not None and hasattr(v, "value")) else v


def has_sas(pdv: PDV | None, temp: str) -> bool:
    if not pdv:
        return False
    return bool({"SEC": pdv.has_sas_sec, "FRAIS": pdv.has_sas_frais, "GEL": pdv.has_sas_gel}.get(temp))


def pdv_window(pdv: PDV | None, temp: str) -> tuple[int | None, int | None]:
    """Fenêtre de livraison du PDV pour cette température (HH:MM -> minutes)."""
    if not pdv:
        return None, None
    s = getattr(pdv, f"delivery_window_{temp.lower()}_start", None) or pdv.delivery_window_start
    e = getattr(pdv, f"delivery_window_{temp.lower()}_end", None) or pdv.delivery_window_end
    return hm(s), hm(e)


def resource_accepts(r: Resource, pdv: PDV | None, temp: str) -> bool:
    """Le moyen peut-il livrer ce PDV dans cette température ? (gabarit, quai/hayon, température)"""
    if r.temps is not None and temp not in r.temps:
        return False
    if not pdv:
        return True
    if pdv.allowed_vehicle_types and r.vehicle_type:
        allowed = set(pdv.allowed_vehicle_types.split("|"))
        presented = {r.vehicle_type} | ({"SEMI_COURTE"} if r.short_semi else set())
        if not (allowed & presented):
            return False
    if not pdv.has_dock:
        if not r.has_tailgate:
            return False
    elif not pdv.dock_has_niche and r.has_tailgate and r.tailgate_type == "RABATTABLE":
        return False
    return True


def cdc_deadline(p: PlannerParams, dispatch_date: str, temp: str, sas: bool,
                 activity_type: str | None = None, promo_start_date: str | None = None) -> str | None:
    """Échéance du cahier des charges « YYYY-MM-DD HH:MM » — partagée par
    l'optimiseur et le KPI de ponctualité PDV. SUIVI : jour C = A + n de la
    température, heure limite SAS / sans SAS ; MEAV : samedi avant la semaine
    de promo, 23:59."""
    act = (activity_type or "").strip().upper() or "SUIVI"
    if act == "MEAV":
        if not promo_start_date:
            return None
        try:
            ps = _date.fromisoformat(promo_start_date)
        except ValueError:
            return None
        sat = ps - timedelta(days=ps.weekday()) - timedelta(days=2)
        return f"{sat.isoformat()} 23:59"
    if act != "SUIVI" or not dispatch_date:
        return None
    off, sas_dl, non_sas_dl = p.cdc(temp)
    return f"{shift_day(dispatch_date, off)} {sas_dl if sas else non_sas_dl}"


def meav_deadline_abs(dispatch_date: str, activity_type: str | None, promo_start_date: str | None) -> int | None:
    if (activity_type or "").strip().upper() != "MEAV" or not promo_start_date:
        return None
    lab = cdc_deadline(PlannerParams(), dispatch_date, "SEC", False, "MEAV", promo_start_date)
    if not lab:
        return None
    d, t = lab.split(" ")
    return day_offset(dispatch_date, d) + (hm(t) or 0)


def _service_minutes(pdv: PDV | None, eqp: float, p: PlannerParams) -> int:
    dock = (pdv.dock_time_minutes if pdv and pdv.dock_time_minutes else p.default_dock_minutes)
    unload = (pdv.unload_time_per_eqp_minutes if pdv and pdv.unload_time_per_eqp_minutes else p.default_unload_per_eqp_minutes)
    return int(round(dock + eqp * unload))


def _domain_for(load: Load, pdv: PDV | None, consignes: list[PdvConsigne], B: str, p: PlannerParams) -> None:
    """Créneaux autorisés (minutes absolues) : fenêtres PDV jour par jour,
    consignes « uniquement » / « interdit », échéance et tolérance. Calcule aussi
    l'échéance CDC (repoussée par une consigne LATE_OK)."""
    off, sas_dl, non_sas_dl = p.cdc(load.temp)
    C = shift_day(B, off)
    deadline_hm = hm(sas_dl if has_sas(pdv, load.temp) else non_sas_dl) or 0
    deadline = day_offset(B, C) + deadline_hm
    for c in consignes:
        if c.kind == ConsigneKind.LATE_OK and consigne_applies(c, C, load.temp) and hm(c.time_end) is not None:
            new = day_offset(B, C) + hm(c.time_end)
            if new > deadline:
                deadline = new
                load.notes.append(f"Échéance repoussée à {c.time_end} (consigne)")
        if c.kind == ConsigneKind.EARLY_PRIORITY and consigne_applies(c, C, load.temp):
            load.early_priority = True
            load.notes.append("Au plus tôt (consigne)")
    if load.meav_deadline is not None:
        deadline = load.meav_deadline
        load.notes.append("Mise en avant : échéance le samedi avant la promo, 23:59")
    load.deadline = deadline
    load.hard_end = deadline + p.late_tolerance_minutes

    intervals: list[tuple[int, int]] = []
    ws, we = pdv_window(pdv, load.temp)
    days = [B] + [shift_day(B, i) for i in range(1, off + 2)]
    for d in days:
        off = day_offset(B, d)
        only = [c for c in consignes if c.kind == ConsigneKind.ONLY_WINDOW and consigne_applies(c, d, load.temp)
                and hm(c.time_start) is not None and hm(c.time_end) is not None]
        if only:
            for c in only:
                s, e = hm(c.time_start), hm(c.time_end)
                intervals.append((off + s, off + e if e > s else off + 1440 + e))
            load.notes.append(f"Créneau imposé le {d} (consigne)")
        elif ws is None or we is None:
            intervals.append((off, off + 1440))
        else:
            intervals.append((off + ws, off + we if we > ws else off + 1440 + we))
    # Fusion puis retrait des créneaux interdits / Merge then remove blocked slots
    intervals.sort()
    merged: list[list[int]] = []
    for a, b in intervals:
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    for d in days:
        off = day_offset(B, d)
        for c in consignes:
            if c.kind != ConsigneKind.BLOCKED_WINDOW or not consigne_applies(c, d, load.temp):
                continue
            s, e = hm(c.time_start), hm(c.time_end)
            if s is None or e is None:
                continue
            bs, be = off + s, (off + e if e > s else off + 1440 + e)
            nxt: list[list[int]] = []
            for a, b in merged:
                if be <= a or bs >= b:
                    nxt.append([a, b])
                    continue
                if a < bs:
                    nxt.append([a, bs])
                if be < b:
                    nxt.append([be, b])
            merged = nxt
            load.notes.append(f"Pas de livraison {c.time_start}-{c.time_end} le {d} (consigne)")
    dom = [(max(a, 0), min(b, load.hard_end)) for a, b in merged if min(b, load.hard_end) > max(a, 0)]
    if not dom:
        load.notes.append("Aucun créneau compatible avec l'échéance : fenêtre ignorée")
        dom = [(0, load.hard_end)]
    load.domain = dom


async def load_consignes(db: AsyncSession, pdv_ids: list[int]) -> dict[int, list[PdvConsigne]]:
    out: dict[int, list[PdvConsigne]] = {}
    if not pdv_ids:
        return out
    rows = (await db.execute(select(PdvConsigne).where(PdvConsigne.pdv_id.in_(pdv_ids), PdvConsigne.active.is_(True)))).scalars().all()
    for c in rows:
        out.setdefault(c.pdv_id, []).append(c)
    return out


async def build_context(
    db: AsyncSession, dispatch_date: str, base_id: int, raw_volumes: list[dict], params: PlannerParams,
) -> PlanContext:
    """Assembler le modèle d'une journée / Build one day's planning model.

    raw_volumes : [{volume_id, pdv_id, temperature_class, eqp_count, dispatch_time, preparation_end}]
    """
    base = await db.get(BaseLogistics, base_id)
    if base is None:
        raise ValueError(f"Base {base_id} introuvable")
    p = params
    warnings: list[str] = []
    # Mêmes temps de quai par défaut que le calcul des tournées (paramètres système)
    for key, attr in (("default_dock_time_minutes", "default_dock_minutes"),
                      ("default_unload_time_per_eqp_minutes", "default_unload_per_eqp_minutes")):
        row = (await db.execute(select(Parameter).where(Parameter.key == key))).scalar_one_or_none()
        if row:
            try:
                setattr(p, attr, _coerce(row.value, getattr(PlannerParams, attr)))
            except (TypeError, ValueError):
                pass

    # Charges : par PDV × température × heure de mise à disposition
    agg: dict[tuple, Load] = {}
    for v in raw_volumes:
        eqp = float(v.get("eqp_count") or 0)
        if eqp <= 0:
            continue
        temp = (v.get("temperature_class") or "SEC").upper()
        release = max((hm(v.get("dispatch_time")) or 0) + p.release_offset_minutes,
                      day_offset(dispatch_date, shift_day(dispatch_date, p.prep_start_day_offset)) + (hm(p.prep_start_time) or 0))
        pe = v.get("preparation_end")
        if pe and "T" in pe:
            d, t = pe.split("T", 1)
            try:
                release = max(release, day_offset(dispatch_date, d) + (hm(t) or 0))
            except ValueError:
                pass
        meav = meav_deadline_abs(dispatch_date, v.get("activity_type"), v.get("promo_start_date"))
        k = (v["pdv_id"], temp, release, meav)
        if k not in agg:
            agg[k] = Load(key=f"{v['pdv_id']}-{temp}-{release}" + ("-MEAV" if meav is not None else ""),
                          pdv_id=v["pdv_id"], temp=temp, eqp=0.0, release=release, meav_deadline=meav)
        agg[k].eqp += eqp
        if v.get("volume_id"):
            agg[k].volume_ids.append(v["volume_id"])
            agg[k].volumes.append((v["volume_id"], eqp))

    pdv_ids = sorted({k[0] for k in agg})
    pdvs = await load_pdvs(db, pdv_ids)
    dist, dur = await load_distances(db, base, pdv_ids, pdvs)
    tax = await load_km_tax(db, base_id, pdv_ids)
    fuel = await load_fuel_unit_prices(db, dispatch_date)
    consignes = await load_consignes(db, pdv_ids)
    missing = [pid for pid in pdv_ids if ("BASE", base_id, "PDV", pid) not in dist]
    if missing:
        warnings.append(f"{len(missing)} PDV sans distance depuis la base : {DEFAULT_DISTANCE_KM:g} km supposés.")

    resources = await load_resources(db, dispatch_date, base, p, fuel)

    # Une charge plus grosse que le plus grand moyen est répartie en plusieurs
    # charges, volume par volume (un volume n'est jamais coupé en deux : il doit
    # pouvoir être rattaché tel quel à une tournée si le plan est validé).
    # Le plafond est celui du plus gros moyen QUE CE PDV ACCEPTE (un PDV
    # « porteur uniquement » ne reçoit pas 54 EQC d'un coup). Un volume plus
    # gros que ce plafond est partagé (part marquée : à découper à la main si
    # le plan est validé).
    max_cap = max([r.capacity for r in resources] or [DEFAULT_CAPACITY_EQP])
    loads: list[Load] = []
    for ld in agg.values():
        pdv = pdvs.get(ld.pdv_id)
        cap = max([r.capacity for r in resources if resource_accepts(r, pdv, ld.temp)] or [max_cap])
        vols: list[tuple[int, float]] = []
        for vid, e in ld.volumes:
            n = max(1, math.ceil(e / cap - 1e-9))
            vols += [(vid, round(e / n, 2))] * n
            if n > 1:
                ld.notes.append(f"Volume {vid} ({e:g} EQC) partagé en {n} : plus gros que le moyen accepté ({cap:g})")
        if ld.eqp <= cap + 1e-6 or not vols:
            chunks = [vols] if vols else [[]]
        else:
            chunks = []
            for vid, e in sorted(vols, key=lambda x: -x[1]):
                for ch in chunks:
                    if sum(x[1] for x in ch) + e <= cap + 1e-6:
                        ch.append((vid, e))
                        break
                else:
                    chunks.append([(vid, e)])
        for i, ch in enumerate(chunks):
            eqp = sum(x[1] for x in ch) if ld.volumes else ld.eqp
            piece = Load(key=ld.key if len(chunks) == 1 else f"{ld.key}#{i + 1}", pdv_id=ld.pdv_id, temp=ld.temp,
                         eqp=round(eqp, 2), release=ld.release, volume_ids=[x[0] for x in ch], volumes=list(ch),
                         meav_deadline=ld.meav_deadline)
            piece.notes = list(ld.notes)
            piece.service = _service_minutes(pdv, piece.eqp, p)
            _domain_for(piece, pdv, consignes.get(ld.pdv_id, []), dispatch_date, p)
            if len(chunks) > 1:
                piece.notes.append(f"Charge répartie en {len(chunks)} ({ld.eqp:g} EQC)")
            loads.append(piece)
    return PlanContext(dispatch_date=dispatch_date, base=base, params=p, loads=loads, pdvs=pdvs,
                       resources=resources, dist=dist, dur=dur, tax=tax, consignes=consignes, fuel=fuel,
                       warnings=warnings)


def contract_resource(c: Contract, p: PlannerParams, fuel: dict[str, float]) -> Resource:
    """Un contrat vu comme un moyen : capacité, gabarit, coûts (mêmes règles
    que le calcul de coût des tournées et la pré-facturation)."""
    tt = _vt(c.temperature_type)
    temps = None if tt in (None, *MULTI_TEMP_TYPES) else {tt}
    flat = (c.billing_type or 2) != 2
    if flat:
        fixed = float(c.daily_cost or 0)
        km_cost = 0.0
    else:
        fixed = float(effective_vacation(c) or 0)
        if effective_trailer_supply(c) != TrailerSupply.CMRO:
            fixed += float(c.trailer_cost or 0)
        km_cost = float(c.cost_per_km or 0) + price_for_contract(fuel, c) * float(c.consumption_coefficient or 0)
    ot = float(c.cost_per_hour or 0) or p.overtime_cost_per_hour
    return Resource(
        key=f"C{c.id}", kind="contract", label=f"{c.vehicle_name or c.transporter_name} ({c.code})", contract=c,
        capacity=float(c.capacity_eqp or DEFAULT_CAPACITY_EQP), vehicle_type=_vt(c.vehicle_type),
        short_semi=bool(c.short_semi_available), has_tailgate=bool(c.has_tailgate),
        tailgate_type=_vt(c.tailgate_type), temps=temps, multi_temp=tt in MULTI_TEMP_TYPES,
        fixed_cost=fixed, km_cost=km_cost, hour_cost=0.0, overtime_cost_per_min=ot / 60.0, billing_flat=flat,
    )


def own_resource(key: str, label: str, p: PlannerParams) -> Resource:
    """Le parc propre (chauffeur base + tracteur CMRO), coûté par paramètres."""
    return Resource(
        key=key, kind="own", label=label, contract=None, capacity=float(p.own_capacity_eqp),
        vehicle_type="SEMI", short_semi=False, has_tailgate=False, tailgate_type=None, temps=None,
        multi_temp=False, fixed_cost=0.0, km_cost=p.own_cost_per_km, hour_cost=p.own_driver_cost_per_hour,
        overtime_cost_per_min=p.overtime_cost_per_hour / 60.0, billing_flat=False,
    )


async def load_resources(db: AsyncSession, dispatch_date: str, base: BaseLogistics,
                         p: PlannerParams, fuel: dict[str, float]) -> list[Resource]:
    """Moyens disponibles : contrats actifs de la région, disponibles ce jour,
    rattachés à la base ou prêtables (#89) ; parc propre en option."""
    unavailable = {row[0] for row in (await db.execute(
        select(ContractSchedule.contract_id).where(
            ContractSchedule.date == dispatch_date, ContractSchedule.is_available.is_(False),
        )
    )).all()}
    contracts = (await db.execute(select(Contract).where(Contract.region_id == base.region_id))).scalars().all()
    out: list[Resource] = []
    for c in contracts:
        if c.id in unavailable:
            continue
        if c.start_date and c.start_date > dispatch_date:
            continue
        if c.end_date and c.end_date < dispatch_date:
            continue
        if c.provides_tractor is False:
            continue
        if c.home_base_id and c.home_base_id != base.id:
            loan = [int(x) for x in (c.loan_base_ids or "").split("|") if x.strip().isdigit()]
            if loan and base.id not in loan:
                continue
        out.append(contract_resource(c, p, fuel))
    if p.include_own_fleet:
        drivers = (await db.execute(select(BaseDriver).where(
            BaseDriver.base_id == base.id, BaseDriver.status == DriverStatus.ACTIVE,
        ))).scalars().all()
        wd = ["LUN", "MAR", "MER", "JEU", "VEN", "SAM", "DIM"][_date.fromisoformat(dispatch_date).weekday()]
        for d in drivers:
            if d.work_days and wd not in d.work_days.upper():
                continue
            out.append(own_resource(f"D{d.id}", f"{d.last_name} {d.first_name} (propre)", p))
    return out


# ── Chargement des données / Data loading ────────────────────────────────
# Repris de l'ancienne aide à la décision (supprimée le 10/12) : distancier
# en un seul aller-retour, repli à vol d'oiseau pour les paires absentes.

def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


async def load_pdvs(db: AsyncSession, pdv_ids: list[int]) -> dict[int, PDV]:
    if not pdv_ids:
        return {}
    return {p.id: p for p in (await db.execute(select(PDV).where(PDV.id.in_(pdv_ids)))).scalars().all()}


async def load_distances(db: AsyncSession, base: BaseLogistics, pdv_ids: list[int],
                         pdvs: dict[int, PDV]) -> tuple[dict, dict]:
    """Distances (km) et durées (min) base↔PDV et PDV↔PDV, dans les deux sens."""
    dist: dict[tuple, float] = {}
    dur: dict[tuple, int] = {}
    if not pdv_ids:
        return dist, dur
    rows = (await db.execute(select(DistanceMatrix).where(or_(
        and_(DistanceMatrix.origin_type == "BASE", DistanceMatrix.origin_id == base.id,
             DistanceMatrix.destination_type == "PDV", DistanceMatrix.destination_id.in_(pdv_ids)),
        and_(DistanceMatrix.origin_type == "PDV", DistanceMatrix.origin_id.in_(pdv_ids),
             DistanceMatrix.destination_type == "BASE", DistanceMatrix.destination_id == base.id),
        and_(DistanceMatrix.origin_type == "PDV", DistanceMatrix.origin_id.in_(pdv_ids),
             DistanceMatrix.destination_type == "PDV", DistanceMatrix.destination_id.in_(pdv_ids)),
    )))).scalars().all()
    for row in rows:
        fwd = (row.origin_type, row.origin_id, row.destination_type, row.destination_id)
        rev = (row.destination_type, row.destination_id, row.origin_type, row.origin_id)
        # Une distance mesurée l'emporte sur une estimée déjà lue (cf. #96)
        if fwd in dist and getattr(row, "is_estimated", False):
            continue
        for k in (fwd, rev):
            dist[k] = float(row.distance_km)
            dur[k] = int(row.duration_minutes or 0)

    def coords(kind: str, ident: int):
        o = base if kind == "BASE" else pdvs.get(ident)
        return (o.latitude, o.longitude) if o is not None and o.latitude and o.longitude else None

    places = [("BASE", base.id)] + [("PDV", i) for i in pdv_ids]
    for a in places:
        for b in places:
            if a == b or (*a, *b) in dist:
                continue
            ca, cb = coords(*a), coords(*b)
            if ca and cb:
                d = _haversine_km(ca[0], ca[1], cb[0], cb[1])
                dist[(*a, *b)] = d
                dur[(*a, *b)] = int(d / AVERAGE_SPEED_KMH * 60)
    return dist, dur


async def load_km_tax(db: AsyncSession, base_id: int, pdv_ids: list[int]) -> dict[tuple, float]:
    """Taxe km forfaitaire par segment / Flat km tax per segment."""
    if not pdv_ids:
        return {}
    rows = (await db.execute(select(KmTax).where(or_(
        and_(KmTax.origin_type == "BASE", KmTax.origin_id == base_id,
             KmTax.destination_type == "PDV", KmTax.destination_id.in_(pdv_ids)),
        and_(KmTax.origin_type == "PDV", KmTax.origin_id.in_(pdv_ids),
             KmTax.destination_type == "BASE", KmTax.destination_id == base_id),
        and_(KmTax.origin_type == "PDV", KmTax.origin_id.in_(pdv_ids),
             KmTax.destination_type == "PDV", KmTax.destination_id.in_(pdv_ids)),
    )))).scalars().all()
    return {(r.origin_type, r.origin_id, r.destination_type, r.destination_id): float(r.tax_per_km) for r in rows}
