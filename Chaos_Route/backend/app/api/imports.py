"""Routes Import CSV/Excel / Import API routes."""

import io
from datetime import time as dt_time

from fastapi import APIRouter, Depends, UploadFile, File, HTTPException, Query
from sqlalchemy import select, inspect, func, delete as sa_delete, update as sa_update
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import get_db
from app.models.country import Country
from app.models.region import Region
from app.models.base_logistics import BaseLogistics
from app.models.pdv import PDV
from app.models.supplier import Supplier
from app.models.volume import Volume
from app.models.contract import Contract
from app.models.distance_matrix import DistanceMatrix
from app.models.km_tax import KmTax
from app.models.cnuf_temperature import CnufTemperature
from app.models.tour import Tour
from app.models.tour_manifest_line import TourManifestLine
from app.models.user import User
from app.services.import_service import ImportService
from app.api.deps import require_permission

router = APIRouter()

# Mapping entité -> modèle SQLAlchemy / Entity to model mapping
ENTITY_MODEL_MAP = {
    "countries": Country,
    "regions": Region,
    "bases": BaseLogistics,
    "pdvs": PDV,
    "suppliers": Supplier,
    "volumes": Volume,
    "contracts": Contract,
    "distances": DistanceMatrix,
    "km-tax": KmTax,
    "cnuf-temperatures": CnufTemperature,
}

# Champs obligatoires par entité / Required fields per entity
REQUIRED_FIELDS = {
    "countries": {"name", "code"},
    "regions": {"name", "country_id"},
    "bases": {"code", "name", "region_id"},
    "pdvs": {"code", "name", "type", "region_id"},
    "suppliers": {"code", "name", "region_id"},
    "volumes": {"pdv_id", "date", "eqp_count", "base_origin_id"},
    "contracts": {"code", "transporter_name", "region_id"},
    "distances": {"origin_type", "origin_id", "destination_type", "destination_id", "distance_km", "duration_minutes"},
    "km-tax": {"origin_type", "origin_id", "destination_type", "destination_id", "tax_per_km"},
    "cnuf-temperatures": {"cnuf", "filiale", "temperature_type"},
}

_NA_VALUES = {"#n/a", "#na", "n/a", "na", "#ref!", "#value!", "#div/0!", "-", "null", "none", "nan"}

_PDV_TYPE_ALIASES = {
    "express": "EXPRESS",
    "contact": "CONTACT",
    "super": "SUPER_ALIMENTAIRE",
    "super alimentaire": "SUPER_ALIMENTAIRE",
    "super_alimentaire": "SUPER_ALIMENTAIRE",
    "super generaliste": "SUPER_GENERALISTE",
    "super_generaliste": "SUPER_GENERALISTE",
    "hyper": "HYPER",
    "hypermarche": "HYPER",
    "hypermarché": "HYPER",
    "netto": "NETTO",
    "drive": "DRIVE",
    "urbain proxi": "URBAIN_PROXI",
    "urbain_proxi": "URBAIN_PROXI",
    "proxi": "URBAIN_PROXI",
}


def _coerce_value(val, field_name: str):
    """Convertir les valeurs selon le nom du champ / Coerce values based on field name."""
    if val is None or val == "":
        return None

    # Gérer les types natifs openpyxl avant str() / Handle native openpyxl types before str()
    from datetime import datetime as dt_datetime, date as dt_date
    if isinstance(val, dt_datetime):
        return val.strftime("%Y-%m-%d")
    if isinstance(val, dt_date):
        return val.isoformat()
    if isinstance(val, dt_time):
        return val.strftime("%H:%M")

    s = str(val).strip()
    if s == "" or s.lower() in _NA_VALUES:
        return None

    if field_name.startswith("has_") or field_name.startswith("provides_") or field_name == "is_available":
        return s.lower() in ("true", "1", "yes", "oui", "vrai")

    int_fields = {"country_id", "region_id", "pdv_id", "base_origin_id", "contract_id",
                  "capacity_eqp", "capacity_weight_kg", "nb_colis", "nb_supports",
                  "dock_time_minutes", "unload_time_per_eqp_minutes",
                  "sas_sec_capacity_eqc", "sas_frais_capacity_eqc", "sas_gel_capacity_eqc",
                  "origin_id", "destination_id",
                  "duration_minutes", "sequence_order"}
    if field_name in int_fields:
        try:
            return int(float(s))
        except ValueError:
            return s

    float_fields = {"latitude", "longitude", "fixed_cost", "cost_per_km", "cost_per_hour",
                    "min_hours_per_day", "min_km_per_day", "consumption_coefficient",
                    "weight_kg", "volume_m3", "distance_km", "total_km", "total_cost", "tax_per_km",
                    "sas_sec_surface_m2", "sas_frais_surface_m2", "sas_gel_surface_m2",
                    "eqp_count"}
    if field_name in float_fields:
        try:
            return float(s.replace(",", "."))
        except ValueError:
            return None

    # Nettoyer les préfixes d'enum Python (ex: "TemperatureClass.SEC" -> "SEC")
    # Strip Python enum class prefixes
    if "." in s and s.split(".", 1)[0].replace("_", "").isalpha():
        s = s.split(".", 1)[1]

    return s


async def _build_region_lookup(db: AsyncSession) -> dict[str, int]:
    """Construire un cache nom_région -> id / Build region name -> id lookup cache."""
    result = await db.execute(select(Region.id, Region.name))
    return {name.strip().lower(): rid for rid, name in result.all()}


def _resolve_region_id(value, region_lookup: dict[str, int]) -> int | None:
    """Résoudre region_id / Resolve region_id from numeric ID or region name."""
    if value is None:
        return None
    if isinstance(value, int):
        return value
    s = str(value).strip()
    try:
        return int(float(s))
    except (ValueError, TypeError):
        pass
    return region_lookup.get(s.lower())


UNIQUE_KEY_FIELDS = {
    "countries": "code",
    "regions": None,
    "bases": "code",
    "pdvs": "code",
    "suppliers": "code",
    "contracts": "code",
    "volumes": None,
    "distances": None,
    "km-tax": None,
    "cnuf-temperatures": None,
}


async def _find_existing(db: AsyncSession, model_class, unique_field: str, value) -> object | None:
    """Chercher un enregistrement existant / Find existing record by unique key."""
    col = getattr(model_class, unique_field, None)
    if col is None:
        return None
    result = await db.execute(select(model_class).where(col == value))
    return result.scalar_one_or_none()


