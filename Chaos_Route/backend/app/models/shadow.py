"""Planification « shadow » / Shadow planning.

Dominic (10/12) : « chaque jour les volumes sont chargés. Il faudrait avoir un
doublon de cette data dans un endroit caché. On laisse les RCAM faire les
tours en manuel. Ensuite on compare les tours réalisés par l'outil avec les
tours créés par les RCAM : qui est le plus performant, où sont les écarts,
obtenir des explications sur les écarts, puis ajuster l'optimiseur. »

- ShadowSnapshot : copie figée des volumes d'une journée de répartition et
  d'une base, prise à l'import, AVANT que les RCAM n'y touchent. Personne ne la
  modifie ; on peut y rejouer l'optimiseur autant de fois que l'on veut.
- ShadowRun : une résolution de l'optimiseur sur une copie (paramètres, tours
  proposés, indicateurs). Invisible des RCAM : rien n'est créé dans `tours`.
- ShadowGapNote : explication d'un écart (code raison + commentaire), saisie
  par un RCAM ou le pilote, pour ajuster l'optimiseur.

Aucune de ces tables n'est lue par les écrans d'exploitation : elles ne
peuvent rien casser de ce qui fonctionne.
"""

from sqlalchemy import DateTime, ForeignKey, Integer, LargeBinary, String, Text, Float, func
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base
from app.models.mixins import TenantMixin


class ShadowSnapshot(Base, TenantMixin):
    __tablename__ = "shadow_snapshots"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    dispatch_date: Mapped[str] = mapped_column(String(10), nullable=False, index=True)
    base_id: Mapped[int] = mapped_column(ForeignKey("bases_logistics.id"), nullable=False, index=True)
    # IMPORT (automatique) | MANUAL
    trigger: Mapped[str] = mapped_column(String(20), default="IMPORT")
    # Volumes figés (JSON) : [{volume_id, pdv_id, eqp_count, weight_kg, nb_colis,
    # temperature_class, dispatch_time, preparation_end}]
    volumes_json: Mapped[str] = mapped_column(Text, nullable=False)
    volume_count: Mapped[int] = mapped_column(Integer, default=0)
    total_eqp: Mapped[float] = mapped_column(Float, default=0)
    created_by: Mapped[str | None] = mapped_column(String(150))
    created_at: Mapped[str | None] = mapped_column(DateTime, server_default=func.now())


class ShadowRun(Base, TenantMixin):
    __tablename__ = "shadow_runs"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    snapshot_id: Mapped[int] = mapped_column(ForeignKey("shadow_snapshots.id", ondelete="CASCADE"), nullable=False, index=True)
    dispatch_date: Mapped[str] = mapped_column(String(10), nullable=False, index=True)
    base_id: Mapped[int] = mapped_column(ForeignKey("bases_logistics.id"), nullable=False, index=True)
    solver_version: Mapped[str] = mapped_column(String(20), default="v2")
    # PENDING | RUNNING | DONE | ERROR
    status: Mapped[str] = mapped_column(String(10), default="PENDING")
    params_json: Mapped[str | None] = mapped_column(Text)
    # Tournées proposées et indicateurs (JSON) / Proposed tours and KPIs
    result_json: Mapped[str | None] = mapped_column(Text)
    kpis_json: Mapped[str | None] = mapped_column(Text)
    error: Mapped[str | None] = mapped_column(Text)
    duration_seconds: Mapped[float | None] = mapped_column(Float)
    created_by: Mapped[str | None] = mapped_column(String(150))
    created_at: Mapped[str | None] = mapped_column(DateTime, server_default=func.now())
    finished_at: Mapped[str | None] = mapped_column(DateTime)


class ShadowGapNote(Base, TenantMixin):
    __tablename__ = "shadow_gap_notes"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    dispatch_date: Mapped[str] = mapped_column(String(10), nullable=False, index=True)
    base_id: Mapped[int] = mapped_column(ForeignKey("bases_logistics.id"), nullable=False)
    run_id: Mapped[int | None] = mapped_column(ForeignKey("shadow_runs.id", ondelete="SET NULL"))
    # Sujet de l'écart : code tournée RCAM, ou code PDV / Tour code or PDV code
    subject: Mapped[str | None] = mapped_column(String(60))
    # Raison normalisée (cf. GAP_REASONS) / Normalised reason
    reason_code: Mapped[str] = mapped_column(String(40), nullable=False)
    comment: Mapped[str | None] = mapped_column(Text)
    author: Mapped[str | None] = mapped_column(String(150))
    created_at: Mapped[str | None] = mapped_column(DateTime, server_default=func.now())


# Raisons d'écart proposées aux RCAM (liste courte, complétée au fil de l'eau)
GAP_REASONS: dict[str, str] = {
    "INFO_MAGASIN": "Information magasin (appel, travaux, accès)",
    "CHAUFFEUR": "Disponibilité / préférence chauffeur",
    "MOYEN_INDISPO": "Moyen indisponible (panne, absence transporteur)",
    "HABITUDE_PDV": "Habitude du PDV / relation client",
    "QUAI_BASE": "Contrainte de quai ou de chargement à la base",
    "PREP_EN_RETARD": "Préparation en retard / volumes arrivés tard",
    "DONNEE_FAUSSE": "Donnée fausse dans l'outil (distance, fenêtre, gabarit…)",
    "OUTIL_MEILLEUR": "L'outil a raison, à reprendre",
    "AUTRE": "Autre (préciser)",
}


class ShadowReport(Base, TenantMixin):
    """Rapport PDF quotidien « outil vs RCAM » (10/12, demande de Dominic : une
    routine qui chaque jour compare, édite un PDF avec des cases à compléter par
    les RCAM). Les copies et résultats restent en base : on peut relancer
    l'optimiseur avec d'autres réglages et régénérer le rapport."""
    __tablename__ = "shadow_reports"

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    dispatch_date: Mapped[str] = mapped_column(String(10), nullable=False, index=True)
    base_id: Mapped[int] = mapped_column(ForeignKey("bases_logistics.id"), nullable=False, index=True)
    run_id: Mapped[int | None] = mapped_column(ForeignKey("shadow_runs.id", ondelete="SET NULL"))
    # AUTO (routine quotidienne) | MANUAL
    trigger: Mapped[str] = mapped_column(String(20), default="AUTO")
    pdf: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    summary_json: Mapped[str | None] = mapped_column(Text)
    created_by: Mapped[str | None] = mapped_column(String(150))
    created_at: Mapped[str | None] = mapped_column(DateTime, server_default=func.now())
