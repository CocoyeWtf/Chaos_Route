"""Retours de Gaetan du 27/11 au 03/12 (#87, #122, #125, #127, #128, #129).

Chaque test verrouille une demande formulée sur le board, citée en tête.
"""

import io
import uuid

import pytest
import pytest_asyncio
from openpyxl import load_workbook


def _sfx() -> str:
    return uuid.uuid4().hex[:6].upper()


@pytest_asyncio.fixture
async def base(db_session, test_region):
    from app.models.base_logistics import BaseLogistics

    b = BaseLogistics(code=f"B{_sfx()}", name="Villers", region_id=test_region.id)
    db_session.add(b)
    await db_session.commit()
    await db_session.refresh(b)
    return b


async def _contract(db_session, region, **over):
    from app.models.contract import Contract

    c = Contract(code=over.pop("code", f"C{_sfx()}"), transporter_name="SITTAM",
                 region_id=region.id, **over)
    db_session.add(c)
    await db_session.commit()
    await db_session.refresh(c)
    return c


async def _tour(db_session, base, **over):
    from app.models.tour import Tour, TourStatus

    t = Tour(code=over.pop("code", f"T{_sfx()}"), date=over.pop("date", "2026-12-02"),
             base_id=base.id, status=over.pop("status", TourStatus.DRAFT), **over)
    db_session.add(t)
    await db_session.commit()
    await db_session.refresh(t)
    return t


async def _pdv(db_session, region, code=None):
    from app.models.pdv import PDV, PDVType

    p = PDV(code=code or f"P{_sfx()}", name="PDV", type=PDVType.HYPER, region_id=region.id)
    db_session.add(p)
    await db_session.commit()
    await db_session.refresh(p)
    return p


# ── #127 — Export WMS : code Infolog du presté ───────────────────────────────

@pytest.mark.asyncio
async def test_127_un_preste_sort_avec_le_code_infolog_du_contrat(client, db_session, test_region, base):
    """« On planifie le code 115 (Sittam1) qui a le code long 08000115 (pour le
    WMS) mais […] export vers WMS impossible » : la colonne C n'était remplie
    que pour un chauffeur base."""
    from app.models.tour_stop import TourStop

    contrat = await _contract(db_session, test_region, code=f"115{_sfx()}", vehicle_code=f"08{_sfx()}",
                              vehicle_name="SITTAM 01")
    tour = await _tour(db_session, base, contract_id=contrat.id, departure_time="09:00",
                       delivery_date="2026-12-03")
    pdv = await _pdv(db_session, test_region)
    db_session.add(TourStop(tour_id=tour.id, pdv_id=pdv.id, sequence_order=1, eqp_count=10))
    await db_session.commit()

    resp = await client.get("/api/exports/wms-infolog", params={"date": "2026-12-02", "base_id": base.id})
    assert resp.status_code == 200, resp.text
    rows = list(load_workbook(io.BytesIO(resp.content))["Export"].iter_rows(values_only=True))
    assert rows[0][2] == contrat.vehicle_code
    assert resp.headers.get("X-Wms-Tours-Sans-Chauffeur", "") == ""


@pytest.mark.asyncio
async def test_127_le_code_du_chauffeur_base_reste_prioritaire(client, db_session, test_region, base):
    from app.api.exports import wms_driver_code
    from app.models.tour import Tour

    c = await _contract(db_session, test_region, vehicle_code=f"08{_sfx()}")
    assert wms_driver_code(Tour(driver_code_infolog="08000016", contract_id=c.id, contract=c)) == "08000016"
    # Parc propre (tracteur) sans chauffeur : pas de code inventé
    assert wms_driver_code(Tour(tractor_id=1, contract_id=None)) is None


# ── #129 — Tour surprise : date de livraison ─────────────────────────────────

@pytest.mark.asyncio
async def test_129_la_date_de_livraison_est_enregistree_a_la_creation(client, base):
    """« Une fois qu'on le valide, CMRO indique que le tour a bien été validé
    MAIS il n'apparaît nulle part car cette date n'apparaît pas. »"""
    resp = await client.post("/api/tours/", json={
        "date": "2026-12-02", "code": f"S-{_sfx()}", "base_id": base.id,
        "departure_time": "05:00", "delivery_date": "2026-12-03", "stops": [],
    })
    assert resp.status_code == 201, resp.text
    assert resp.json()["delivery_date"] == "2026-12-03"

    resp = await client.get("/api/tours/", params={"delivery_date": "2026-12-03", "base_id": base.id})
    assert resp.json()[0]["code"].startswith("S-")


# ── #125 — Envoyer au pot depuis l'ordonnancement ────────────────────────────