async def _build_code_lookup(db: AsyncSession) -> dict[str, tuple[str, int]]:
    """Construire un cache code -> (type, id) / Build code -> (type, db_id) lookup.
    Ajoute des variantes sans zéros initiaux pour gérer _coerce_value qui int() les codes.
    Adds zero-stripped variants to handle _coerce_value int() conversion of codes.
    """
    lookup: dict[str, tuple[str, int]] = {}
    for model, etype in [(PDV, "PDV"), (BaseLogistics, "BASE"), (Supplier, "SUPPLIER")]:
        result = await db.execute(select(model.id, model.code))
        for db_id, code in result.all():
            key = str(code).strip().lower()
            lookup[key] = (etype, db_id)
            # Variante sans zéros initiaux / Zero-stripped variant
            stripped = key.lstrip("0")
            if stripped and stripped not in lookup:
                lookup[stripped] = (etype, db_id)
    return lookup


def _resolve_pdv_type(value) -> str | None:
    """Résoudre le type de PDV via alias / Resolve PDV type via aliases."""
    if value is None:
        return None
    s = str(value).strip()
    if s.upper() in ("EXPRESS", "CONTACT", "SUPER_ALIMENTAIRE", "SUPER_GENERALISTE", "HYPER", "NETTO", "DRIVE", "URBAIN_PROXI"):
        return s.upper()
    return _PDV_TYPE_ALIASES.get(s.lower())


def _normalize_code(raw) -> str | None:
    """Normaliser un code matrice pour le lookup DB / Normalize matrix code for DB lookup.
    La matrice peut avoir 80, la DB peut avoir 080 → on compare sans zéros initiaux.
    """
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or s.lower() == "x":
        return None
    try:
        return str(int(float(s)))
    except (ValueError, TypeError):
        return s.lower()


def _time_to_minutes(val) -> int | None:
    """Convertir datetime.time ou timedelta en minutes / Convert time value to minutes."""
    if val is None:
        return None
    if isinstance(val, dt_time):
        return val.hour * 60 + val.minute + round(val.second / 60)
    # openpyxl peut renvoyer un timedelta / openpyxl may return timedelta
    from datetime import timedelta
    if isinstance(val, timedelta):
        total = int(val.total_seconds())
        return total // 60
    # Valeur numérique brute (fraction de jour Excel) / Raw numeric value (Excel day fraction)
    if isinstance(val, (int, float)):
        total_minutes = round(val * 24 * 60)
        return total_minutes
    s = str(val).strip()
    if not s or s.lower() == "x":
        return None
    # Tenter HH:MM:SS ou HH:MM / Try HH:MM:SS or HH:MM
    parts = s.split(":")
    if len(parts) >= 2:
        try:
            h, m = int(parts[0]), int(parts[1])
            sec = int(parts[2]) if len(parts) > 2 else 0
            return h * 60 + m + round(sec / 60)
        except ValueError:
            pass
    return None


def _refuse_tenantless_import(user) -> None:
    """Refuser un import par un compte sans société (superadmin/consolidation,
    get_user_tenant_id=None) : les lignes cloisonnées seraient créées tenant_id=NULL
    (invisibles à tous, puis aspirées vers le tenant par défaut au démarrage) —
    l'incident du 2026-06-22. On impose un compte rattaché à la société cible. /
    Block imports by a tenant-less account (would create NULL-tenant orphan rows)."""
    from app.api.deps import get_user_tenant_id
    if get_user_tenant_id(user) is None:
        raise HTTPException(
            status_code=400,
            detail=(
                "Import refusé : votre compte n'est rattaché à aucune société (superadmin). "
                "Connectez-vous avec un compte de la société cible pour importer ces données, "
                "sinon elles seraient invisibles aux utilisateurs."
            ),
        )


@router.post("/time-matrix")
async def import_time_matrix(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_permission("imports-exports", "create")),
):
    """
    Importer une matrice carrée de temps de trajet (Excel).
    Import a square travel-time matrix from Excel.

    Format attendu / Expected format:
    - Ligne 1 (header) : colonnes D+ = codes numériques des points
    - Ligne 2 : labels (ignorée)
    - Lignes 3+ : colonne A = code, colonnes D+ = temps (datetime.time)
    """
    if not file.filename or not file.filename.lower().endswith((".xlsx", ".xls")):
        raise HTTPException(status_code=400, detail="Only .xlsx files are supported")

    # Garde anti-orphelins tenant (distance_matrix est cloisonné) / anti-orphan guard
    _refuse_tenantless_import(user)

    content = await file.read()

    import openpyxl
    from io import BytesIO

    try:
        wb = openpyxl.load_workbook(BytesIO(content), data_only=True)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Error reading Excel file: {e}")

    ws = wb.active
    if ws is None:
        raise HTTPException(status_code=400, detail="No active worksheet found")

    # 1. Lire les codes en header (ligne 1, colonnes D+) / Read header codes (row 1, cols D+)
    header_codes: list[str | None] = []
    for col_idx in range(4, ws.max_column + 1):  # D = col 4
        raw = ws.cell(row=1, column=col_idx).value
        header_codes.append(_normalize_code(raw))

    # 2. Construire le lookup code -> (type, db_id) / Build code lookup
    code_lookup = await _build_code_lookup(db)

    # Ajouter des variantes sans/avec zéros / Add variants without/with leading zeros
    extended_lookup: dict[str, tuple[str, int]] = {}
    for code_key, val in code_lookup.items():
        extended_lookup[code_key] = val
        # Sans zéros initiaux / Without leading zeros
        stripped = code_key.lstrip("0")
        if stripped and stripped not in extended_lookup:
            extended_lookup[stripped] = val
        # Avec zéros (3 chiffres) / With zeros (3 digits)
        try:
            padded = str(int(code_key)).zfill(3)
            if padded not in extended_lookup:
                extended_lookup[padded] = val
        except ValueError:
            pass

    def resolve_code(code: str | None) -> tuple[str, int] | None:
        """Résoudre un code matrice vers (type, id) / Resolve matrix code to (type, id)."""
        if code is None:
            return None
        for variant in [code, code.lstrip("0"), code.zfill(3)]:
            found = extended_lookup.get(variant)
            if found:
                return found
        return None

    # 3. Parser les données (lignes 3+) / Parse data rows (row 3+)
    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []

    for row_idx in range(3, ws.max_row + 1):
        row_code_raw = ws.cell(row=row_idx, column=1).value
        row_code = _normalize_code(row_code_raw)
        if row_code is None:
            continue

        row_resolved = resolve_code(row_code)
        if row_resolved is None:
            errors.append(f"Row {row_idx}: unknown code '{row_code_raw}' in column A")
            skipped += 1
            continue

        row_type, row_id = row_resolved

        for col_offset, col_code in enumerate(header_codes):
            if col_code is None:
                continue

            col_resolved = resolve_code(col_code)
            if col_resolved is None:
                continue

            col_type, col_id = col_resolved

            # Ignorer la diagonale / Skip diagonal
            if row_type == col_type and row_id == col_id:
                continue

            cell_val = ws.cell(row=row_idx, column=4 + col_offset).value
            minutes = _time_to_minutes(cell_val)
            if minutes is None:
                continue

            # Chercher l'entrée existante (bidirectionnelle) / Find existing entry (bidirectional)
            result = await db.execute(
                select(DistanceMatrix).where(
                    DistanceMatrix.origin_type == row_type,
                    DistanceMatrix.origin_id == row_id,
                    DistanceMatrix.destination_type == col_type,
                    DistanceMatrix.destination_id == col_id,
                )
            )
            existing = result.scalar_one_or_none()

            if not existing:
                result = await db.execute(
                    select(DistanceMatrix).where(
                        DistanceMatrix.origin_type == col_type,
                        DistanceMatrix.origin_id == col_id,
                        DistanceMatrix.destination_type == row_type,
                        DistanceMatrix.destination_id == row_id,
                    )
                )
                existing = result.scalar_one_or_none()

            if existing:
                if existing.duration_minutes != minutes:
                    existing.duration_minutes = minutes
                    updated += 1
                else:
                    skipped += 1
            else:
                db.add(DistanceMatrix(
                    origin_type=row_type,
                    origin_id=row_id,
                    destination_type=col_type,
                    destination_id=col_id,
                    distance_km=0,
                    duration_minutes=minutes,
                ))
                created += 1

    if created > 0 or updated > 0:
        try:
            await db.flush()
        except Exception as e:
            await db.rollback()
            raise HTTPException(status_code=400, detail=f"Database error: {e}")

    return {
        "status": "success",
        "created": created,
        "updated": updated,
        "skipped": skipped,
        "errors": errors[:20],
        "message": f"{created} created, {updated} updated, {skipped} skipped",
    }


