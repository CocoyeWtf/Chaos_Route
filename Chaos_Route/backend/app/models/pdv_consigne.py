"""Consignes magasin / Store instructions.

Dominic (10/12) : « prendre en considération les infos magasins. Parfois ils
appellent pour dire travaux donc accessibilité à certaines heures, etc. » et
« pouvoir dire livrer au plus tôt même si plus cher, ou autoriser une
livraison plus tardive si demande du PDV ».

Une consigne vaut pour un PDV, sur une période (date de début, date de fin
facultative), éventuellement certains jours de la semaine et une seule
température. Elle sert deux fois :
- en manuel, elle s'affiche en alerte là où l'on construit et ordonnance ;
- l'optimiseur (aide à la décision, mode shadow) la lit comme une contrainte
  (créneau interdit / imposé, échéance repoussée) ou une pénalité (au plus tôt).
"""

import enum

from sqlalchemy import Boolean, DateTime, Enum, ForeignKey, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base
from app.models.mixins import TenantMixin


class ConsigneKind(str, enum.Enum):
    """Nature de la consigne / Instruction kind."""
    # Pas de livraison entre time_start et time_end (travaux, marché, fermeture…)
    BLOCKED_WINDOW = "BLOCKED_WINDOW"
    # Livrer uniquement entre time_start et time_end
    ONLY_WINDOW = "ONLY_WINDOW"
    # Le PDV accepte une livraison plus tardive : échéance repoussée à time_end
    LATE_OK = "LATE_OK"
    # Livrer au plus tôt, même si plus cher
    EARLY_PRIORITY = "EARLY_PRIORITY"
    # Information sans effet sur le calcul (accès, interlocuteur…)
    INFO = "INFO"


class PdvConsigne(Base, TenantMixin):
    __tablename__ = "pdv_consignes"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    pdv_id: Mapped[int] = mapped_column(ForeignKey("pdvs.id", ondelete="CASCADE"), nullable=False, index=True)
    kind: Mapped[ConsigneKind] = mapped_column(Enum(ConsigneKind, name="consigne_kind"), nullable=False)
    # Période d'effet (jour de LIVRAISON) / Effective period (delivery day)
    date_from: Mapped[str] = mapped_column(String(10), nullable=False)
    date_to: Mapped[str | None] = mapped_column(String(10))           # vide = sans fin
    # Jours concernés « LUN,MAR,… » ; vide = tous / Weekdays, empty = all
    weekdays: Mapped[str | None] = mapped_column(String(40))
    # SEC / FRAIS / GEL ; vide = toutes / empty = all
    temperature_class: Mapped[str | None] = mapped_column(String(10))
    time_start: Mapped[str | None] = mapped_column(String(5))          # HH:MM
    time_end: Mapped[str | None] = mapped_column(String(5))            # HH:MM
    note: Mapped[str | None] = mapped_column(Text)
    # Origine : APPEL_MAGASIN, MAIL, VISITE, AUTRE
    source: Mapped[str | None] = mapped_column(String(30))
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_by: Mapped[str | None] = mapped_column(String(150))
    created_at: Mapped[str | None] = mapped_column(DateTime, server_default=func.now())
    updated_at: Mapped[str | None] = mapped_column(DateTime, server_default=func.now(), onupdate=func.now())

    pdv: Mapped["PDV"] = relationship()  # noqa: F821

    def __repr__(self) -> str:
        return f"<PdvConsigne {self.kind.value} pdv={self.pdv_id} {self.date_from}>"


WEEKDAYS_FR = ["LUN", "MAR", "MER", "JEU", "VEN", "SAM", "DIM"]


def consigne_applies(c: "PdvConsigne", day: str, temperature_class: str | None = None) -> bool:
    """La consigne s'applique-t-elle à ce jour (YYYY-MM-DD) et cette température ?"""
    from datetime import date as _date

    if not c.active:
        return False
    if c.date_from and day < c.date_from:
        return False
    if c.date_to and day > c.date_to:
        return False
    if c.weekdays:
        wd = WEEKDAYS_FR[_date.fromisoformat(day).weekday()]
        if wd not in {w.strip().upper() for w in c.weekdays.split(",") if w.strip()}:
            return False
    if c.temperature_class and temperature_class and c.temperature_class != temperature_class:
        return False
    return True

