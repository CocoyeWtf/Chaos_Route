"""Modèle Tournée / Tour model."""

import enum

from sqlalchemy import Boolean, Enum, ForeignKey, Index, Integer, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base
from app.models.mixins import TenantMixin
from app.models.contract import VehicleType


class TourStatus(str, enum.Enum):
    """Statut de la tournée / Tour status."""
    DRAFT = "DRAFT"
    VALIDATED = "VALIDATED"
    IN_PROGRESS = "IN_PROGRESS"
    RETURNING = "RETURNING"
    COMPLETED = "COMPLETED"


class TourType(str, enum.Enum):
    """Nature de la tournée / Tour nature.

    LIVRAISON = tournée de livraison classique (PDV + volumes).
    Les autres natures sont encodées et prises en compte (planning, coût si
    contrat) mais ne sont pas des livraisons : pas de contrôle volume/température.
    ENLEVEMENT/VIDANGES peuvent avoir des arrêts PDV ; DEPLACEMENT_BASE/GARAGE
    n'en ont pas (destination libre).
    """
    LIVRAISON = "LIVRAISON"
    ENLEVEMENT = "ENLEVEMENT"          # Reprise / pickup
    VIDANGES = "VIDANGES"              # Collecte de vidanges (contenants vides)
    DEPLACEMENT_BASE = "DEPLACEMENT_BASE"  # Déplacement camion sur/entre base(s)
    GARAGE = "GARAGE"                  # Envoi au garage / atelier
    TRANSFERT_PDV = "TRANSFERT_PDV"    # Transfert de marchandises d'un PDV à un autre
    ENLEVEMENT_DEDIE = "ENLEVEMENT_DEDIE"  # Enlèvement dédié chez un fournisseur (distancier)
    # Navette inter-bases belges (#43). Transporte des VOLUMES d'une base vers
    # une autre pour qu'ils en repartent : Trazegnies -> Villers, expédition
    # depuis Villers. Distincte du simple déplacement de véhicule, qui ne
    # transporte rien, et de l'enlèvement ERT entre Avion et Gosselies, que
    # Samuel exclut explicitement du périmètre.
    NAVETTE = "NAVETTE"


# Natures sans livraison (pas de contrôle volume/température, arrêts optionnels) /
# Non-delivery natures
NON_DELIVERY_TYPES = {
    TourType.ENLEVEMENT, TourType.VIDANGES, TourType.DEPLACEMENT_BASE,
    TourType.GARAGE, TourType.TRANSFERT_PDV, TourType.ENLEVEMENT_DEDIE,
    # La navette (#43) transporte bien des volumes, mais elle ne LIVRE pas : il
    # n'y a ni PDV ni controle de temperature a son bord, et le melange sec dans
    # une tournee frais y est admis — Samuel : « c'est possible, il faut que
    # l'application accepte, mais que ce soit signale ». Elle rejoint donc les
    # natures sans livraison. / A shuttle carries volumes but delivers nothing.
    TourType.NAVETTE,
}
# Natures de type reprise (collecte PDV, comme l'ancien is_pickup_tour) / Pickup-like natures
PICKUP_TYPES = {TourType.ENLEVEMENT, TourType.VIDANGES}


def return_base_of(tour: "Tour") -> int:
    """Base sur laquelle la tournée se termine réellement (#64).

    Un seul endroit décide de la règle « rien de précisé = retour sur la base
    de départ », pour que le kilométrage, l'horaire de retour et la taxe km la
    lisent tous de la même façon. / The tour's actual return base.
    """
    return tour.return_base_id or tour.base_id


def navette_destination_of(tour: "Tour") -> int:
    """Base où la navette DÉPOSE sa marchandise (#43, #123).

    Navette simple : elle s'y termine (`return_base_id`). Navette aller-retour :
    elle y passe (`navette_via_base_id`) puis revient sur sa base de départ.
    / Where the navette unloads: the via base of a round trip, else its end.
    """
    return tour.navette_via_base_id or return_base_of(tour)


