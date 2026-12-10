"""Aide à la décision v2 + planification shadow / Decision support v2 + shadow.

L'ancienne aide à la décision (niveaux 1 et 2) a été retirée le 10/12 à la
demande de Dominic (« elle ne fonctionne pas bien et personne ne l'utilise »).
Elle est remplacée par l'optimiseur v2 (`planner_v2`) et son évaluateur.

Rien ici ne crée de tournée ni ne modifie de volume.
"""

import json

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import require_permission
from app.database import get_db
from app.models.shadow import GAP_REASONS, ShadowGapNote, ShadowReport, ShadowRun, ShadowSnapshot
from app.models.user import User
from app.services import shadow_service
from app.services.planning_model import BASE_KEYS, PlannerParams, base_overrides, load_params, save_params

router = APIRouter()


def _who(user: User) -> str:
    return getattr(user, "full_name", None) or user.username


# ── Paramètres / Parameters ──────────────────────────────────────────────

@router.get("/params")
async def get_params(db: AsyncSession = Depends(get_db),
                     user: User = Depends(require_permission("aide-decision", "read"))):
    """Réglages communs, réglages propres à chaque base, valeurs par défaut."""
    return {"values": (await load_params(db)).to_dict(), "defaults": PlannerParams().to_dict(),
            "bases": {str(k): v for k, v in (await base_overrides(db)).items()}, "base_keys": list(BASE_KEYS)}


@router.put("/params")
async def put_params(body: dict, db: AsyncSession = Depends(get_db),
                     user: User = Depends(require_permission("aide-decision", "update"))):
    """Corps : {values: {…communs}, bases: {base_id: {…}}} (une valeur vide d'une
    base la ramène au réglage commun)."""
    values = body.get("values", {k: v for k, v in body.items() if k != "bases"})
    await save_params(db, values, body.get("bases"))
    return await get_params(db=db, user=user)


# ── Simulation à la demande (volumes non affectés) / On-demand simulation ──

class SimulateRequest(BaseModel):
    dispatch_date: str
    base_id: int
    overrides: dict = Field(default_factory=dict)
    # Toute la journée (comme la copie shadow) ou seulement ce qui reste à planifier
    only_unassigned: bool = True


@router.post("/simulate")
async def simulate(data: SimulateRequest, db: AsyncSession = Depends(get_db),
                   user: User = Depends(require_permission("aide-decision", "read"))):
    params = await load_params(db, data.overrides, data.base_id)
    vols = await shadow_service.live_volumes(db, data.dispatch_date, data.base_id)
    if data.only_unassigned:
        from app.models.volume import Volume
        free = {v.id for v in (await db.execute(select(Volume).where(
            Volume.dispatch_date == data.dispatch_date, Volume.base_origin_id == data.base_id, Volume.tour_id.is_(None),
        ))).scalars().all()}
        vols = [v for v in vols if v["volume_id"] in free]
    if not vols:
        return {"plan": {"tours": [], "dropped": [], "warnings": ["Aucun volume à planifier."], "status": "EMPTY"},
                "evaluation": None, "params": params.to_dict()}
    ctx, plan, ev = await shadow_service.plan_volumes(db, data.dispatch_date, data.base_id, vols, params)
    return {"plan": plan, "evaluation": ev, "params": params.to_dict()}


# ── Shadow ───────────────────────────────────────────────────────────────

class DayRequest(BaseModel):
    dispatch_date: str
    base_id: int
    overrides: dict = Field(default_factory=dict)


@router.get("/shadow/days")
async def shadow_days(date_from: str = Query(...), date_to: str = Query(...),
                      db: AsyncSession = Depends(get_db),
                      user: User = Depends(require_permission("aide-decision", "read"))):
    """Journées capturées et leur dernier résultat / Captured days and latest run."""
    snaps = (await db.execute(select(ShadowSnapshot).where(
        ShadowSnapshot.dispatch_date >= date_from, ShadowSnapshot.dispatch_date <= date_to,
    ).order_by(ShadowSnapshot.dispatch_date.desc(), ShadowSnapshot.id.desc()))).scalars().all()
    latest: dict = {}
    for s in snaps:
        latest.setdefault((s.dispatch_date, s.base_id), s)
    out = []
    for (d, b), s in latest.items():
        run = (await db.execute(select(ShadowRun).where(ShadowRun.snapshot_id == s.id)
                                .order_by(ShadowRun.id.desc()).limit(1))).scalar_one_or_none()
        out.append({
            "dispatch_date": d, "base_id": b, "snapshot_id": s.id, "volume_count": s.volume_count,
            "total_eqp": s.total_eqp, "captured_at": str(s.created_at),
            "run": None if run is None else {
                "id": run.id, "status": run.status, "error": run.error, "kpis": json.loads(run.kpis_json or "null"),
                "duration_seconds": run.duration_seconds, "finished_at": str(run.finished_at) if run.finished_at else None,
            },
        })
    return out


