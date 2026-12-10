"""Planification shadow / Shadow planning service.

1. Copie cachée : les volumes d'une journée de répartition et d'une base sont
   figés (les découpages faits par les RCAM sont recollés, l'affectation aux
   tournées est ignorée) — la journée telle qu'elle était à planifier.
2. L'optimiseur v2 planifie cette copie en silence. Rien n'est écrit dans
   `tours` ni `volumes`.
3. Comparaison : les tournées réellement construites par les RCAM et celles de
   l'outil sont notées par le MÊME évaluateur, puis rapprochées PDV par PDV.

Tâche de fond (`shadow_scheduler`) : toutes les 15 minutes, capture les
journées nouvelles ou modifiées (nouvelle vague d'import) et lance
l'optimiseur sur les copies qui n'ont pas encore de résultat. Elle ne lit que
des volumes et n'écrit que dans les tables shadow : elle ne peut pas gêner
l'exploitation.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time as _time
from collections import defaultdict
from datetime import date as _date, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models.contract import Contract
from app.models.shadow import ShadowRun, ShadowSnapshot
from app.models.tour import Tour, TourType
from app.models.volume import Volume
from app.models.vehicle import Vehicle
from app.services import planner_v2
from app.services.plan_evaluator import evaluate
from app.services.planning_model import (
    PlanContext, PlannerParams, build_context, contract_resource, day_offset, hm, load_params, own_resource,
)

log = logging.getLogger(__name__)

AUTORUN_DELAY_MINUTES = 20      # laisser passer les vagues d'import avant de planifier
SCHEDULER_INTERVAL_SECONDS = 15 * 60


# ── 1. Copie cachée / Snapshot ───────────────────────────────────────────

async def live_volumes(db: AsyncSession, dispatch_date: str, base_id: int) -> list[dict]:
    """Volumes de la journée, découpages recollés, affectation ignorée."""
    rows = (await db.execute(select(Volume).where(
        Volume.dispatch_date == dispatch_date, Volume.base_origin_id == base_id,
    ))).scalars().all()
    groups: dict = {}
    out: list[dict] = []
    for v in rows:
        d = {
            "volume_id": v.id, "pdv_id": v.pdv_id,
            "temperature_class": v.temperature_class.value if hasattr(v.temperature_class, "value") else v.temperature_class,
            "eqp_count": float(v.eqp_count or 0), "weight_kg": float(v.weight_kg or 0),
            "nb_colis": v.nb_colis or 0, "dispatch_time": v.dispatch_time, "preparation_end": v.preparation_end,
            "activity_type": v.activity_type, "promo_start_date": v.promo_start_date,
        }
        if v.split_group_id:
            g = groups.get(v.split_group_id)
            if g is None:
                groups[v.split_group_id] = d
                out.append(d)
            else:
                g["eqp_count"] += d["eqp_count"]
                g["weight_kg"] += d["weight_kg"]
                g["nb_colis"] += d["nb_colis"]
        else:
            out.append(d)
    return out


async def capture_snapshot(db: AsyncSession, dispatch_date: str, base_id: int,
                           trigger: str = "MANUAL", user_name: str | None = None,
                           only_if_changed: bool = True) -> ShadowSnapshot | None:
    vols = await live_volumes(db, dispatch_date, base_id)
    if not vols:
        return None
    total = round(sum(v["eqp_count"] for v in vols), 2)
    if only_if_changed:
        last = await latest_snapshot(db, dispatch_date, base_id)
        if last and last.volume_count == len(vols) and abs((last.total_eqp or 0) - total) < 0.01:
            return last
    snap = ShadowSnapshot(dispatch_date=dispatch_date, base_id=base_id, trigger=trigger,
                          volumes_json=json.dumps(vols, ensure_ascii=False), volume_count=len(vols),
                          total_eqp=total, created_by=user_name)
    db.add(snap)
    await db.flush()
    return snap


async def latest_snapshot(db: AsyncSession, dispatch_date: str, base_id: int) -> ShadowSnapshot | None:
    return (await db.execute(select(ShadowSnapshot).where(
        ShadowSnapshot.dispatch_date == dispatch_date, ShadowSnapshot.base_id == base_id,
    ).order_by(ShadowSnapshot.id.desc()).limit(1))).scalar_one_or_none()


# ── 2. Exécution de l'optimiseur / Optimizer run ─────────────────────────

async def plan_volumes(db: AsyncSession, dispatch_date: str, base_id: int, volumes: list[dict],
                       params: PlannerParams) -> tuple[PlanContext, dict, dict]:
    """Planifier une liste de volumes et noter le résultat (sans rien écrire)."""
    ctx = await build_context(db, dispatch_date, base_id, volumes, params)
    plan = await asyncio.to_thread(planner_v2.solve, ctx)
    resources = {r.key: r for r in ctx.resources}
    tours = []
    for i, t in enumerate(plan["tours"], start=1):
        tours.append({**t, "label": f"OUTIL-{i:02d}"})
    plan["tours"] = tours
    ev = evaluate(ctx, tours, resources, total_eqp_to_plan=sum(ld.eqp for ld in ctx.loads))
    return ctx, plan, ev


async def run_snapshot(db: AsyncSession, snap: ShadowSnapshot, overrides: dict | None = None,
                       user_name: str | None = None) -> ShadowRun:
    params = await load_params(db, overrides, snap.base_id)
    run = ShadowRun(snapshot_id=snap.id, dispatch_date=snap.dispatch_date, base_id=snap.base_id,
                    status="RUNNING", params_json=json.dumps(params.to_dict()), created_by=user_name)
    if snap.tenant_id is not None:
        run.tenant_id = snap.tenant_id
    db.add(run)
    await db.flush()
    t0 = _time.time()
    try:
        _ctx, plan, ev = await plan_volumes(db, snap.dispatch_date, snap.base_id, json.loads(snap.volumes_json), params)
        run.result_json = json.dumps({"plan": plan, "evaluation": ev}, ensure_ascii=False, default=str)
        run.kpis_json = json.dumps(ev["kpis"])
        run.status = "DONE"
    except Exception as e:  # noqa: BLE001 — on enregistre l'échec, sans planter l'appelant
        log.exception("Échec de l'optimiseur shadow (snapshot %s)", snap.id)
        run.status = "ERROR"
        run.error = str(e)[:2000]
    run.duration_seconds = round(_time.time() - t0, 1)
    run.finished_at = datetime.utcnow()
    await db.flush()
    return run


# ── 3. Plan des RCAM et comparaison / RCAM plan and comparison ───────────

NON_DELIVERY = {TourType.ENLEVEMENT, TourType.VIDANGES, TourType.DEPLACEMENT_BASE, TourType.GARAGE}


async def rcam_plan(db: AsyncSession, ctx: PlanContext, dispatch_date: str, base_id: int) -> tuple[list[dict], dict]:
    """Les tournées de livraison construites par les RCAM, au format évaluateur."""
    tours = (await db.execute(select(Tour).where(
        Tour.date == dispatch_date, Tour.base_id == base_id,
    ).options(selectinload(Tour.stops)))).scalars().all()
    tours = [t for t in tours if t.stops and (t.tour_type or TourType.LIVRAISON) not in NON_DELIVERY
             and str(getattr(t.tour_type, "value", t.tour_type)) != "NAVETTE"]
    ids = [t.id for t in tours]
    vols = (await db.execute(select(Volume).where(Volume.tour_id.in_(ids)))).scalars().all() if ids else []
    by_tour_pdv: dict[tuple, list[Volume]] = defaultdict(list)
    by_id = {v.id: v for v in vols}
    for v in vols:
        by_tour_pdv[(v.tour_id, v.pdv_id)].append(v)

    resources = {r.key: r for r in ctx.resources}
    contract_ids = {t.contract_id for t in tours if t.contract_id} - {r.contract.id for r in ctx.resources if r.contract}
    if contract_ids:
        for c in (await db.execute(select(Contract).where(Contract.id.in_(contract_ids)))).scalars().all():
            resources[f"C{c.id}"] = contract_resource(c, ctx.params, ctx.fuel)
    tractor_codes = {}
    tractor_ids = {t.tractor_id for t in tours if t.tractor_id and not t.contract_id}
    if tractor_ids:
        tractor_codes = {v.id: v.code for v in (await db.execute(select(Vehicle).where(Vehicle.id.in_(tractor_ids)))).scalars().all()}

    out = []
    for t in tours:
        stops = []
        for st in sorted(t.stops, key=lambda s: s.sequence_order):
            if st.volume_id and st.volume_id in by_id:
                v = by_id[st.volume_id]
                stops.append({"pdv_id": st.pdv_id, "temp": _tc(v), "eqp": float(st.eqp_count or v.eqp_count or 0)})
                continue
            vs = by_tour_pdv.get((t.id, st.pdv_id), [])
            temps: dict[str, float] = defaultdict(float)
            for v in vs:
                temps[_tc(v)] += float(v.eqp_count or 0)
            if not temps:
                temps[str(getattr(t.temperature_type, "value", t.temperature_type) or "SEC")
                      .replace("BI_TEMP", "SEC").replace("TRI_TEMP", "SEC")] = float(st.eqp_count or 0)
            for tc, eqp in temps.items():
                stops.append({"pdv_id": st.pdv_id, "temp": tc, "eqp": eqp})
        if t.contract_id:
            key = f"C{t.contract_id}"
            label = resources[key].label if key in resources else f"Contrat #{t.contract_id}"
        elif t.tractor_id:
            key = f"T{t.tractor_id}"
            label = f"{t.driver_name or 'Parc propre'} ({tractor_codes.get(t.tractor_id, t.tractor_id)})"
            resources.setdefault(key, own_resource(key, label, ctx.params))
        else:
            key, label = f"X{t.id}", "Non affectée"
            resources.setdefault(key, own_resource(key, label, ctx.params))
        departure = None
        if t.departure_time:
            dday = t.delivery_date or dispatch_date
            try:
                departure = day_offset(dispatch_date, dday) + (hm(t.departure_time) or 0)
            except ValueError:
                departure = hm(t.departure_time)
        out.append({"label": t.code, "resource_key": key, "resource_label": label, "contract_id": t.contract_id,
                    "own": not t.contract_id, "trip": None, "departure": departure,
                    "capacity": t.capacity_eqp, "stops": stops})
    return out, resources


def _tc(v: Volume) -> str:
    return v.temperature_class.value if hasattr(v.temperature_class, "value") else str(v.temperature_class)


async def compare(db: AsyncSession, dispatch_date: str, base_id: int, run: ShadowRun) -> dict:
    """Noter les deux plans avec les mêmes règles et les rapprocher."""
    snap = await db.get(ShadowSnapshot, run.snapshot_id)
    params = PlannerParams(**{k: v for k, v in json.loads(run.params_json or "{}").items() if hasattr(PlannerParams, k)})
    volumes = json.loads(snap.volumes_json)
    ctx = await build_context(db, dispatch_date, base_id, volumes, params)
    total = sum(ld.eqp for ld in ctx.loads)
    r_tours, r_res = await rcam_plan(db, ctx, dispatch_date, base_id)
    rcam = evaluate(ctx, r_tours, r_res, total_eqp_to_plan=total)
    stored = json.loads(run.result_json or "{}")
    o_tours = stored.get("plan", {}).get("tours", [])
    outil = evaluate(ctx, o_tours, {**{r.key: r for r in ctx.resources}, **r_res}, total_eqp_to_plan=total)

    # Rapprochement PDV par PDV / Per-PDV reconciliation
    def index(ev: dict) -> dict:
        d: dict = {}
        for t in ev["tours"]:
            pdvs_in = {s["pdv_id"] for s in t["stops"]}
            for s in t["stops"]:
                k = (s["pdv_id"], s["temp"])
                d.setdefault(k, {"tour": t["label"], "arrival": s.get("arrival"), "arrival_label": s.get("arrival_label"),
                                 "late": s.get("late_minutes"), "with": pdvs_in - {s["pdv_id"]}, "resource": t["resource_label"]})
        return d
    ri, oi = index(rcam), index(outil)
    rows = []
    for ld in {(ld.pdv_id, ld.temp) for ld in ctx.loads}:
        a, b = ri.get(ld), oi.get(ld)
        pdv = ctx.pdvs.get(ld[0])
        same_group = bool(a and b and a["with"] == b["with"])
        rows.append({
            "pdv_id": ld[0], "pdv_code": pdv.code if pdv else f"#{ld[0]}", "pdv_name": pdv.name if pdv else "",
            "temp": ld[1], "eqp": round(sum(x.eqp for x in ctx.loads if (x.pdv_id, x.temp) == ld), 2),
            "deadline": ctx.rules(*ld).deadline,
            "rcam_tour": a and a["tour"], "rcam_arrival": a and a["arrival_label"], "rcam_late": a and a["late"],
            "outil_tour": b and b["tour"], "outil_arrival": b and b["arrival_label"], "outil_late": b and b["late"],
            "same_group": same_group,
            "consignes": [n for n in ctx.rules(*ld).notes],
        })
    rows.sort(key=lambda x: x["pdv_code"])

    # Écarts à expliquer : les plus parlants d'abord / Gaps worth explaining
    gaps = []
    for x in rows:
        if x["rcam_tour"] is None:
            gaps.append({"subject": x["pdv_code"], "kind": "NON_PLANIFIE_RCAM", "weight": 1000,
                         "text": f"{x['pdv_code']} {x['temp']} ({x['eqp']:g} EQC) n'est dans aucune tournée RCAM."})
        if (x["rcam_late"] or 0) > 0 and (x["outil_late"] or 0) == 0 and x["outil_tour"]:
            gaps.append({"subject": x["rcam_tour"], "kind": "RETARD_RCAM", "weight": 500 + x["rcam_late"],
                         "text": f"{x['pdv_code']} arrive {x['rcam_late']} min après l'échéance dans {x['rcam_tour']}, à l'heure chez l'outil."})
        if (x["outil_late"] or 0) > 0 and (x["rcam_late"] or 0) == 0 and x["rcam_tour"]:
            gaps.append({"subject": x["pdv_code"], "kind": "RETARD_OUTIL", "weight": 400 + x["outil_late"],
                         "text": f"{x['pdv_code']} : l'outil le livre {x['outil_late']} min en retard, le RCAM à l'heure — l'outil ignore-t-il quelque chose ?"})
    avg_out = outil["kpis"]["cost_per_eqp"]
    if avg_out:
        for t in rcam["tours"]:
            if t["eqp"] and t["fill"] is not None and t["fill"] < 0.7:
                gaps.append({"subject": t["label"], "kind": "REMPLISSAGE", "weight": 300 * (1 - t["fill"]),
                             "text": f"{t['label']} roule à {round(t['fill'] * 100)} % ({t['eqp']:g}/{t['capacity']:g} EQC)."})
    for v in rcam["violations"]:
        if v["type"] != "NON_ORDONNANCEE":
            gaps.append({"subject": v["tour"], "kind": f"CONTRAINTE_{v['type']}", "weight": 200, "text": f"{v['tour']} : {v['text']}"})
    gaps.sort(key=lambda g: -g["weight"])

    rk, ok_ = rcam["kpis"], outil["kpis"]
    delta = {k: (round(ok_[k] - rk[k], 2) if isinstance(rk.get(k), (int, float)) and isinstance(ok_.get(k), (int, float)) else None)
             for k in rk}
    return {
        "dispatch_date": dispatch_date, "base_id": base_id, "run_id": run.id, "snapshot_id": snap.id,
        "params": params.to_dict(), "warnings": ctx.warnings + stored.get("plan", {}).get("warnings", []),
        "dropped": stored.get("plan", {}).get("dropped", []),
        "rcam": rcam, "outil": outil, "delta": delta, "pdvs": rows, "gaps": gaps[:40],
        "rcam_unscheduled": sum(1 for t in r_tours if t["departure"] is None),
    }


# ── Tâche de fond / Background loop ──────────────────────────────────────

async def shadow_tick(session: AsyncSession) -> None:
    """Capturer les journées récentes, planifier les copies sans résultat."""
    from app.database import set_session_tenant

    today = _date.today()
    days = [(today + timedelta(days=d)).isoformat() for d in (-1, 0, 1, 2)]
    set_session_tenant(session, None)
    pairs = (await session.execute(
        select(Volume.dispatch_date, Volume.base_origin_id, Volume.tenant_id, func.count(Volume.id))
        .where(Volume.dispatch_date.in_(days)).group_by(Volume.dispatch_date, Volume.base_origin_id, Volume.tenant_id)
    )).all()
    for d, base_id, tenant_id, _n in pairs:
        set_session_tenant(session, tenant_id)
        snap = await capture_snapshot(session, d, base_id, trigger="AUTO")
        await session.commit()
        if snap is None:
            continue
        await session.refresh(snap)
        has_run = (await session.execute(select(func.count(ShadowRun.id)).where(
            ShadowRun.snapshot_id == snap.id, ShadowRun.status.in_(("DONE", "RUNNING", "ERROR"))
        ))).scalar()
        age = (datetime.utcnow() - snap.created_at).total_seconds() / 60 if snap.created_at else 999
        if not has_run and age >= AUTORUN_DELAY_MINUTES:
            await run_snapshot(session, snap, user_name="auto")
            await session.commit()


async def shadow_scheduler(interval_seconds: int = SCHEDULER_INTERVAL_SECONDS) -> None:
    from app.database import async_session

    await asyncio.sleep(120)  # laisser démarrer l'application
    while True:
        try:
            async with async_session() as session:
                await shadow_tick(session)
            # Rapport PDF quotidien de la veille (une fois par base) / Daily PDF
            from app.services.shadow_report import daily_reports
            async with async_session() as session:
                await daily_reports(session)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("Shadow : cycle en échec (nouvelle tentative au prochain cycle)")
        await asyncio.sleep(interval_seconds)