class Tour(Base, TenantMixin):
    __tablename__ = "tours"
    __table_args__ = (
        Index("ix_tours_base_date", "base_id", "date"),
        Index("ix_tours_status", "status"),
        Index("ix_tours_contract_id", "contract_id"),
        Index("ix_tours_delivery_date", "delivery_date"),
    )

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    date: Mapped[str] = mapped_column(String(10), nullable=False)  # YYYY-MM-DD
    # Tournee construite a l'avance, en attente d'une date (#92).
    #
    # Gaetan : « les tours Gosselies-MEA sont faits le vendredi de la S-1. Lors
    # de la creation des tours on dit a CMRO d'envoyer ces tours dans un "pot",
    # et lorsqu'on planifie un jour X de la S-0 on integre un ou des tours a la
    # bonne date. »
    #
    # La tournee garde une `date` — celle du jour ou elle a ete construite, pour
    # ne pas rendre la colonne nullable et casser tout ce qui la lit — mais elle
    # est tenue hors des listes du jour tant que ce drapeau est leve. En sortir
    # consiste a lui donner sa vraie date. / Built ahead, awaiting a date.
    pooled: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False,
    )
    code: Mapped[str] = mapped_column(String(30), unique=True, nullable=False)
    vehicle_type: Mapped[VehicleType | None] = mapped_column(Enum(VehicleType))
    capacity_eqp: Mapped[int | None] = mapped_column(Integer)
    contract_id: Mapped[int | None] = mapped_column(ForeignKey("contracts.id"), nullable=True)
    departure_time: Mapped[str | None] = mapped_column(String(5))  # HH:MM
    return_time: Mapped[str | None] = mapped_column(String(5))  # HH:MM
    total_km: Mapped[float | None] = mapped_column(Numeric(10, 2))
    total_duration_minutes: Mapped[int | None] = mapped_column(Integer)
    total_eqp: Mapped[float | None] = mapped_column(Numeric(10, 2))  # EQP fractionnaire (somme eqp_count)
    total_cost: Mapped[float | None] = mapped_column(Numeric(12, 2))
    total_weight_kg: Mapped[float | None] = mapped_column(Numeric(10, 2))
    # Poids total du tour (saisi par le postier) / Total tour weight (entered by dispatcher)
    status: Mapped[TourStatus] = mapped_column(Enum(TourStatus), default=TourStatus.DRAFT)
    base_id: Mapped[int] = mapped_column(ForeignKey("bases_logistics.id"), nullable=False)
    # Base de retour quand elle diffère de la base de départ (#64) : un
    # chauffeur parti de Villers peut recharger à Trazegnies et y terminer.
    # NULL = retour sur la base de départ, le cas général, de sorte que les
    # tournées existantes gardent exactement le même calcul. /
    # Return base when it differs from the departure base; NULL = same base.
    return_base_id: Mapped[int | None] = mapped_column(
        ForeignKey("bases_logistics.id"), nullable=True
    )
    # Enlèvement fournisseur en fin de tournée de livraison (#74) : le camion
    # livre ses PDV, pousse chez Avion ou Saint-Feuillien, puis rentre. Ce
    # n'est pas un enlèvement dédié (celui-là part à vide de la base) et ce
    # n'est pas un arrêt de livraison : aucun volume, aucun EQC. On le porte
    # sur la tournée plutôt qu'en arrêt, parce qu'il se place toujours après
    # le dernier PDV et avant le retour. / Final supplier pickup on a delivery
    # tour: no volumes, always between the last PDV and the return leg.
    final_pickup_supplier_id: Mapped[int | None] = mapped_column(
        ForeignKey("suppliers.id"), nullable=True
    )
    # Temps sur place chez le fournisseur. NULL = temps de quai par défaut :
    # un chargement chez Avion et un chez Bister ne durent pas pareil.
    final_pickup_duration_minutes: Mapped[int | None] = mapped_column(Integer)
    # Validation MANUELLE de l'enlevement par le chauffeur (#57).
    # Samuel : « il doit valider manuellement, mais pas de QR code a
    # scanner ». Le #74 avait pose l'enlevement dans le calcul des
    # horaires, des km et du cout, mais il n'apparaissait nulle part :
    # ni sur la feuille de route, ni dans l'application du chauffeur.
    # / Manual confirmation by the driver; no QR to scan.
    final_pickup_done_at: Mapped[str | None] = mapped_column(String(32))

    # Arrivee d'une navette (#43). Samuel, question 3 : « une fois arrivee
    # seulement ». Tant que cet horodatage est vide, les volumes restent
    # planifiables sur leur base d'origine ; une fois pose, ils ne le sont plus
    # que sur la base d'arrivee. On ne bascule pas a la construction : une
    # navette qui ne part jamais ne doit pas avoir deplace de marchandise.
    navette_arrived_at: Mapped[str | None] = mapped_column(String(32))
    # Navette aller-retour (#123) : base desservie avant de revenir. Gaetan :
    # « la navette part de Gosselies jusqu'à Villers mais revient à Gosselies ».
    # Vide = navette simple, qui se termine sur `return_base_id`.
    navette_via_base_id: Mapped[int | None] = mapped_column(ForeignKey("bases_logistics.id"), nullable=True)
    delivery_date: Mapped[str | None] = mapped_column(String(10))  # YYYY-MM-DD — date de livraison
    temperature_type: Mapped[str | None] = mapped_column(String(10))  # SEC|FRAIS|GEL|BI_TEMP|TRI_TEMP
    is_pickup_tour: Mapped[bool] = mapped_column(Boolean, default=False)
    # Nature de la tournée. Nullable en base (migration sûre), rétro-rempli LIVRAISON.
    tour_type: Mapped["TourType | None"] = mapped_column(Enum(TourType), nullable=True, default=TourType.LIVRAISON)
    # Destination libre pour les tours hors-livraison (garage, base cible, note)
    destination: Mapped[str | None] = mapped_column(String(150))
    # Fournisseur cible pour un enlèvement dédié (ENLEVEMENT_DEDIE) — point
    # d'enlèvement dans le distancier, fonctionne comme un PDV / Target supplier
    # for a dedicated pickup, a distancier pickup point that behaves like a PDV.
    supplier_id: Mapped[int | None] = mapped_column(ForeignKey("suppliers.id"), nullable=True)
    bypass_support_rules: Mapped[bool] = mapped_column(Boolean, default=False)  # Desactive le controle support/base pour cette tournee
    # Priorité manuelle d'ordonnancement (1..n) saisie au moment de planifier ;
    # départage les tours à même heure de départ. NULL = non prioritaire (en dernier).
    # Priorité d'ordonnancement, DÉCIMALE (#29) : l'agent trafic intercale une
    # tournée entre la 2 et la 3 en saisissant 2,5, sans renuméroter les autres.
    # La colonne était un entier ; elle a été élargie en numeric(8,2) par une
    # migration manuelle (la migration de démarrage n'altère pas les types).
    # / Decimal scheduling priority so a tour can be slotted between two others.
    priority: Mapped[float | None] = mapped_column(Numeric(8, 2))
    # Origine de la tournée (10/12) : None = construite à la main ; « OUTIL » =
    # proposée par l'aide à la décision et validée par un RCAM. Sert à mesurer
    # la part du plan de l'outil réellement adoptée. / Tour origin.
    origin: Mapped[str | None] = mapped_column(String(20), nullable=True)

    # Champs opérationnels / Operational fields — datetime-local YYYY-MM-DDTHH:MM
    driver_name: Mapped[str | None] = mapped_column(String(100))
    # Code chauffeur Infolog (code_infolog du BaseDriver) figé au moment de la
    # planification, pour l'export WMS Infolog / Driver Infolog code captured at
    # scheduling time for the Infolog WMS export.
    driver_code_infolog: Mapped[str | None] = mapped_column(String(30))
    driver_arrival_time: Mapped[str | None] = mapped_column(String(16))
    loading_end_time: Mapped[str | None] = mapped_column(String(16))
    barrier_exit_time: Mapped[str | None] = mapped_column(String(16))
    barrier_entry_time: Mapped[str | None] = mapped_column(String(16))
    km_departure: Mapped[int | None] = mapped_column(Integer)  # km compteur départ / odometer at departure
    km_return: Mapped[int | None] = mapped_column(Integer)  # km compteur retour / odometer at return
    remarks: Mapped[str | None] = mapped_column(Text)

    # Champs opérationnels postier / Dispatcher operational fields
    loader_code: Mapped[str | None] = mapped_column(String(20))
    loader_name: Mapped[str | None] = mapped_column(String(100))
    trailer_number: Mapped[str | None] = mapped_column(String(30))
    dock_door_number: Mapped[str | None] = mapped_column(String(10))
    trailer_ready_time: Mapped[str | None] = mapped_column(String(16))
    # Heure a laquelle le ZUR est disponible a quai (#45, #46).
    #
    # La premiere mouture lisait « ZUR a quai » sur `trailer_ready_time`, la
    # mise a disposition de la SEMI. Samuel a corrige : « ZUR designe un circuit
    # de preparation a part, different des autres. Il peut etre disponible sur
    # le quai pour chargement avant, ou apres, ou en meme temps que le reste de
    # la preparation classique. C'est un type de palette special. »
    #
    # C'est donc un troisieme jalon, independant de la semi comme de la
    # preparation generale — et c'est tout l'interet du code couleur du #46 :
    # distinguer « preparation finie, ZUR pas encore la » de « ZUR la,
    # preparation en retard ». Saisi par le postier.
    # / ZUR is a separate preparation circuit, not the trailer.
    zur_ready_time: Mapped[str | None] = mapped_column(String(16))
    # EQC reellement charges. Passe de entier a decimal (#47) : le postier
    # charge des demi-EQC et saisissait 12 pour 12,5. La colonne est migree en
    # numeric(10,2) au demarrage par `_migrate_column_types`. / Decimal EQC.
    eqp_loaded: Mapped[float | None] = mapped_column(Numeric(10, 2))
    departure_signal_time: Mapped[str | None] = mapped_column(String(16))
    wms_tour_code: Mapped[str | None] = mapped_column(String(30))

    # Temperatures relevees par le postier / Temperatures recorded by dispatcher
    trailer_ready_temp: Mapped[float | None] = mapped_column(Numeric(5, 1))  # °C a la mise a dispo semi
    loading_end_temp: Mapped[float | None] = mapped_column(Numeric(5, 1))    # °C en fin de chargement

    # Vehicules propres affectes au tour / Own vehicles assigned to tour
    # vehicle_id = vehicule principal (porteur seul, ou semi-remorque dans un ensemble)
    # tractor_id = tracteur (seulement pour les ensembles tracteur+semi)
    # Si NULL → vehicule preste (du transporteur, pas dans notre parc)
    vehicle_id: Mapped[int | None] = mapped_column(ForeignKey("vehicles.id"))
    tractor_id: Mapped[int | None] = mapped_column(ForeignKey("vehicles.id"))

    # Champs suivi mobile / Mobile tracking fields
    driver_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    device_assignment_id: Mapped[int | None] = mapped_column(ForeignKey("device_assignments.id"))
    actual_return_time: Mapped[str | None] = mapped_column(String(32))  # ISO 8601

    # Relations
    contract: Mapped["Contract | None"] = relationship(back_populates="tours")
    # La tournée a désormais deux liens vers une base (départ et retour, #64) :
    # il faut dire explicitement lequel porte la relation, sinon SQLAlchemy ne
    # peut plus choisir. / Two FKs to bases now: name the one this relation uses.
    base: Mapped["BaseLogistics"] = relationship(
        back_populates="tours", foreign_keys=[base_id]
    )
    return_base: Mapped["BaseLogistics | None"] = relationship(
        foreign_keys=[return_base_id]
    )
    vehicle: Mapped["Vehicle | None"] = relationship(foreign_keys=[vehicle_id])
    tractor: Mapped["Vehicle | None"] = relationship(foreign_keys=[tractor_id])
    supplier: Mapped["Supplier | None"] = relationship(foreign_keys=[supplier_id])
    final_pickup_supplier: Mapped["Supplier | None"] = relationship(
        foreign_keys=[final_pickup_supplier_id]
    )
    stops: Mapped[list["TourStop"]] = relationship(
        back_populates="tour", cascade="all, delete-orphan", order_by="TourStop.sequence_order"
    )
    surcharges: Mapped[list["TourSurcharge"]] = relationship(
        back_populates="tour", cascade="all, delete-orphan"
    )
    driver_user: Mapped["User | None"] = relationship(foreign_keys=[driver_user_id])
    device_assignment: Mapped["DeviceAssignment | None"] = relationship(foreign_keys=[device_assignment_id])

    def __repr__(self) -> str:
        return f"<Tour {self.code} - {self.date}>"
