"""Consignes magasin / Store instructions (10/12).

Saisie par l'exploitation (appel du magasin, mail…), lues :
- en manuel : `GET /pdv-consignes/for-day` alimente les alertes de la
  construction, de l'ordonnancement et de la feuille de travail ;
- par l'optimiseur v2, qui les traduit en créneaux et en échéances.
"""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import require_any_permission, require_permission
from app.database import get_db
from app.models.pdv import PDV
from app.models.pdv_consigne import ConsigneKind, PdvConsigne, consigne_applies
from app.models.user import User

router = APIRouter()

KIND_LABELS = {
    "BLOCKED_WINDOW": "Pas de livraison sur ce créneau",
    "ONLY_WINDOW": "Livrer uniquement sur ce créneau",
    "LATE_OK": "Livraison plus tardive acceptée",
    "EARLY_PRIORITY": "Livrer au plus tôt (même si plus cher)",
    "INFO": "Information",
}


def _hhmm(v: str | None) -> str | None:
    if v in (None, ""):
        return None
    v = v.strip()[:5]
    h, _, m = v.partition(":")
    if not (h.isdigit() and m.isdigit() and 0 <= int(h) < 24 and 0 <= int(m) < 60):
        raise ValueError("heure attendue au format HH:MM")
    return f"{int(h):02d}:{int(m):02d}"


class ConsigneIn(BaseModel):
    pdv_id: int
    kind: ConsigneKind
    date_from: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    date_to: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    weekdays: str | None = Field(default=None, max_length=40)
    temperature_class: str | None = None
    time_start: str | None = None
    time_end: str | None = None
    note: str | None = Field(default=None, max_length=2000)
    source: str | None = Field(default=None, max_length=30)
    active: bool = True

    @field_validator("time_start", "time_end")
    @classmethod
    def _t(cls, v):
        return _hhmm(v)

    @field_validator("temperature_class")
    @classmethod
    def _tc(cls, v):
        if v in (None, ""):
            return None
        if v not in ("SEC", "FRAIS", "GEL"):
            raise ValueError("SEC, FRAIS ou GEL")
        return v

    def check(self) -> None:
        if self.date_to and self.date_to < self.date_from:
            raise HTTPException(422, "La date de fin précède la date de début.")
        if self.kind in (ConsigneKind.BLOCKED_WINDOW, ConsigneKind.ONLY_WINDOW) and not (self.time_start and self.time_end):
            raise HTTPException(422, "Ce type de consigne demande une heure de début et une heure de fin.")
        if self.kind == ConsigneKind.LATE_OK and not self.time_end:
            raise HTTPException(422, "Indiquez l'heure limite acceptée par le PDV.")


def _out(c: PdvConsigne, pdv: PDV | None = None) -> dict:
    return {
        "id": c.id, "pdv_id": c.pdv_id, "pdv_code": pdv.code if pdv else None, "pdv_name": pdv.name if pdv else None,
        "kind": c.kind.value, "kind_label": KIND_LABELS[c.kind.value], "date_from": c.date_from, "date_to": c.date_to,
        "weekdays": c.weekdays, "temperature_class": c.temperature_class, "time_start": c.time_start,
        "time_end": c.time_end, "note": c.note, "source": c.source, "active": c.active,
        "created_by": c.created_by, "created_at": str(c.created_at) if c.created_at else None,
        "summary": summary(c),
    }


def summary(c: PdvConsigne) -> str:
    s = KIND_LABELS[c.kind.value]
    if c.kind in (ConsigneKind.BLOCKED_WINDOW, ConsigneKind.ONLY_WINDOW):
        s += f" {c.time_start}-{c.time_end}"
    elif c.kind == ConsigneKind.LATE_OK:
        s += f" jusqu'à {c.time_end}"
    if c.temperature_class:
        s += f" ({c.temperature_class})"
    if c.note:
        s += f" — {c.note}"
    return s


@router.get("/")
async def list_consignes(active_on: str | None = Query(None, description="Consignes en vigueur à cette date"),
                         include_past: bool = Query(False),
                         db: AsyncSession = Depends(get_db),
                         user: User = Depends(require_permission("pdv-consignes", "read"))):
    q = select(PdvConsigne, PDV).join(PDV, PDV.id == PdvConsigne.pdv_id)
    if active_on:
        q = q.where(PdvConsigne.date_from <= active_on,
                    or_(PdvConsigne.date_to.is_(None), PdvConsigne.date_to >= active_on))
    elif not include_past:
        from datetime import date
        today = date.today().isoformat()
        q = q.where(or_(PdvConsigne.date_to.is_(None), PdvConsigne.date_to >= today))
    rows = (await db.execute(q.order_by(PDV.code, PdvConsigne.date_from))).all()
    return [_out(c, p) for c, p in rows]


@router.get("/for-day")
async def consignes_for_day(day: str = Query(..., description="Jour de livraison YYYY-MM-DD"),
                            db: AsyncSession = Depends(get_db),
                            user: User = Depends(require_any_permission(
                                ("pdv-consignes", "read"), ("tour-planning", "read"), ("operations", "read")))):
    """Consignes qui s'appliquent à ce jour, par PDV — pour les alertes des écrans."""
    rows = (await db.execute(select(PdvConsigne, PDV).join(PDV, PDV.id == PdvConsigne.pdv_id).where(
        PdvConsigne.active.is_(True), PdvConsigne.date_from <= day,
        or_(PdvConsigne.date_to.is_(None), PdvConsigne.date_to >= day),
    ))).all()
    out: dict[int, list[dict]] = {}
    for c, p in rows:
        if consigne_applies(c, day):
            out.setdefault(c.pdv_id, []).append(_out(c, p))
    return out


@router.post("/", status_code=201)
async def create_consigne(data: ConsigneIn, db: AsyncSession = Depends(get_db),
                          user: User = Depends(require_permission("pdv-consignes", "create"))):
    data.check()
    pdv = await db.get(PDV, data.pdv_id)
    if pdv is None:
        raise HTTPException(404, "PDV introuvable")
    c = PdvConsigne(**data.model_dump(), created_by=getattr(user, "full_name", None) or user.username)
    db.add(c)
    await db.flush()
    await db.refresh(c)
    return _out(c, pdv)


@router.put("/{consigne_id}")
async def update_consigne(consigne_id: int, data: ConsigneIn, db: AsyncSession = Depends(get_db),
                          user: User = Depends(require_permission("pdv-consignes", "update"))):
    data.check()
    c = await db.get(PdvConsigne, consigne_id)
    if c is None:
        raise HTTPException(404, "Consigne introuvable")
    for k, v in data.model_dump().items():
        setattr(c, k, v)
    await db.flush()
    await db.refresh(c)
    return _out(c, await db.get(PDV, c.pdv_id))


@router.delete("/{consigne_id}")
async def delete_consigne(consigne_id: int, db: AsyncSession = Depends(get_db),
                          user: User = Depends(require_permission("pdv-consignes", "delete"))):
    c = await db.get(PdvConsigne, consigne_id)
    if c is None:
        raise HTTPException(404, "Consigne introuvable")
    await db.delete(c)
    return {"deleted": consigne_id}
