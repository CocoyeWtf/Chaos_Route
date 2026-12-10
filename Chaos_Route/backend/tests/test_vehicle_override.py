"""Retours de Gaetan du 08-09/12 : moyen de transport non adapté.

- #43 / #75 « Point 1 --> solution (b) » : forcer un moyen de transport non
  adapté est réservé au droit dédié `vehicle-override:update`, et tracé.
- #132 « Je place le Porteur Mauffrey code 504 sur un tour en semi courte
  obligatoire. Ne devrait pas être possible. »
- #133 « Il faudrait la possibilité de changer au départ de l'ordo […] la
  tournée prévue en remorque 54 Eqc en Porteur. »
"""

import uuid

import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.orm import selectinload


def _sfx() -> str:
    return uuid.uuid4().hex[:6].upper()


@pytest_asyncio.fixture
async def base(db_session, test_region):
    from app.models.base_logistics import BaseLogistics

    b = BaseLogistics(code=f"B{_sfx()}", name="Heppignies", region_id=test_region.id)
    db_session.add(b)
    await db_session.commit()
    await db_session.refresh(b)
    return b


@pytest_asyncio.fixture
async def as_user():
    from app.api.deps import get_current_user
    from app.main import app

    def _switch(user):
        app.dependency_overrides[get_current_user] = lambda: user

    yield _switch
    app.dependency_overrides.pop(get_current_user, None)


async def _user_with(db_session, permissions):
    from app.models.user import Permission, Role, User

    s = uuid.uuid4().hex[:8]
    role = Role(name=f"role_{s}", description="test")
    role.permissions = [Permission(resource=r, action=a) for r, a in permissions]
    user = User(username=f"u_{s}", email=f"u-{s}@chaos.test", hashed_password="x",
                is_active=True, is_superadmin=False)
    user.roles = [role]
    db_session.add_all([role, user])
    await db_session.commit()
    res = await db_session.execute(select(User).where(User.id == user.id).options(selectinload(User.roles)))
    return res.scalar_one()


async def _tour_with_stop(db_session, base, region, vehicle_type="SEMI_COURTE", allowed=None):
    from app.models.pdv import PDV, PDVType
    from app.models.tour import Tour, TourStatus
    from app.models.tour_stop import TourStop

    pdv = PDV(code=f"P{_sfx()}", name="PDV", type=PDVType.HYPER, region_id=region.id,
              allowed_vehicle_types=allowed, has_dock=True)
    db_session.add(pdv)
    await db_session.commit()
    t = Tour(code=f"T{_sfx()}", date="2026-12-04", base_id=base.id, status=TourStatus.DRAFT,
             vehicle_type=vehicle_type, capacity_eqp=42)
    db_session.add(t)
    await db_session.commit()
    db_session.add(TourStop(tour_id=t.id, pdv_id=pdv.id, sequence_order=1, eqp_count=30))
    await db_session.commit()
    await db_session.refresh(t)
    return t


async def _contract(db_session, region, vehicle_type):
    from app.models.contract import Contract

    c = Contract(code=f"5{_sfx()}", transporter_name="MAUFFREY", vehicle_name="Mauffrey port",
                 vehicle_type=vehicle_type, region_id=region.id)
    db_session.add(c)
    await db_session.commit()
    await db_session.refresh(c)
    return c


PLANNER = [("tour-planning", "read"), ("tour-planning", "update")]


@pytest.mark.asyncio
async def test_132_un_porteur_sur_une_tournee_semi_courte_est_refuse(client, db_session, test_region, base):
    tour = await _tour_with_stop(db_session, base, test_region, "SEMI_COURTE", allowed="SEMI_COURTE|PORTEUR")
    porteur = await _contract(db_session, test_region, "PORTEUR")
    resp = await client.put(f"/api/tours/{tour.id}/schedule", json={
        "contract_id": porteur.id, "departure_time": "10:00", "delivery_date": "2026-12-05",
    }, params={"force": True, "allow_overlap": True})
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"].startswith("VEHICLE_TYPE:")
    assert "GABARIT" in resp.json()["detail"]


@pytest.mark.asyncio
async def test_43_forcer_exige_le_droit_dedie(client, db_session, test_region, base, as_user):
    tour = await _tour_with_stop(db_session, base, test_region, "SEMI_COURTE", allowed="SEMI_COURTE|PORTEUR")
    porteur = await _contract(db_session, test_region, "PORTEUR")
    body = {"contract_id": porteur.id, "departure_time": "10:00", "delivery_date": "2026-12-05"}
    params = {"force": True, "allow_overlap": True, "force_vehicle": True}

    as_user(await _user_with(db_session, PLANNER))
    resp = await client.put(f"/api/tours/{tour.id}/schedule", json=body, params=params)
    assert resp.status_code == 403, resp.text

    as_user(await _user_with(db_session, PLANNER + [("vehicle-override", "update")]))
    resp = await client.put(f"/api/tours/{tour.id}/schedule", json=body, params=params)
    assert resp.status_code == 200, resp.text
    assert resp.json()["contract_id"] == porteur.id

    from app.models.audit import AuditLog
    logs = (await db_session.execute(select(AuditLog).where(
        AuditLog.entity_type == "tour", AuditLog.entity_id == tour.id, AuditLog.action == "FORCE_VEHICLE",
    ))).scalars().all()
    assert len(logs) == 1


@pytest.mark.asyncio
async def test_le_bon_gabarit_passe_sans_forcage(client, db_session, test_region, base):
    tour = await _tour_with_stop(db_session, base, test_region, "PORTEUR", allowed="SEMI_COURTE|PORTEUR")
    porteur = await _contract(db_session, test_region, "PORTEUR")
    resp = await client.put(f"/api/tours/{tour.id}/schedule", json={
        "contract_id": porteur.id, "departure_time": "10:00", "delivery_date": "2026-12-05",
    }, params={"force": True, "allow_overlap": True})
    assert resp.status_code == 200, resp.text


@pytest.mark.asyncio
async def test_133_changer_le_gabarit_d_une_tournee(client, db_session, test_region, base, as_user):
    tour = await _tour_with_stop(db_session, base, test_region, "SEMI", allowed="SEMI|PORTEUR")
    resp = await client.put(f"/api/tours/{tour.id}", json={"vehicle_type": "PORTEUR", "capacity_eqp": 33})
    assert resp.status_code == 200, resp.text
    assert resp.json()["vehicle_type"] == "PORTEUR"
    assert resp.json()["capacity_eqp"] == 33

    # Gabarit refusé par la fiche PDV : 422, puis forçage réservé au droit
    resp = await client.put(f"/api/tours/{tour.id}", json={"vehicle_type": "VL", "capacity_eqp": 8})
    assert resp.status_code == 422
    as_user(await _user_with(db_session, PLANNER))
    resp = await client.put(f"/api/tours/{tour.id}", json={"vehicle_type": "VL"}, params={"force_vehicle": True})
    assert resp.status_code == 403


@pytest.mark.asyncio
async def test_133_le_moyen_deja_affecte_doit_suivre(client, db_session, test_region, base):
    """Tournée ordonnancée sur une semi : la passer en porteur sans changer le
    moyen laisserait une semi sur une tournée porteur."""
    tour = await _tour_with_stop(db_session, base, test_region, "SEMI", allowed=None)
    semi = await _contract(db_session, test_region, "SEMI")
    tour.contract_id = semi.id
    tour.departure_time = "08:00"
    await db_session.commit()
    resp = await client.put(f"/api/tours/{tour.id}", json={"vehicle_type": "PORTEUR"})
    assert resp.status_code == 422
    assert "GABARIT" in resp.json()["detail"]
