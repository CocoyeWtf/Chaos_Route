"""Optimiseur v2, consignes magasin et planification shadow (10/12).

Dominic : « livrer les PDVs en respectant le cahier des charges : commande le
jour A au plus tard le jour C avant 6 h (SAS) / 9 h (sans SAS) […] au coût
minimum » ; « faire tourner au plus les moyens, puisque nous avons un terme
fixe » ; « prendre en considération les infos magasins (travaux…) » ; « un
doublon caché des volumes […] puis comparer les tours de l'outil avec ceux
des RCAM ».
"""

import uuid

import pytest
import pytest_asyncio

B = "2026-12-14"   # jour de répartition (lundi)
C = "2026-12-15"


def _sfx() -> str:
    return uuid.uuid4().hex[:6].upper()


@pytest_asyncio.fixture
async def site(db_session, test_region):
    """Une base, 6 PDV à 30 min de la base et 15 min entre eux."""
    from app.models.base_logistics import BaseLogistics
    from app.models.distance_matrix import DistanceMatrix
    from app.models.pdv import PDV, PDVType

    base = BaseLogistics(code=f"B{_sfx()}", name="Base test", region_id=test_region.id)
    db_session.add(base)
    await db_session.commit()
    pdvs = []
    for i in range(6):
        p = PDV(code=f"9{_sfx()}", name=f"PDV {i}", type=PDVType.HYPER, region_id=test_region.id,
                has_dock=True, has_sas_sec=True)
        db_session.add(p)
        pdvs.append(p)
    await db_session.commit()
    for p in pdvs:
        db_session.add(DistanceMatrix(origin_type="BASE", origin_id=base.id, destination_type="PDV",
                                      destination_id=p.id, distance_km=30, duration_minutes=30))
        for q in pdvs:
            if q.id > p.id:
                db_session.add(DistanceMatrix(origin_type="PDV", origin_id=p.id, destination_type="PDV",
                                              destination_id=q.id, distance_km=15, duration_minutes=15))
    await db_session.commit()
    return base, pdvs


async def _contract(db_session, region, base, **over):
    from app.models.contract import Contract

    c = Contract(code=f"K{_sfx()}", transporter_name="TEST", vehicle_name=over.pop("vehicle_name", "Semi test"),
                 region_id=region.id, vehicle_type=over.pop("vehicle_type", "SEMI"),
                 capacity_eqp=over.pop("capacity_eqp", 54), vacation=over.pop("vacation", 300),
                 cost_per_km=over.pop("cost_per_km", 1), billing_type=2, has_tailgate=False, **over)
    db_session.add(c)
    await db_session.commit()
    await db_session.refresh(c)
    return c


async def _volumes(db_session, base, pdvs, eqp, temp="SEC", time="14:00"):
    from app.models.volume import Volume

    vols = []
    for p in pdvs:
        v = Volume(pdv_id=p.id, date=B, dispatch_date=B, dispatch_time=time, eqp_count=eqp,
                   temperature_class=temp, base_origin_id=base.id)
        db_session.add(v)
        vols.append(v)
    await db_session.commit()
    return vols


# ── Consignes magasin ────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_consigne_creer_lire_pour_un_jour(client, site):
    base, pdvs = site
    resp = await client.post("/api/pdv-consignes/", json={
        "pdv_id": pdvs[0].id, "kind": "BLOCKED_WINDOW", "date_from": C, "date_to": C,
        "time_start": "05:00", "time_end": "08:00", "note": "Travaux parking", "source": "APPEL_MAGASIN",
    })
    assert resp.status_code == 201, resp.text
    assert "05:00-08:00" in resp.json()["summary"]
    day = (await client.get("/api/pdv-consignes/for-day", params={"day": C})).json()
    assert str(pdvs[0].id) in day
    assert (await client.get("/api/pdv-consignes/for-day", params={"day": B})).json().get(str(pdvs[0].id)) is None
    # Créneau incomplet refusé
    bad = await client.post("/api/pdv-consignes/", json={"pdv_id": pdvs[0].id, "kind": "ONLY_WINDOW", "date_from": C})
    assert bad.status_code == 422