@router.post("/shadow/snapshot")
async def shadow_snapshot(data: DayRequest, db: AsyncSession = Depends(get_db),
                          user: User = Depends(require_permission("aide-decision", "update"))):
    snap = await shadow_service.capture_snapshot(db, data.dispatch_date, data.base_id, "MANUAL", _who(user),
                                                 only_if_changed=False)
    if snap is None:
        raise HTTPException(404, "Aucun volume pour cette journée et cette base.")
    return {"snapshot_id": snap.id, "volume_count": snap.volume_count, "total_eqp": snap.total_eqp}


@router.post("/shadow/run")
async def shadow_run(data: DayRequest, db: AsyncSession = Depends(get_db),
                     user: User = Depends(require_permission("aide-decision", "update"))):
    snap = await shadow_service.latest_snapshot(db, data.dispatch_date, data.base_id)
    if snap is None:
        snap = await shadow_service.capture_snapshot(db, data.dispatch_date, data.base_id, "MANUAL", _who(user))
    if snap is None:
        raise HTTPException(404, "Aucun volume pour cette journée et cette base.")
    run = await shadow_service.run_snapshot(db, snap, data.overrides, _who(user))
    return {"run_id": run.id, "status": run.status, "error": run.error,
            "kpis": json.loads(run.kpis_json or "null"), "duration_seconds": run.duration_seconds}


@router.get("/shadow/compare")
async def shadow_compare(dispatch_date: str = Query(...), base_id: int = Query(...),
                         run_id: int | None = Query(None),
                         db: AsyncSession = Depends(get_db),
                         user: User = Depends(require_permission("aide-decision", "read"))):
    if run_id:
        run = await db.get(ShadowRun, run_id)
    else:
        run = (await db.execute(select(ShadowRun).where(
            ShadowRun.dispatch_date == dispatch_date, ShadowRun.base_id == base_id, ShadowRun.status == "DONE",
        ).order_by(ShadowRun.id.desc()).limit(1))).scalar_one_or_none()
    if run is None or run.status != "DONE":
        raise HTTPException(404, "Pas encore de résultat de l'optimiseur pour cette journée.")
    result = await shadow_service.compare(db, dispatch_date, base_id, run)
    notes = (await db.execute(select(ShadowGapNote).where(
        ShadowGapNote.dispatch_date == dispatch_date, ShadowGapNote.base_id == base_id,
    ).order_by(ShadowGapNote.id))).scalars().all()
    result["notes"] = [{"id": n.id, "subject": n.subject, "reason_code": n.reason_code,
                        "reason": GAP_REASONS.get(n.reason_code, n.reason_code), "comment": n.comment,
                        "author": n.author, "created_at": str(n.created_at)} for n in notes]
    return result


@router.get("/shadow/reasons")
async def shadow_reasons(user: User = Depends(require_permission("aide-decision", "read"))):
    return [{"code": k, "label": v} for k, v in GAP_REASONS.items()]


class GapNoteCreate(BaseModel):
    dispatch_date: str
    base_id: int
    run_id: int | None = None
    subject: str | None = Field(default=None, max_length=60)
    reason_code: str
    comment: str | None = Field(default=None, max_length=2000)


@router.post("/shadow/notes")
async def add_gap_note(data: GapNoteCreate, db: AsyncSession = Depends(get_db),
                       user: User = Depends(require_permission("aide-decision", "read"))):
    """Expliquer un écart — ouvert à tout lecteur : ce sont les RCAM qui savent."""
    if data.reason_code not in GAP_REASONS:
        raise HTTPException(422, "Raison inconnue")
    note = ShadowGapNote(**data.model_dump(), author=_who(user))
    db.add(note)
    await db.flush()
    return {"id": note.id}