# ─────────────────────────────────────────────────────────────────────────────
# Retour des numéros de tournée Infolog (#104)
# ─────────────────────────────────────────────────────────────────────────────
#
# Le numéro de tournée CMRO n'est pas exploitable par Infolog : c'est Infolog
# qui attribue le sien, après encodage. Jusqu'ici ce numéro restait dans le WMS
# et dans un fichier Excel partagé, donc CMRO ne savait pas, pour une tournée
# donnée, sous quel numéro elle existait en aval — et la traçabilité s'arrêtait
# au milieu de la chaîne. Le champ `Tour.wms_tour_code` existait déjà (il
# alimente l'ERT, le n° mission et l'extraction de facturation) mais n'était
# renseigné qu'au coup par coup, à l'import du manifeste d'UNE tournée, bien
# plus tard dans le processus.
#
# Cet import ferme la boucle, et accepte les DEUX circuits décrits au ticket
# sans imposer d'arbitrage :
#   - le fichier WMS (TMS_vers_wms) que la macro peut compléter avec le numéro
#     attribué, une ligne par PDV ;
#   - le fichier ERT (Tournées ERT) que le trafic remplit à la main, une ligne
#     par tournée.
# Les deux portent désormais le code CMRO en colonne technique : c'est lui qui
# permet de recoller un numéro à sa tournée. / Closes the CMRO → Infolog → CMRO
# loop, accepting either file.

_ERT_HEADER_ROW = 6          # ligne des en-têtes dans l'export ERT
_ERT_FIRST_DATA_ROW = 7
_WMS_CMRO_COL = 9            # colonne I de l'export WMS (1-based)


def _clean_cell(value) -> str:
    """Valeur de cellule en texte propre / Cell value as clean text.

    Excel rend volontiers un numéro saisi à la main comme un flottant
    (« 291186.0 ») : on le ramène à l'entier, sinon le numéro stocké ne
    correspondrait à rien. / Excel renders typed numbers as floats.
    """
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def _lire_numeros_ert(ws) -> tuple[list[tuple[str, str]], list[str]]:
    """Lire (code CMRO, numéro Infolog) depuis la feuille ERT / Read ERT pairs.

    Tolérant sur l'habitude du trafic : le numéro est pris dans la colonne
    « N° Infolog » si elle est remplie, sinon dans « N° Mission » lorsque
    celle-ci a été écrasée — c'est la colonne que l'œil cherche en premier, et
    la consigne actuelle est justement d'y recopier le numéro. /
    Falls back to the "N° Mission" column when it has been overwritten.
    """
    entetes = {}
    for col in range(1, ws.max_column + 1):
        libelle = _clean_cell(ws.cell(_ERT_HEADER_ROW, col).value)
        if libelle:
            entetes[libelle.lower()] = col
    col_cmro = entetes.get("code cmro")
    col_infolog = entetes.get("n° infolog") or entetes.get("n infolog")
    col_mission = entetes.get("n° mission") or entetes.get("n mission")
    if not col_cmro:
        raise HTTPException(
            status_code=400,
            detail="Colonne « Code CMRO » absente : réexportez les tournées ERT "
                   "depuis l'ordonnancement, le fichier doit venir de CMRO.",
        )

    paires: list[tuple[str, str]] = []
    ignorees: list[str] = []
    for ligne in range(_ERT_FIRST_DATA_ROW, ws.max_row + 1):
        code = _clean_cell(ws.cell(ligne, col_cmro).value)
        if not code:
            continue
        numero = _clean_cell(ws.cell(ligne, col_infolog).value) if col_infolog else ""
        if not numero and col_mission:
            mission = _clean_cell(ws.cell(ligne, col_mission).value)
            if mission and mission != code:
                numero = mission
        if numero:
            paires.append((code, numero))
        else:
            ignorees.append(code)
    return paires, ignorees