# ── Optimiseur v2 ────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_v2_une_tournee_pleine_a_l_heure(client, db_session, test_region, site):
    base, pdvs = site
    await _contract(db_session, test_region, base)
    await _contract(db_session, test_region, base)
    await _volumes(db_session, base, pdvs[:4], 10)
    resp = await client.post("/api/aide-decision/simulate", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 3},
    })
    assert resp.status_code == 200, resp.text
    ev = resp.json()["evaluation"]
    k = ev["kpis"]
    assert k["tours"] == 1 and k["resources"] == 1
    assert k["eqp_planned"] == 40
    assert k["on_time_rate"] == 1.0
    assert k["cost_fixed"] == 300          # un seul terme fixe
    assert resp.json()["plan"]["dropped"] == []


@pytest.mark.asyncio
async def test_v2_fait_tourner_les_moyens(client, db_session, test_region, site):
    """120 EQC pour des semis de 54 : trois tournées. Le terme fixe pousse à
    faire deux rotations sur un même moyen plutôt qu'à payer un 3e moyen."""
    base, pdvs = site
    for _ in range(3):
        await _contract(db_session, test_region, base)
    await _volumes(db_session, base, pdvs, 20)
    resp = await client.post("/api/aide-decision/simulate", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 5, "max_trips": 2},
    })
    assert resp.status_code == 200, resp.text
    k = resp.json()["evaluation"]["kpis"]
    assert k["tours"] == 3
    assert k["resources"] == 2
    assert k["cost_fixed"] == 600
    assert k["on_time_rate"] == 1.0
    assert any(t["trip"] == 2 for t in resp.json()["plan"]["tours"])


@pytest.mark.asyncio
async def test_v2_respecte_une_consigne_travaux(client, db_session, test_region, site):
    """Pas de livraison le jour B (consigne) : le PDV est livré le jour C,
    avant 06:00, et non dès la sortie de préparation."""
    base, pdvs = site
    await _contract(db_session, test_region, base)
    await _volumes(db_session, base, pdvs[:1], 10)
    r = await client.post("/api/pdv-consignes/", json={
        "pdv_id": pdvs[0].id, "kind": "BLOCKED_WINDOW", "date_from": B, "date_to": B,
        "time_start": "00:00", "time_end": "23:59",
    })
    assert r.status_code == 201
    resp = await client.post("/api/aide-decision/simulate", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 3},
    })
    stop = resp.json()["evaluation"]["tours"][0]["stops"][0]
    assert stop["arrival_label"] >= f"{B} 23:59"
    assert stop["late_minutes"] == 0


@pytest.mark.asyncio
async def test_v2_signale_ce_qui_est_impossible(client, db_session, test_region, site):
    """Aucun moyen n'accepte le gabarit imposé par le PDV : la charge est
    écartée avec sa raison, jamais livrée en douce."""
    base, pdvs = site
    await _contract(db_session, test_region, base)
    pdvs[0].allowed_vehicle_types = "PORTEUR"
    await db_session.commit()
    await _volumes(db_session, base, pdvs[:1], 10)
    resp = await client.post("/api/aide-decision/simulate", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 2},
    })
    dropped = resp.json()["plan"]["dropped"]
    assert len(dropped) == 1 and "gabarit" in dropped[0]["reason"]


# ── Shadow ───────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_shadow_copie_optimise_et_compare_au_rcam(client, db_session, test_region, site):
    from app.models.tour import Tour, TourStatus
    from app.models.tour_stop import TourStop

    base, pdvs = site
    c1 = await _contract(db_session, test_region, base)
    await _contract(db_session, test_region, base)
    vols = await _volumes(db_session, base, pdvs[:4], 10)

    # Le RCAM fait DEUX tournées de 20 EQC (une de trop)
    for k, pair in enumerate((pdvs[:2], pdvs[2:4])):
        t = Tour(code=f"T{_sfx()}", date=B, base_id=base.id, status=TourStatus.DRAFT, contract_id=c1.id,
                 departure_time=f"{16 + k}:00", delivery_date=B, capacity_eqp=54)
        db_session.add(t)
        await db_session.commit()
        for i, p in enumerate(pair):
            v = next(v for v in vols if v.pdv_id == p.id)
            v.tour_id = t.id
            db_session.add(TourStop(tour_id=t.id, pdv_id=p.id, sequence_order=i + 1, eqp_count=10, volume_id=v.id))
        await db_session.commit()

    run = await client.post("/api/aide-decision/shadow/run", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 3},
    })
    assert run.status_code == 200, run.text
    assert run.json()["status"] == "DONE", run.json()

    cmp_ = await client.get("/api/aide-decision/shadow/compare", params={"dispatch_date": B, "base_id": base.id})
    assert cmp_.status_code == 200, cmp_.text
    data = cmp_.json()
    assert data["rcam"]["kpis"]["tours"] == 2
    assert data["outil"]["kpis"]["tours"] == 1
    # Même moyen, deux tournées : un seul terme fixe côté RCAM aussi
    assert data["rcam"]["kpis"]["cost_fixed"] == 300
    assert data["outil"]["kpis"]["km"] < data["rcam"]["kpis"]["km"]
    assert len(data["pdvs"]) == 4
    assert any(g["kind"] == "REMPLISSAGE" for g in data["gaps"])

    days = (await client.get("/api/aide-decision/shadow/days", params={"date_from": B, "date_to": B})).json()
    assert any(d["base_id"] == base.id and d["run"]["status"] == "DONE" for d in days)

    note = await client.post("/api/aide-decision/shadow/notes", json={
        "dispatch_date": B, "base_id": base.id, "subject": data["rcam"]["tours"][0]["label"],
        "reason_code": "CHAUFFEUR", "comment": "Chauffeur ne peut pas faire Liège",
    })
    assert note.status_code == 200, note.text
    again = (await client.get("/api/aide-decision/shadow/compare", params={"dispatch_date": B, "base_id": base.id})).json()
    assert again["notes"][0]["reason_code"] == "CHAUFFEUR"


