"""#135 (Gaetan, 08/12) — Feuille de travail : « il faudrait que les pdv soient
interchangeables dans une même tournée ainsi que permutables dans des
tournées différentes en faisant des glisser/déposer d'un tour à l'autre »."""

import uuid

import pytest
import pytest_asyncio
from sqlalchemy import select


def _sfx() -> str:
    return uuid.uuid4().hex[:6].upper()


@pytest_asyncio.fixture
async def base(db_session, test_region):
    from app.models.base_logistics import BaseLogistics

    b = BaseLogistics(code=f"B{_sfx()}", name="Gosselies", region_id=test_region.id)
    db_session.add(b)
    await db_session.commit()
    await db_session.refresh(b)
    return b


async def _pdv(db_session, region, allowed=None):
    from app.models.pdv import PDV, PDVType

    p = PDV(code=f"P{_sfx()}", name="PDV", type=PDVType.HYPER, region_id=region.id,
            has_dock=True, allowed_vehicle_types=allowed)
    db_session.add(p)
    await db_session.commit()
    await db_session.refresh(p)
    return p


async def _tour(db_session, base, region, n_stops, vehicle_type="SEMI"):
    """Tournée de n arrêts, chacun avec son volume rattaché."""
    from app.models.tour import Tour, TourStatus
    from app.models.tour_stop import TourStop
    from app.models.volume import Volume

    t = Tour(code=f"T{_sfx()}", date="2026-12-08", base_id=base.id, status=TourStatus.DRAFT,
             vehicle_type=vehicle_type, capacity_eqp=54)
    db_session.add(t)
    await db_session.commit()
    stops = []
    for i in range(n_stops):
        p = await _pdv(db_session, region)
        v = Volume(pdv_id=p.id, date="2026-12-08", dispatch_date="2026-12-08", eqp_count=10,
                   temperature_class="SEC", base_origin_id=base.id, tour_id=t.id)
        db_session.add(v)
        await db_session.commit()
        st = TourStop(tour_id=t.id, pdv_id=p.id, sequence_order=i + 1, eqp_count=10, volume_id=v.id)
        db_session.add(st)
        await db_session.commit()
        stops.append(st)
    t.total_eqp = 10 * n_stops
    await db_session.commit()
    return t, stops


async def _stops_of(db_session, tour_id):
    from app.models.tour_stop import TourStop

    db_session.expire_all()
    rows = (await db_session.execute(
        select(TourStop).where(TourStop.tour_id == tour_id).order_by(TourStop.sequence_order)
    )).scalars().all()
    return [s.id for s in rows]


@pytest.mark.asyncio
async def test_135_deplacer_un_pdv_vers_une_autre_tournee(client, db_session, test_region, base):
    from app.models.tour import Tour
    from app.models.volume import Volume

    a, sa = await _tour(db_session, base, test_region, 3)
    b, sb = await _tour(db_session, base, test_region, 2)
    a_id, b_id = a.id, b.id
    sa_ids, sb_ids, vol_id = [s.id for s in sa], [s.id for s in sb], sa[1].volume_id

    resp = await client.post("/api/tours/move-stop", json={"stop_id": sa_ids[1], "target_tour_id": b_id, "position": 1})
    assert resp.status_code == 200, resp.text
    assert await _stops_of(db_session, a_id) == [sa_ids[0], sa_ids[2]]
    assert await _stops_of(db_session, b_id) == [sa_ids[1], sb_ids[0], sb_ids[1]]
    # Le volume suit le PDV, les EQC des deux tournées suivent
    assert (await db_session.execute(select(Volume.tour_id).where(Volume.id == vol_id))).scalar() == b_id
    assert float((await db_session.execute(select(Tour.total_eqp).where(Tour.id == a_id))).scalar()) == 20
    assert float((await db_session.execute(select(Tour.total_eqp).where(Tour.id == b_id))).scalar()) == 30


@pytest.mark.asyncio
async def test_135_permuter_dans_la_meme_tournee(client, db_session, test_region, base):
    a, sa = await _tour(db_session, base, test_region, 3)
    resp = await client.post("/api/tours/move-stop", json={"stop_id": sa[2].id, "target_tour_id": a.id, "position": 1})
    assert resp.status_code == 200, resp.text
    assert await _stops_of(db_session, a.id) == [sa[2].id, sa[0].id, sa[1].id]


@pytest.mark.asyncio
async def test_135_garde_fous(client, db_session, test_region, base):
    from app.models.base_logistics import BaseLogistics

    seul, s_seul = await _tour(db_session, base, test_region, 1)
    b, _ = await _tour(db_session, base, test_region, 2)
    # Dernier PDV : on ne vide pas une tournée
    resp = await client.post("/api/tours/move-stop", json={"stop_id": s_seul[0].id, "target_tour_id": b.id})
    assert resp.status_code == 422

    # Autre base : refusé (#84)
    autre = BaseLogistics(code=f"B{_sfx()}", name="Villers", region_id=test_region.id)
    db_session.add(autre)
    await db_session.commit()
    c, _ = await _tour(db_session, autre, test_region, 1)
    a, sa = await _tour(db_session, base, test_region, 2)
    resp = await client.post("/api/tours/move-stop", json={"stop_id": sa[0].id, "target_tour_id": c.id})
    assert resp.status_code == 409


@pytest.mark.asyncio
async def test_135_gabarit_refuse_dans_la_tournee_cible(client, db_session, test_region, base):
    from app.models.tour_stop import TourStop

    a, sa = await _tour(db_session, base, test_region, 2)
    b, _ = await _tour(db_session, base, test_region, 1, vehicle_type="SEMI")
    porteur_only = await _pdv(db_session, test_region, allowed="PORTEUR")
    st = await db_session.get(TourStop, sa[0].id)
    st.pdv_id = porteur_only.id
    await db_session.commit()
    resp = await client.post("/api/tours/move-stop", json={"stop_id": sa[0].id, "target_tour_id": b.id})
    assert resp.status_code == 422
    assert resp.json()["detail"].startswith("VEHICLE_TYPE:")