def _lire_numeros_wms(ws) -> tuple[list[tuple[str, str]], list[str]]:
    """Lire (code CMRO, numéro Infolog) depuis la feuille WMS / Read WMS pairs.

    Une ligne par PDV : le numéro attribué est le même sur toutes les lignes
    d'une tournée, on retient la première valeur rencontrée. Le numéro est
    cherché dans la première colonne APRÈS le code CMRO qui porte une valeur —
    on ne sait pas où la macro l'écrira exactement, et imposer une colonne
    serait une contrainte de plus sur un fichier qu'on ne maîtrise pas. /
    One row per PDV; the number is looked up in the first filled column after
    the CMRO code, since the macro's exact column is not ours to dictate.
    """
    paires: dict[str, str] = {}
    sans_numero: set[str] = set()
    for ligne in range(1, ws.max_row + 1):
        code = _clean_cell(ws.cell(ligne, _WMS_CMRO_COL).value)
        if not code:
            continue
        numero = ""
        for col in range(_WMS_CMRO_COL + 1, ws.max_column + 1):
            valeur = _clean_cell(ws.cell(ligne, col).value)
            if valeur:
                numero = valeur
                break
        if numero and code not in paires:
            paires[code] = numero
        elif not numero:
            sans_numero.add(code)
    return list(paires.items()), sorted(sans_numero - set(paires))


@router.post("/tour-numbers")
async def import_tour_numbers(
    file: UploadFile = File(...),
    date: str | None = Query(None, description="Restreindre au jour de planification AAAA-MM-JJ"),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_permission("imports-exports", "create")),
):
    """Remonter les numéros de tournée Infolog dans CMRO (#104).

    Accepte indifféremment le fichier WMS (TMS_vers_wms, une ligne par PDV) et
    le fichier ERT (Tournées ERT, une ligne par tournée) : les deux portent le
    code CMRO depuis cette version, et le format est reconnu tout seul.

    Ne touche QUE `wms_tour_code`. Le code CMRO reste la clé technique de la
    tournée — il est imprimé sur les feuilles de route, encodé dans le QR
    d'affectation (#98) et référencé par les étiquettes : l'écraser casserait
    ce qui est déjà en circulation. Le numéro Infolog s'affiche partout où il
    compte (ERT, n° mission, extraction de facturation) dès qu'il est connu. /
    Only sets wms_tour_code; the CMRO code stays the technical key.
    """
    # Pas de garde anti-orphelins ici, contrairement aux autres imports : cet
    # endpoint ne CREE rien. Il met a jour un champ de tournees qui existent
    # deja et portent deja leur societe ; le filtre tenant s'applique a la
    # requete comme partout ailleurs. Refuser un superadmin l'empecherait de
    # rendre service sans rien proteger. / Nothing is created here, so the
    # anti-orphan guard would block without protecting anything.

    if not file.filename or not file.filename.lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(status_code=400, detail="Fichier .xlsx ou .xlsm attendu")

    contenu = await file.read()

    from openpyxl import load_workbook

    try:
        wb = load_workbook(io.BytesIO(contenu), data_only=True)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Fichier Excel illisible : {e}")

    ws = wb["Tours"] if "Tours" in wb.sheetnames else wb[wb.sheetnames[0]]
    est_ert = _clean_cell(ws.cell(_ERT_HEADER_ROW, 1).value).lower() == "ordre"
    if est_ert:
        paires, sans_numero = _lire_numeros_ert(ws)
        format_lu = "ERT"
    else:
        paires, sans_numero = _lire_numeros_wms(ws)
        format_lu = "WMS"

    if not paires and not sans_numero:
        raise HTTPException(
            status_code=400,
            detail="Aucune tournée reconnue dans ce fichier. Il doit provenir d'un "
                   "export CMRO (WMS Infolog ou Tournées ERT) postérieur au 09/10/2026.",
        )

    requete = select(Tour).where(Tour.code.in_([c for c, _ in paires]))
    if date:
        requete = requete.where(Tour.date == date)
    tours = {t.code: t for t in (await db.execute(requete)).scalars().all()}

    mis_a_jour: list[dict] = []
    inchanges = 0
    introuvables: list[str] = []
    for code, numero in paires:
        tour = tours.get(code)
        if tour is None:
            introuvables.append(code)
            continue
        if (tour.wms_tour_code or "") == numero:
            inchanges += 1
            continue
        mis_a_jour.append({
            "tour_code": code,
            "ancien": tour.wms_tour_code or None,
            "numero_infolog": numero,
        })
        tour.wms_tour_code = numero

    await db.flush()

    return {
        "format": format_lu,
        "updated": len(mis_a_jour),
        "unchanged": inchanges,
        "without_number": len(sans_numero),
        "not_found": introuvables[:20],
        "details": mis_a_jour[:50],
        "message": (
            f"{len(mis_a_jour)} tournee(s) mise(s) a jour, {inchanges} deja a jour, "
            f"{len(sans_numero)} sans numero, {len(introuvables)} introuvable(s)."
        ),
    }