@pytest.mark.asyncio
async def test_shadow_la_copie_recolle_les_volumes_decoupes(db_session, site):
    from app.models.volume import Volume
    from app.services.shadow_service import capture_snapshot

    base, pdvs = site
    for e in (12, 8):
        db_session.add(Volume(pdv_id=pdvs[0].id, date=B, dispatch_date=B, dispatch_time="14:00", eqp_count=e,
                              temperature_class="SEC", base_origin_id=base.id, split_group_id=987654))
    await db_session.commit()
    snap = await capture_snapshot(db_session, B, base.id)
    assert snap.volume_count == 1 and snap.total_eqp == 20
    # Rien n'a changé : pas de nouvelle copie
    assert (await capture_snapshot(db_session, B, base.id)).id == snap.id


# ── Garde-fou facturation : le shadow n'écrit rien d'exploitable ──────────

@pytest.mark.asyncio
async def test_shadow_ne_touche_ni_tournees_ni_volumes(client, db_session, test_region, site):
    """Dominic : « il ne faut pas que ce shadow modifie ou impacte la
    facturation ». La pré-facturation ne lit que les tournées : le shadow ne
    doit créer aucune tournée et ne modifier aucun volume."""
    from sqlalchemy import func, select

    from app.models.tour import Tour
    from app.models.volume import Volume

    base, pdvs = site
    await _contract(db_session, test_region, base)
    vols = await _volumes(db_session, base, pdvs[:3], 10)
    before_tours = (await db_session.execute(select(func.count(Tour.id)).where(Tour.base_id == base.id))).scalar()
    before = {v.id: (float(v.eqp_count), v.tour_id) for v in vols}
    base_id = base.id

    assert (await client.post("/api/aide-decision/shadow/run", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 2}})).json()["status"] == "DONE"
    assert (await client.post("/api/aide-decision/simulate", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 2}})).status_code == 200

    db_session.expire_all()
    assert (await db_session.execute(select(func.count(Tour.id)).where(Tour.base_id == base_id))).scalar() == before_tours
    rows = (await db_session.execute(select(Volume.id, Volume.eqp_count, Volume.tour_id).where(Volume.id.in_(list(before))))).all()
    assert {r.id: (float(r.eqp_count), r.tour_id) for r in rows} == before


# ── Valider le plan de l'outil ───────────────────────────────────────────