@pytest.mark.asyncio
async def test_125_envoyer_au_pot_les_tournees_non_ordonnancees(client, db_session, test_region, base):
    """« Si on oublie de cocher la case "envoyer au pot" lors de la
    construction on ne sait pas rattraper le coup dans l'ordo. »"""
    a_planifier = await _tour(db_session, base)
    c = await _contract(db_session, test_region)
    planifiee = await _tour(db_session, base, contract_id=c.id, departure_time="08:00")

    resp = await client.post("/api/tours/pooled/send", json={"tour_ids": [a_planifier.id, planifiee.id]})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["sent"] == [a_planifier.code]
    assert [r["tour_code"] for r in data["refused"]] == [planifiee.code]

    pot = (await client.get("/api/tours/pooled", params={"base_id": base.id})).json()
    assert {t["id"] for t in pot["tours"]} == {a_planifier.id}
    jour = (await client.get("/api/tours/", params={"date": "2026-12-02", "base_id": base.id})).json()
    assert a_planifier.id not in {t["id"] for t in jour}


# ── #122 — Semi courte VDV ───────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_122_une_semi_avec_semi_courte_dispo_est_proposee(client, db_session, test_region, base):
    """« Nous avons le transporteur VDV sur Gosselies qui dispose d'une semi
    courte. Tous les moyens de transport de VDV peuvent rouler avec cette
    semi. Ce n'est pas paramétrable dans la fiche contrat. »"""
    from app.models.contract import VehicleType

    vdv = await _contract(db_session, test_region, vehicle_type=VehicleType.SEMI, short_semi_available=True)
    autre = await _contract(db_session, test_region, vehicle_type=VehicleType.SEMI)

    resp = await client.get("/api/tours/available-contracts", params={
        "date": "2026-12-03", "base_id": base.id, "vehicle_type": "SEMI_COURTE",
    })
    assert resp.status_code == 200, resp.text
    ids = {c["id"] for c in resp.json()}
    assert vdv.id in ids
    assert autre.id not in ids


@pytest.mark.asyncio
async def test_122_le_pdv_semi_courte_accepte_la_semi_vdv(db_session, test_region):
    """Le contrôle de gabarit doit voir ce qui se présente au PDV : la semi
    courte, pas le type « SEMI » du contrat."""
    from app.api.tours import _check_vehicle_type_compatibility
    from app.models.contract import VehicleType

    pdv = await _pdv(db_session, test_region)
    pdv.allowed_vehicle_types = "SEMI_COURTE|PORTEUR"
    await db_session.commit()
    vdv = await _contract(db_session, test_region, vehicle_type=VehicleType.SEMI, short_semi_available=True)
    stops = [{"pdv_id": pdv.id, "sequence_order": 1, "eqp_count": 10}]
    assert await _check_vehicle_type_compatibility(db_session, stops, vdv, "SEMI_COURTE") == []
    assert await _check_vehicle_type_compatibility(db_session, stops, vdv, "SEMI") != []


# ── #128 / #131 — Feuille de travail ─────────────────────────────────────────

@pytest.mark.asyncio
async def test_128_filtres_jour_de_prestation_et_non_ordonnancees(client, db_session, base):
    """La feuille lit les tournées par jour de livraison (± 1 jour pour les
    postes de nuit) et celles encore à ordonnancer des dernières répartitions."""
    j3 = await _tour(db_session, base, delivery_date="2026-12-03", departure_time="09:00")
    j4 = await _tour(db_session, base, delivery_date="2026-12-04", departure_time="05:00")
    j6 = await _tour(db_session, base, delivery_date="2026-12-06", departure_time="05:00")
    a_ordo = await _tour(db_session, base, date="2026-12-01")

    r = await client.get("/api/tours/", params={
        "delivery_date_from": "2026-12-03", "delivery_date_to": "2026-12-05", "base_id": base.id,
    })
    assert {t["id"] for t in r.json()} == {j3.id, j4.id}
    assert j6.id not in {t["id"] for t in r.json()}

    r = await client.get("/api/tours/", params={
        "date_from": "2026-11-27", "date_to": "2026-12-04", "scheduled": False, "base_id": base.id,
    })
    assert {t["id"] for t in r.json()} == {a_ordo.id}


@pytest.mark.asyncio
async def test_128_durees_estimees_sur_une_plage_de_repartitions(client, db_session, base):
    resp = await client.get("/api/tours/estimated-durations", params={"date_from": "2026-11-27", "date_to": "2026-12-04"})
    assert resp.status_code == 200, resp.text
    resp = await client.get("/api/tours/estimated-durations")
    assert resp.status_code == 422