@router.post("/manifest/{tour_id}")
async def import_manifest(
    tour_id: int,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_permission("imports-exports", "create")),
):
    """Importer manifeste WMS (.xls) pour un tour / Import WMS manifest (.xls) for a tour."""
    from app.models.tour_stop import TourStop

    # Garde anti-orphelins tenant (TourManifestLine est cloisonné) / anti-orphan guard
    _refuse_tenantless_import(user)

    tour = await db.get(Tour, tour_id)
    if not tour:
        raise HTTPException(status_code=404, detail="Tour not found")

    if not file.filename or not file.filename.lower().endswith(".xls"):
        raise HTTPException(status_code=400, detail="Only .xls files are supported")

    content = await file.read()

    import xlrd

    try:
        wb = xlrd.open_workbook(file_contents=content)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Error reading .xls file: {e}")

    ws = wb.sheet_by_index(0)

    # Extraire le n° tournée WMS depuis la ligne 2, col 0 / Extract WMS tour code from row 2
    import re
    wms_tour_code = None
    if ws.nrows > 2:
        header_text = str(ws.cell_value(2, 0)).strip()
        m = re.search(r"[Tt]ourn[ée]e\s*:\s*(\d+)", header_text)
        if m:
            wms_tour_code = m.group(1)
    if wms_tour_code:
        tour.wms_tour_code = wms_tour_code

    # Construire lookup codes PDV du tour (normalisé sans zéros) → code DB réel
    # Build lookup of tour PDV codes (zero-stripped) → actual DB code
    stop_rows = (await db.execute(
        select(TourStop.pdv_id).where(TourStop.tour_id == tour_id)
    )).scalars().all()
    pdv_rows = (await db.execute(
        select(PDV.id, PDV.code).where(PDV.id.in_(stop_rows))
    )).all() if stop_rows else []

    # Map : code normalisé (sans zéros) → code DB réel / Normalized code → real DB code
    pdv_code_map: dict[str, str] = {}
    for _, code in pdv_rows:
        clean = str(code).strip()
        pdv_code_map[clean] = clean
        stripped = clean.lstrip("0")
        if stripped:
            pdv_code_map[stripped] = clean

    # Supprimer les anciennes lignes manifeste / Delete old manifest lines
    await db.execute(
        sa_delete(TourManifestLine).where(TourManifestLine.tour_id == tour_id)
    )

    created = 0
    skipped = 0
    errors: list[str] = []

    # Lignes 5+ = données (0-indexed → row 5 = index 5) / Data rows start at row 5
    for row_idx in range(5, ws.nrows):
        try:
            pdv_code_raw = ws.cell_value(row_idx, 0)
            support_raw = ws.cell_value(row_idx, 4)
            support_label_raw = ws.cell_value(row_idx, 5)
            eqc_raw = ws.cell_value(row_idx, 12)
            nb_colis_raw = ws.cell_value(row_idx, 13)

            # Nettoyer code PDV Excel / Clean Excel PDV code
            pdv_code_excel = str(pdv_code_raw).strip()
            if not pdv_code_excel:
                continue
            # Normaliser : si c'est un nombre, enlever zéros / Normalize: strip leading zeros
            try:
                pdv_code_normalized = str(int(float(pdv_code_excel)))
            except (ValueError, TypeError):
                pdv_code_normalized = pdv_code_excel

            # Résoudre vers le vrai code DB / Resolve to real DB code
            resolved_code = pdv_code_map.get(pdv_code_normalized) or pdv_code_map.get(pdv_code_excel)
            if not resolved_code:
                skipped += 1
                errors.append(f"Ligne {row_idx + 1}: PDV {pdv_code_excel} pas dans ce tour")
                continue

            # Support number : convertir float Excel → str entier / Convert Excel float → int str
            if isinstance(support_raw, float):
                support_number = str(int(support_raw))
            else:
                support_number = str(support_raw).strip()
            if not support_number:
                continue

            # EQC et nb_colis
            try:
                eqc = float(eqc_raw) if eqc_raw != "" else 0.0
            except (ValueError, TypeError):
                eqc = 0.0
            try:
                nb_colis = int(float(nb_colis_raw)) if nb_colis_raw != "" else 0
            except (ValueError, TypeError):
                nb_colis = 0

            support_label = str(support_label_raw).strip() if support_label_raw else None

            db.add(TourManifestLine(
                tour_id=tour_id,
                pdv_code=resolved_code,
                support_number=support_number,
                support_label=support_label,
                eqc=eqc,
                nb_colis=nb_colis,
            ))
            created += 1
        except Exception as e:
            errors.append(f"Row {row_idx + 1}: {e}")

    if created > 0:
        try:
            await db.flush()
        except Exception as e:
            await db.rollback()
            raise HTTPException(status_code=400, detail=f"Database error: {e}")

        # Mettre à jour eqp_loaded + total_eqp du tour avec EQC manifeste
        # Update tour eqp_loaded + total_eqp with manifest EQC
        total_eqc = (await db.execute(
            select(func.sum(TourManifestLine.eqc)).where(TourManifestLine.tour_id == tour_id)
        )).scalar() or 0
        eqc_rounded = int(round(total_eqc))
        await db.execute(
            sa_update(Tour).where(Tour.id == tour_id).values(
                eqp_loaded=eqc_rounded, total_eqp=eqc_rounded
            )
        )

        # Somme EQC manifeste par pdv_code → UPDATE direct eqp_count des stops
        # Sum manifest EQC per pdv_code → direct SQL UPDATE stop eqp_count
        eqc_by_pdv = (await db.execute(
            select(TourManifestLine.pdv_code, func.sum(TourManifestLine.eqc))
            .where(TourManifestLine.tour_id == tour_id)
            .group_by(TourManifestLine.pdv_code)
        )).all()

        for manifest_pdv_code, eqc_total in eqc_by_pdv:
            pdv_ids = (await db.execute(
                select(PDV.id).where(func.trim(PDV.code) == manifest_pdv_code.strip())
            )).scalars().all()
            if pdv_ids:
                await db.execute(
                    sa_update(TourStop).where(
                        TourStop.tour_id == tour_id,
                        TourStop.pdv_id.in_(pdv_ids),
                    ).values(eqp_count=round(float(eqc_total), 2))
                )

        await db.flush()

    return {"created": created, "skipped": skipped, "total_rows": ws.nrows - 5, "errors": errors[:20]}