@pytest.mark.asyncio
async def test_valider_une_tournee_de_l_outil_la_met_dans_le_cycle_normal(client, db_session, test_region, site):
    """« Valider les tournées de façon individuelle ou l'ensemble […] cela doit
    repasser dans le cycle normal ; le delta si pas validé doit être faisable
    manuellement. »"""
    from sqlalchemy import select

    from app.models.tour import Tour
    from app.models.volume import Volume

    base, pdvs = site
    for _ in range(2):
        await _contract(db_session, test_region, base)
    await _volumes(db_session, base, pdvs, 20)          # 120 EQC : 3 tournées
    sim = (await client.post("/api/aide-decision/simulate", json={
        "dispatch_date": B, "base_id": base.id, "overrides": {"time_limit_seconds": 4}})).json()
    tours = sim["plan"]["tours"]
    assert len(tours) == 3
    base_id = base.id

    # On ne valide que la première
    resp = await client.post("/api/aide-decision/adopt", json={"dispatch_date": B, "base_id": base.id, "tours": [tours[0]]})
    assert resp.status_code == 200, resp.text
    r = resp.json()["results"][0]
    assert r["status"] == "SCHEDULED", r
    # Revalider la même proposition : refusée proprement (volumes déjà pris)
    again = (await client.post("/api/aide-decision/adopt", json={"dispatch_date": B, "base_id": base_id, "tours": [tours[0]]})).json()
    assert again["results"][0]["status"] == "REFUSED"

    db_session.expire_all()
    t = (await db_session.execute(select(Tour).where(Tour.id == r["tour_id"]))).scalar_one()
    assert t.origin == "OUTIL" and t.departure_time and t.contract_id and t.total_cost
    vids = [int(v[0]) for s in tours[0]["stops"] for v in s["volumes"]]
    assert {x for (x,) in (await db_session.execute(select(Volume.tour_id).where(Volume.id.in_(vids)))).all()} == {t.id}
    # Le reste est toujours libre pour la planification manuelle
    free = (await db_session.execute(select(Volume.id).where(
        Volume.base_origin_id == base_id, Volume.dispatch_date == B, Volume.tour_id.is_(None)))).all()
    assert len(free) == 6 - len(vids)



@pytest.mark.asyncio
async def test_rapport_pdf_du_jour(client, db_session, test_region, site):
    """Routine du 10/12 : comparatif PDF avec cases à compléter, sans perdre
    les calculs précédents (relancer = nouveau calcul, l'ancien reste)."""
    from sqlalchemy import func, select

    from app.models.shadow import ShadowRun

    base, pdvs = site
    base_id = base.id
    await _contract(db_session, test_region, base)
    await _volumes(db_session, base, pdvs[:3], 10)
    r1 = await client.post("/api/aide-decision/shadow/reports", json={"dispatch_date": B, "base_id": base_id})
    assert r1.status_code == 200, r1.text
    pdf = await client.get(f"/api/aide-decision/shadow/reports/{r1.json()['id']}/pdf")
    assert pdf.status_code == 200 and pdf.content[:4] == b"%PDF"
    r2 = await client.post("/api/aide-decision/shadow/reports", json={"dispatch_date": B, "base_id": base_id, "rerun": True})
    assert r2.status_code == 200
    runs = (await db_session.execute(select(func.count(ShadowRun.id)).where(ShadowRun.base_id == base_id))).scalar()
    assert runs == 2
    lst = (await client.get("/api/aide-decision/shadow/reports", params={"date_from": B, "date_to": B})).json()
    assert len([x for x in lst if x["base_id"] == base_id]) == 2


@pytest.mark.asyncio
async def test_parametres_cdc_par_temperature_et_bloc_par_base(client, db_session, site):
    """Dominic (10/12) : « pour la partie cahier des charges il faut prévoir frais
    sec gel ; base : un bloc par base ; pas de pénalité »."""
    from app.services.planning_model import load_params

    base, _pdvs = site
    base_id = base.id
    r = await client.put("/api/aide-decision/params", json={
        "values": {"deadline_day_offset_gel": 1, "non_sas_deadline_frais": "08:00"},
        "bases": {str(base_id): {"prep_start_time": "06:00", "semi_preloaded": False}},
    })
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["values"]["deadline_day_offset_gel"] == 1
    assert data["bases"][str(base_id)]["prep_start_time"] == "06:00"
    assert "late_cost_per_minute" not in data["values"]          # plus de « pénalité » réglable
    p_base = await load_params(db_session, base_id=base_id)
    p_common = await load_params(db_session)
    assert p_base.prep_start_time == "06:00" and p_base.semi_preloaded is False
    assert p_common.prep_start_time == "05:00"
    assert p_base.cdc("GEL")[0] == 1 and p_base.cdc("FRAIS")[2] == "08:00" and p_base.cdc("SEC") == (2, "06:00", "09:00")
    # Retour au réglage commun pour la base, puis remise à zéro des réglages communs
    await client.put("/api/aide-decision/params", json={
        "values": {"deadline_day_offset_gel": 2, "non_sas_deadline_frais": "09:00"},
        "bases": {str(base_id): {"prep_start_time": "", "semi_preloaded": ""}},
    })
    assert (await load_params(db_session, base_id=base_id)).prep_start_time == "05:00"
