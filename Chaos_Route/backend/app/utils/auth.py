"""
Utilitaires d'authentification / Authentication utilities.
Hashing de mots de passe et gestion des tokens JWT.
Password hashing and JWT token management.
"""

import uuid
from datetime import datetime, timedelta, timezone

import bcrypt
import jwt
from jwt import InvalidTokenError

from app.config import settings

# Constantes des ressources et actions / Resource and action constants
RESOURCES = [
    "dashboard",
    "countries",
    "bases",
    "pdvs",
    "suppliers",
    "volumes",
    "contracts",
    "distances",
    "base-activities",
    "parameters",
    # Prix carburant : ressource à part (#24). Elle relevait de « parameters »,
    # qui ouvre aussi les paramètres généraux ET le journal d'audit : donner
    # l'accès aux prix du carburant à un rôle d'exploitation lui donnait bien
    # plus que demandé. / Fuel prices: own resource, was lumped with settings.
    "fuel-prices",
    "tour-planning",
    "tour-history",
    "operations",
    "guard-post",
    "imports-exports",
    "users",
    "roles",
    "loaders",
    "devices",
    "tracking",
    "support-types",
    "pickup-requests",
    "aide-decision",
    "surcharges",
    "surcharge-types",
    "declarations",
    "vehicles",
    "inspections",
    "fleet",
    "reports",
    "consignment-movements",
    "carriers",
    "waybill-archives",
    "pdv-stock",
    "base-container-stock",
    "supplier-pickups",
    "collection-requests",
    "temperature",
    "booking-appros",
    "booking-gate",
    "booking-reception",
    "cnuf-temperatures",
    "beer-consignments",
    "container-anomalies",
    "bottle-sorting",
    "base-drivers",
    "tour-stop-modify",
    "tour-unschedule",  # Retirer la planification d'un tour (transport, pas le postier)
    # #43 / #75 (Gaetan, 09/12 : « solution (b) ») — Forcer un moyen de
    # transport que la fiche PDV refuse, ou qui ne correspond pas au gabarit
    # prévu pour la tournée. Un droit plutôt qu'un mot de passe partagé : on
    # sait qui a forcé. / Force a vehicle type the PDV refuses.
    "vehicle-override",
    # Consignes magasin (10/12) : travaux, créneau imposé, livraison tardive
    # acceptée, au plus tôt. Lues par la planification manuelle et l'optimiseur.
    "pdv-consignes",
    # Board de tickets (#102). La ressource etait deja lue par le code
    # (`require_permission("tickets", "update")`) mais absente de cette liste :
    # aucun role ne pouvait donc la porter, et le board restait ouvert a tout
    # utilisateur authentifie. Elle est desormais cochable, ce qui permet de le
    # fermer aux profils PDV. / The resource was already enforced in code but
    # not listed here, so no role could hold it.
    "tickets",
    # Bandeaux de rappel à la connexion (#108). Ils visaient tout porteur de la
    # permission métier (tour-history:read, fuel-prices:update) : Postier,
    # SPDV, Bêta Testeur les recevaient. Samuel les veut sur les seuls R-Cam :
    # destinataires désignés par ce droit, cochable dans la matrice. /
    # Login reminder banners: explicit audience, R-Cam only by default.
    "reminders",
    "consolidation",  # Multi-tenance : lève le cloisonnement tenant (lecture multi-société)
]
ACTIONS = ["read", "create", "update", "delete"]


def hash_password(password: str) -> str:
    """Hasher un mot de passe / Hash a password."""
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Vérifier un mot de passe / Verify a password."""
    return bcrypt.checkpw(plain_password.encode("utf-8"), hashed_password.encode("utf-8"))


def create_access_token(user_id: int) -> str:
    """Créer un access token JWT / Create a JWT access token.

    Porte un `jti` unique pour permettre la révocation serveur (STIME A4).
    """
    expire = datetime.now(timezone.utc) + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    payload = {"sub": str(user_id), "type": "access", "exp": expire, "jti": uuid.uuid4().hex}
    return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def create_refresh_token(user_id: int) -> str:
    """Créer un refresh token JWT / Create a JWT refresh token (avec jti révocable)."""
    expire = datetime.now(timezone.utc) + timedelta(days=settings.REFRESH_TOKEN_EXPIRE_DAYS)
    payload = {"sub": str(user_id), "type": "refresh", "exp": expire, "jti": uuid.uuid4().hex}
    return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def create_mfa_token(user_id: int) -> str:
    """Jeton intermédiaire MFA (5 min, usage unique via jti) / Interim MFA token (STIME B7)."""
    expire = datetime.now(timezone.utc) + timedelta(minutes=5)
    payload = {"sub": str(user_id), "type": "mfa", "exp": expire, "jti": uuid.uuid4().hex}
    return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def create_reset_token(user_id: int) -> str:
    """Créer un token de réinitialisation mot de passe (15 min) / Create a password reset token."""
    expire = datetime.now(timezone.utc) + timedelta(minutes=15)
    payload = {"sub": str(user_id), "type": "reset", "exp": expire}
    return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def decode_token(token: str) -> dict | None:
    """Décoder un token JWT / Decode a JWT token. Returns None if invalid."""
    try:
        return jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
    except InvalidTokenError:
        return None