@router.delete("/shadow/notes/{note_id}")
async def delete_gap_note(note_id: int, db: AsyncSession = Depends(get_db),
                          user: User = Depends(require_permission("aide-decision", "update"))):
    note = await db.get(ShadowGapNote, note_id)
    if note is None:
        raise HTTPException(404, "Note introuvable")
    await db.delete(note)
    return {"deleted": note_id}


# ── Valider le plan de l'outil / Adopt the optimizer's tours ─────────────

class AdoptStop(BaseModel):
    pdv_id: int
    temp: str
    eqp: float
    volumes: list[list[float]] = Field(default_factory=list)   # [[volume_id, eqp], …]


class AdoptTour(BaseModel):
    label: str | None = None
    resource_key: str
    contract_id: int | None = None
    departure: int | None = None        # minutes absolues depuis la répartition
    stops: list[AdoptStop]


class AdoptRequest(BaseModel):
    dispatch_date: str
    base_id: int
    tours: list[AdoptTour] = Field(min_length=1, max_length=200)


@router.post("/adopt")
async def adopt_tours(data: AdoptRequest, db: AsyncSession = Depends(get_db),
                      user: User = Depends(require_permission("tour-planning", "create"))):
    """Transformer des tournées proposées en VRAIES tournées (10/12).

    Dominic : « laisser l'opportunité au RCAM de valider les tournées de façon
    individuelle ou l'ensemble, et là cela doit repasser dans le cycle normal
    avec feuille chauffeur, poste de garde etc. ; le delta si pas validé doit
    être faisable manuellement ».

    Chaque tournée passe par les MÊMES chemins que le constructeur et
    l'ordonnancement (`create_tour` puis `schedule_tour`) : mêmes contrôles
    (volume déjà pris, base, gabarit, chevauchement, 10 h, fenêtres), même
    calcul de coût. Une tournée refusée n'empêche pas les autres (point de
    sauvegarde par tournée). Si la planification horaire est refusée, la
    tournée reste créée « à ordonnancer », à finir à la main. Les volumes non
    repris restent libres pour la planification manuelle.
    """
    import time as _t
    from fastapi import HTTPException as _HTTP

    from app.api.tours import create_tour, schedule_tour
    from app.models.contract import Contract
    from app.models.tour import Tour
    from app.models.volume import Volume
    from app.schemas.tour import TourCreate, TourSchedule, TourStopCreate
    from app.services.planning_model import abs_to_label

    results = []
    stamp = int(_t.time())
    for n, t in enumerate(data.tours, start=1):
        label = t.label or f"#{n}"
        vol_ids = [int(v[0]) for s in t.stops for v in s.volumes]
        if not vol_ids:
            results.append({"label": label, "status": "REFUSED", "detail": "Aucun volume rattaché à cette proposition."})
            continue
        live = {v.id: v for v in (await db.execute(select(Volume).where(Volume.id.in_(vol_ids)))).scalars().all()}
        gone = [i for i in vol_ids if i not in live]
        taken = [i for i in vol_ids if i in live and live[i].tour_id is not None]
        if gone or taken:
            results.append({"label": label, "status": "REFUSED",
                            "detail": f"Volumes modifiés depuis la simulation ({len(gone)} supprimé(s), {len(taken)} déjà en tournée) : relancez la simulation."})
            continue
        partial = [int(v[0]) for s in t.stops for v in s.volumes
                   if abs(float(v[1]) - float(live[int(v[0])].eqp_count)) > 0.01]
        if partial or len(set(vol_ids)) != len(vol_ids):
            results.append({"label": label, "status": "REFUSED",
                            "detail": "Cette tournée ne prend qu'une partie d'un volume : découpez-le d'abord dans la construction, puis placez-le à la main."})
            continue
        contract = await db.get(Contract, t.contract_id) if t.contract_id else None
        temps = {s.temp for s in t.stops}
        vt = contract.vehicle_type.value if contract and contract.vehicle_type is not None and hasattr(contract.vehicle_type, "value") else (
            contract.vehicle_type if contract and contract.vehicle_type else "SEMI")
        stops = []
        seq = 0
        for s in t.stops:
            for vid, _e in s.volumes:
                seq += 1
                stops.append(TourStopCreate(pdv_id=s.pdv_id, volume_id=int(vid), sequence_order=seq,
                                            eqp_count=float(live[int(vid)].eqp_count)))
        payload = TourCreate(
            date=data.dispatch_date, code=f"O-{stamp}{n:02d}", vehicle_type=vt,
            capacity_eqp=int(contract.capacity_eqp) if contract and contract.capacity_eqp else 54,
            base_id=data.base_id, status="DRAFT", total_eqp=round(sum(x.eqp_count for x in stops), 2),
            temperature_type=temps.pop() if len(temps) == 1 else ("TRI_TEMP" if len(temps) == 3 else "BI_TEMP"),
            tour_type="LIVRAISON", stops=stops,
        )
        try:
            async with db.begin_nested():
                tour = await create_tour(payload, db=db, user=user)
                tour_id = tour.id
        except _HTTP as e:
            results.append({"label": label, "status": "REFUSED", "detail": str(e.detail)})
            continue
        row = await db.get(Tour, tour_id)
        row.origin = "OUTIL"
        await db.flush()
        res = {"label": label, "tour_id": tour_id, "code": payload.code, "status": "CREATED"}
        if contract and t.departure is not None:
            when = abs_to_label(data.dispatch_date, t.departure)
            sched = TourSchedule(contract_id=contract.id, departure_time=when[11:16], delivery_date=when[:10])
            try:
                async with db.begin_nested():
                    await schedule_tour(tour_id, sched, force=False, allow_overlap=False, force_vehicle=False, db=db, user=user)
                res["status"] = "SCHEDULED"
                res["departure"] = when
            except _HTTP as e:
                res["detail"] = f"Créée mais pas ordonnancée ({e.detail}) : à finir dans l'ordonnancement."
        else:
            res["detail"] = "Créée sans moyen ni heure : à ordonnancer à la main."
        results.append(res)
    return {"results": results,
            "created": sum(1 for r in results if r["status"] in ("CREATED", "SCHEDULED")),
            "scheduled": sum(1 for r in results if r["status"] == "SCHEDULED")}