@router.post("/{entity_type}")
async def import_data(
    entity_type: str,
    file: UploadFile = File(...),
    mode: str = Query("check", description="check (default) = warn on duplicates, replace = delete existing, append = skip check"),
    dispatch_date: str | None = Query(None, description="Date de répartition (YYYY-MM-DD) — volumes only"),
    dispatch_time: str | None = Query(None, description="Heure de répartition (HH:MM) — volumes only"),
    activity_type: str | None = Query(None, description="Activité : SUIVI ou MEAV — volumes only"),
    promo_start_date: str | None = Query(None, description="Date début promo (YYYY-MM-DD) — MEAV only"),
    base_origin_id: int | None = Query(None, description="Base d'origine (ID) — SUPERLOG/override"),
    temperature_class: str | None = Query(None, description="Classe température (SEC/FRAIS/GEL) — SUPERLOG/override"),
    db: AsyncSession = Depends(get_db),
    user: User = Depends(require_permission("imports-exports", "create")),
):
    """
    Importer des données depuis un fichier CSV ou Excel.
    Import data from a CSV or Excel file.
    mode: check (détecte doublons), replace (remplace existants), append (ajoute sans vérifier)
    """
    if entity_type not in ENTITY_MODEL_MAP:
        raise HTTPException(status_code=400, detail=f"Invalid entity type. Allowed: {list(ENTITY_MODEL_MAP.keys())}")

    # Garde anti-orphelins : un compte sans tenant courant (superadmin / rôle
    # consolidation, get_user_tenant_id=None) qui importe une entité cloisonnée
    # créerait des lignes tenant_id=NULL invisibles à tous (incident du 2026-06-22)
    # et, en mode « replace », supprimerait sans filtre tenant. On impose un compte
    # rattaché à la société cible. / Block tenant-scoped imports by a tenant-less user.
    from app.models.mixins import TenantMixin
    from app.api.deps import get_user_tenant_id
    from app.database import set_session_tenant
    if issubclass(ENTITY_MODEL_MAP[entity_type], TenantMixin) and get_user_tenant_id(user) is None:
        # Compte sans tenant courant (superadmin / consolidation). Plutôt que de refuser
        # tout import (ce qui bloquait les superadmins — ticket #22), on cible SANS
        # AMBIGUÏTÉ la société de la base d'origine fournie : la base appartient à un
        # tenant, les volumes importés sont donc stampés sur CE tenant et le replace/
        # dedup y restent scopés. À défaut d'ancre fiable (pas de base d'origine), on
        # refuse (garde anti-orphelins tenant_id=NULL, incident du 2026-06-22). /
        # Resolve the unambiguous target society from the selected origin base.
        target_tenant: int | None = None
        if base_origin_id is not None:
            base = await db.get(BaseLogistics, base_origin_id)
            target_tenant = base.tenant_id if base else None
        if target_tenant is None:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Import refusé : votre compte n'est rattaché à aucune société "
                    "(superadmin) et la société cible n'a pas pu être déterminée. "
                    "Sélectionnez une base d'origine, ou connectez-vous avec un compte "
                    "de la société cible."
                ),
            )
        # Appliquer le tenant cible pour la durée de l'import : stampe les INSERT et
        # scope les lookups + le replace/DELETE sur cette seule société. / Apply the
        # target tenant so inserts are stamped and replace/lookups stay scoped.
        set_session_tenant(db, target_tenant)

    if not file.filename:
        raise HTTPException(status_code=400, detail="No file provided")

    ext = file.filename.rsplit(".", 1)[-1].lower()
    if ext not in ("csv", "xlsx", "xls"):
        raise HTTPException(status_code=400, detail="Only CSV and Excel files are supported")

    content = await file.read()
    try:
        rows = ImportService.parse_file(content, file.filename)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Error parsing file: {e}")

    if not rows:
        raise HTTPException(status_code=400, detail="No data found in file")

    region_lookup = await _build_region_lookup(db)

    # Lookups typés par entité (code -> db_id) avec variantes sans zéros
    # Typed lookups per entity (code -> db_id) with zero-stripped variants
    typed_lookups: dict[str, dict[str, int]] = {}
    if entity_type in ("distances", "km-tax", "volumes"):
        for model, etype in [(PDV, "PDV"), (BaseLogistics, "BASE"), (Supplier, "SUPPLIER")]:
            lk: dict[str, int] = {}
            result = await db.execute(select(model.id, model.code))
            for db_id, code in result.all():
                key = str(code).strip().lower()
                lk[key] = db_id
                stripped = key.lstrip("0")
                if stripped and stripped not in lk:
                    lk[stripped] = db_id
            typed_lookups[etype] = lk

    # --- Détection doublons volumes / Volume duplicate detection ---
    if entity_type == "volumes" and mode != "append":
        base_ids_in_file: set[int] = set()
        # Si base_origin_id fourni en query param → l'utiliser directement
        # If base_origin_id provided as query param → use it directly
        if base_origin_id is not None:
            base_ids_in_file.add(base_origin_id)
        base_lk = typed_lookups.get("BASE", {})
        for row in rows:
            for key, val in row.items():
                ck = key.strip().lower().replace(" ", "_")
                if ck == "base_origin_id" and val is not None:
                    code_str = str(val).strip().lower()
                    resolved = base_lk.get(code_str)
                    if not resolved:
                        try:
                            resolved = base_lk.get(str(int(float(code_str))))
                        except (ValueError, TypeError):
                            pass
                    if resolved:
                        base_ids_in_file.add(resolved)

        if base_ids_in_file:
            # Si dispatch_date fourni → détection par (dispatch_date, dispatch_time, base_origin_id)
            # If dispatch_date provided → detect by (dispatch_date, dispatch_time, base_origin_id)
            if dispatch_date:
                dup_query = select(Volume.dispatch_date, Volume.dispatch_time, Volume.base_origin_id, func.count(Volume.id)).where(
                    Volume.dispatch_date == dispatch_date,
                    Volume.base_origin_id.in_(list(base_ids_in_file)),
                )
                if dispatch_time:
                    dup_query = dup_query.where(Volume.dispatch_time == dispatch_time)
                dup_query = dup_query.group_by(Volume.dispatch_date, Volume.dispatch_time, Volume.base_origin_id)
                result = await db.execute(dup_query)
                existing_groups = result.all()
            else:
                # Fallback : détection par (date, base_origin_id) / Fallback: detect by (date, base_origin_id)
                dates_in_file: set[str] = set()
                for row in rows:
                    for key, val in row.items():
                        ck = key.strip().lower().replace(" ", "_")
                        if ck == "date" and val is not None:
                            coerced = _coerce_value(val, "date")
                            if coerced:
                                dates_in_file.add(str(coerced))
                if dates_in_file:
                    result = await db.execute(
                        select(Volume.date, Volume.base_origin_id, func.count(Volume.id))
                        .where(Volume.date.in_(list(dates_in_file)), Volume.base_origin_id.in_(list(base_ids_in_file)))
                        .group_by(Volume.date, Volume.base_origin_id)
                    )
                    existing_groups = result.all()
                else:
                    existing_groups = []

            # #116 — Volumes de ce périmètre déjà embarqués dans une tournée.
            # « Remplacer » les supprimait aussi (la FK tour_id passe à NULL côté
            # tournée) : la tournée restait affichée avec ses arrêts mais sans
            # volumes, et la supprimer ne libérait plus rien — les EQC
            # semblaient « disparaître ». On refuse donc de remplacer un
            # périmètre planifié. / Volumes of this scope already in a tour:
            # replacing them silently gutted those tours (#116).
            planned_tours: list[str] = []
            if existing_groups:
                if dispatch_date:
                    scope = [Volume.dispatch_date == dispatch_date, Volume.base_origin_id.in_(list(base_ids_in_file))]
                    if dispatch_time:
                        scope.append(Volume.dispatch_time == dispatch_time)
                else:
                    scope = [Volume.date.in_(list(dates_in_file)), Volume.base_origin_id.in_(list(base_ids_in_file))]
                planned_res = await db.execute(
                    select(Tour.code).join(Volume, Volume.tour_id == Tour.id).where(*scope).distinct()
                )
                planned_tours = sorted(planned_res.scalars().all())

            # #87 (option A retenue par Gaetan) — La journée porte déjà des
            # volumes d'AUTRES bases que celle qu'on importe : on le dit avant
            # d'écrire. Le 25/09, un import de Trazegnies était parti sur
            # Villers ; nommer les bases déjà chargées rend l'erreur visible.
            # / Warn when the day already holds volumes of other bases.
            other_bases: list[dict] = []
            if mode == "check":
                if dispatch_date:
                    day_scope = [Volume.dispatch_date == dispatch_date]
                elif dates_in_file:
                    day_scope = [Volume.date.in_(list(dates_in_file))]
                else:
                    day_scope = []
                if day_scope:
                    ob_res = await db.execute(
                        select(BaseLogistics.code, BaseLogistics.name, func.count(Volume.id))
                        .join(BaseLogistics, BaseLogistics.id == Volume.base_origin_id)
                        .where(*day_scope, Volume.base_origin_id.notin_(list(base_ids_in_file)))
                        .group_by(BaseLogistics.code, BaseLogistics.name)
                        .order_by(BaseLogistics.code)
                    )
                    other_bases = [{"base": f"{c} — {n}", "count": k} for c, n, k in ob_res.all()]
            # #87 (suite, 26/11) — Gaetan : « signaler aussi que X lignes pour la
            # base 092 sont déjà dans le système ». Le doublon exact compare
            # aussi l'HEURE de répartition : un second import du même jour à
            # une autre heure passait donc sans rien dire. On compte ici les
            # volumes déjà présents sur la MÊME base ce jour-là, toutes heures
            # confondues. / Same-base volumes already loaded that day, any time.
            same_base: list[dict] = []
            if mode == "check" and (dispatch_date or dates_in_file):
                sb_scope = [Volume.dispatch_date == dispatch_date] if dispatch_date else [Volume.date.in_(list(dates_in_file))]
                # #87 (suite, 02/12) — Gaetan : « il signale juste que 73 lignes
                # ont été importées. De quoi, aucune idée. » On ventile donc
                # aussi par classe de température (73 GEL déjà là, on importe
                # du FRAIS : pas un doublon). / Also split by temperature class.
                sb_res = await db.execute(
                    select(
                        BaseLogistics.code, BaseLogistics.name, Volume.dispatch_time,
                        Volume.temperature_class, func.count(Volume.id),
                    )
                    .join(BaseLogistics, BaseLogistics.id == Volume.base_origin_id)
                    .where(*sb_scope, Volume.base_origin_id.in_(list(base_ids_in_file)))
                    .group_by(BaseLogistics.code, BaseLogistics.name, Volume.dispatch_time, Volume.temperature_class)
                    .order_by(BaseLogistics.code, Volume.dispatch_time, Volume.temperature_class)
                )
                same_base = [
                    {
                        "base": f"{c} — {n}", "dispatch_time": t or "",
                        "temperature_class": (tc.value if hasattr(tc, "value") else tc) or "",
                        "count": k,
                    }
                    for c, n, t, tc, k in sb_res.all()
                ]
            if mode == "check" and (other_bases or same_base) and not existing_groups:
                imp_res = await db.execute(
                    select(BaseLogistics.code, BaseLogistics.name).where(BaseLogistics.id.in_(list(base_ids_in_file)))
                )
                importing = ", ".join(f"{c} — {n}" for c, n in imp_res.all())
                return {
                    "status": "base_warning",
                    "importing_base": importing,
                    "other_bases": other_bases,
                    "same_base": same_base,
                    "new_row_count": len(rows),
                    "message": " ".join(filter(None, [
                        (
                            f"Ce jour porte déjà {sum(b['count'] for b in same_base)} ligne(s) de volumes pour "
                            + ", ".join(sorted({b['base'] for b in same_base}))
                            + " (" + ", ".join(
                                f"{b['count']} {b['temperature_class'] or 'température ?'} répartition de {b['dispatch_time'] or 'heure inconnue'}"
                                for b in same_base
                            ) + ")."
                        ) if same_base else "",
                        (
                            "Ce jour porte déjà des volumes de : "
                            + ", ".join(f"{b['base']} ({b['count']})" for b in other_bases) + "."
                        ) if other_bases else "",
                        "Vérifiez la base d'origine et l'absence de doublon avant de confirmer.",
                    ])),
                }

            if existing_groups:
                if mode == "replace" and planned_tours:
                    shown = ", ".join(planned_tours[:15]) + (" …" if len(planned_tours) > 15 else "")
                    raise HTTPException(
                        status_code=409,
                        detail=(
                            f"Remplacement refusé : {len(planned_tours)} tournée(s) utilisent déjà des volumes "
                            f"de cette date et de cette base ({shown}). Les remplacer viderait ces tournées. "
                            f"Supprimez d'abord ces tournées (leurs volumes seront libérés), ou importez en mode "
                            f"« Ajouter ». / Replace refused: volumes already planned in tours."
                        ),
                    )
                if mode == "check":
                    base_result = await db.execute(
                        select(BaseLogistics.id, BaseLogistics.code, BaseLogistics.name)
                        .where(BaseLogistics.id.in_(list(base_ids_in_file)))
                    )
                    base_names = {bid: f"{code} — {name}" for bid, code, name in base_result.all()}
                    if dispatch_date:
                        existing_details = [
                            {"dispatch_date": dd or "", "dispatch_time": dt or "", "base": base_names.get(b, str(b)), "count": c}
                            for dd, dt, b, c in existing_groups
                        ]
                    else:
                        existing_details = [
                            {"date": d, "base": base_names.get(b, str(b)), "count": c}
                            for d, b, c in existing_groups
                        ]
                    total = sum(e["count"] for e in existing_details)
                    return {
                        "status": "duplicate_warning",
                        "existing": existing_details,
                        "total_existing": total,
                        "new_row_count": len(rows),
                        "planned_tours": planned_tours,
                        "other_bases": other_bases,
                        "message": f"{total} volumes existent déjà pour les mêmes dates/bases"
                        + (
                            f" — dont certains déjà planifiés dans {len(planned_tours)} tournée(s) : "
                            f"le remplacement sera refusé tant que ces tournées existent"
                            if planned_tours else ""
                        ),
                    }
                elif mode == "replace":
                    if dispatch_date:
                        del_query = sa_delete(Volume).where(
                            Volume.dispatch_date == dispatch_date,
                            Volume.base_origin_id.in_(list(base_ids_in_file)),
                        )
                        if dispatch_time:
                            del_query = del_query.where(Volume.dispatch_time == dispatch_time)
                        await db.execute(del_query)
                    else:
                        dates_in_file_list = list(dates_in_file) if dates_in_file else []
                        if dates_in_file_list:
                            await db.execute(
                                sa_delete(Volume).where(
                                    Volume.date.in_(dates_in_file_list),
                                    Volume.base_origin_id.in_(list(base_ids_in_file)),
                                )
                            )

    model_class = ENTITY_MODEL_MAP[entity_type]
    allowed_fields = set(ImportService.ENTITY_FIELDS.get(entity_type, []))
    required = REQUIRED_FIELDS.get(entity_type, set())
    unique_field = UNIQUE_KEY_FIELDS.get(entity_type)
    created = 0
    updated = 0
    skipped = 0
    errors = []

    for i, row in enumerate(rows):
        try:
            data = {}
            for key, val in row.items():
                clean_key = key.strip().lower().replace(" ", "_")
                if clean_key in allowed_fields:
                    data[clean_key] = _coerce_value(val, clean_key)

            if not data:
                skipped += 1
                continue

            if "region_id" in data and data["region_id"] is not None:
                if isinstance(data["region_id"], str):
                    resolved = _resolve_region_id(data["region_id"], region_lookup)
                    if resolved is None:
                        errors.append(f"Row {i + 2}: region '{data['region_id']}' not found in database")
                        skipped += 1
                        continue
                    data["region_id"] = resolved

            if entity_type == "pdvs" and "type" in data and data["type"] is not None:
                resolved_type = _resolve_pdv_type(data["type"])
                if resolved_type is None:
                    errors.append(f"Row {i + 2}: unknown PDV type '{data['type']}'")
                    skipped += 1
                    continue
                data["type"] = resolved_type

            if "code" in data and data["code"] is not None:
                data["code"] = str(data["code"]).strip()

            if entity_type in ("distances", "km-tax") and typed_lookups:
                for prefix in ("origin", "destination"):
                    id_key = f"{prefix}_id"
                    type_key = f"{prefix}_type"
                    raw_id = data.get(id_key)
                    if raw_id is not None:
                        code_str = str(raw_id).strip().lower()
                        # Si le type est fourni dans le CSV, utiliser le lookup typé
                        # If type is provided in CSV, use the typed lookup
                        csv_type = str(data.get(type_key, "")).strip().upper()
                        if csv_type and csv_type in typed_lookups:
                            resolved_id = typed_lookups[csv_type].get(code_str)
                            if resolved_id is not None:
                                data[type_key] = csv_type
                                data[id_key] = resolved_id
                            else:
                                errors.append(f"Row {i + 2}: unknown {csv_type} code '{raw_id}' for {id_key}")
                                skipped += 1
                                data = {}
                                break
                        else:
                            # Pas de type → chercher dans tous les lookups
                            # No type → search all lookups
                            found = False
                            for etype, lk in typed_lookups.items():
                                resolved_id = lk.get(code_str)
                                if resolved_id is not None:
                                    data[type_key] = etype
                                    data[id_key] = resolved_id
                                    found = True
                                    break
                            if not found:
                                errors.append(f"Row {i + 2}: unknown code '{raw_id}' for {id_key}")
                                skipped += 1
                                data = {}
                                break
                if not data:
                    continue

            # Volumes : résoudre pdv_id et base_origin_id par code (lookups typés)
            # Volumes: resolve pdv_id and base_origin_id from code (typed lookups)
            if entity_type == "volumes" and typed_lookups:
                fk_map = {"pdv_id": "PDV", "base_origin_id": "BASE"}
                for fk_field, fk_type in fk_map.items():
                    raw_val = data.get(fk_field)
                    if raw_val is not None:
                        code_str = str(raw_val).strip().lower()
                        resolved_id = typed_lookups[fk_type].get(code_str)
                        if resolved_id is not None:
                            data[fk_field] = resolved_id
                        else:
                            errors.append(f"Row {i + 2}: unknown {fk_type} code '{raw_val}' for {fk_field}")
                            skipped += 1
                            data = {}
                            break
                if not data:
                    continue

            # Injecter les métadonnées dans chaque volume importé
            # Inject metadata into each imported volume
            if entity_type == "volumes":
                if dispatch_date:
                    data["dispatch_date"] = dispatch_date
                    # SUPERLOG : utiliser dispatch_date comme date si absente / Use dispatch_date as date if missing
                    if "date" not in data or data["date"] is None:
                        data["date"] = dispatch_date
                if dispatch_time:
                    data["dispatch_time"] = dispatch_time
                if activity_type:
                    data["activity_type"] = activity_type
                if promo_start_date:
                    data["promo_start_date"] = promo_start_date
                if base_origin_id is not None:
                    data["base_origin_id"] = base_origin_id
                if temperature_class:
                    data["temperature_class"] = temperature_class

            missing = [f for f in required if f not in data or data[f] is None]
            if missing:
                errors.append(f"Row {i + 2}: missing required fields: {', '.join(missing)}")
                skipped += 1
                continue

            existing = None
            if unique_field and unique_field in data and data[unique_field] is not None:
                existing = await _find_existing(db, model_class, unique_field, data[unique_field])
            elif entity_type == "distances":
                result = await db.execute(
                    select(DistanceMatrix).where(
                        DistanceMatrix.origin_type == data.get("origin_type"),
                        DistanceMatrix.origin_id == data.get("origin_id"),
                        DistanceMatrix.destination_type == data.get("destination_type"),
                        DistanceMatrix.destination_id == data.get("destination_id"),
                    )
                )
                existing = result.scalar_one_or_none()
            elif entity_type == "km-tax":
                result = await db.execute(
                    select(KmTax).where(
                        KmTax.origin_type == data.get("origin_type"),
                        KmTax.origin_id == data.get("origin_id"),
                        KmTax.destination_type == data.get("destination_type"),
                        KmTax.destination_id == data.get("destination_id"),
                    )
                )
                existing = result.scalar_one_or_none()

            if existing:
                for k, v in data.items():
                    if k != unique_field:
                        setattr(existing, k, v)
                updated += 1
            else:
                obj = model_class(**data)
                db.add(obj)
                created += 1
        except Exception as e:
            errors.append(f"Row {i + 2}: {e}")
            skipped += 1

    if created > 0 or updated > 0:
        try:
            await db.flush()
        except Exception as e:
            await db.rollback()
            raise HTTPException(status_code=400, detail=f"Database error during import: {e}")

    return {
        "status": "success",
        "created": created,
        "updated": updated,
        "skipped": skipped,
        "total_rows": len(rows),
        "errors": errors[:20],
        "message": f"{created} created, {updated} updated, {skipped} skipped (out of {len(rows)} rows)",
    }