# ── Rapports PDF / PDF reports ───────────────────────────────────────────

@router.get("/shadow/reports")
async def list_reports(date_from: str = Query(...), date_to: str = Query(...),
                       db: AsyncSession = Depends(get_db),
                       user: User = Depends(require_permission("aide-decision", "read"))):
    rows = (await db.execute(select(ShadowReport.id, ShadowReport.dispatch_date, ShadowReport.base_id,
                                    ShadowReport.trigger, ShadowReport.run_id, ShadowReport.summary_json,
                                    ShadowReport.created_by, ShadowReport.created_at).where(
        ShadowReport.dispatch_date >= date_from, ShadowReport.dispatch_date <= date_to,
    ).order_by(ShadowReport.dispatch_date.desc(), ShadowReport.id.desc()))).all()
    return [{"id": r.id, "dispatch_date": r.dispatch_date, "base_id": r.base_id, "trigger": r.trigger,
             "run_id": r.run_id, "summary": json.loads(r.summary_json or "null"), "created_by": r.created_by,
             "created_at": str(r.created_at)} for r in rows]


class ReportRequest(BaseModel):
    dispatch_date: str
    base_id: int
    rerun: bool = False


@router.post("/shadow/reports")
async def create_report(data: ReportRequest, db: AsyncSession = Depends(get_db),
                        user: User = Depends(require_permission("aide-decision", "update"))):
    """Produire le rapport à la demande (relance l'optimiseur si `rerun`, avec
    les réglages en cours — les calculs précédents sont conservés)."""
    from app.services.shadow_report import generate_report

    rep = await generate_report(db, data.dispatch_date, data.base_id, "MANUAL", _who(user), rerun=data.rerun)
    if rep is None:
        raise HTTPException(404, "Pas de volumes, ou calcul en échec, pour cette journée.")
    return {"id": rep.id}


@router.get("/shadow/reports/{report_id}/pdf")
async def report_pdf(report_id: int, db: AsyncSession = Depends(get_db),
                     user: User = Depends(require_permission("aide-decision", "read"))):
    rep = await db.get(ShadowReport, report_id)
    if rep is None:
        raise HTTPException(404, "Rapport introuvable")
    base = rep.base_id
    return Response(content=rep.pdf, media_type="application/pdf", headers={
        "Content-Disposition": f'attachment; filename="comparatif_outil_rcam_{rep.dispatch_date}_base{base}.pdf"'})
