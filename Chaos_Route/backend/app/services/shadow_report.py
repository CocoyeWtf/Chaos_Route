"""Rapport PDF quotidien « outil vs RCAM » / Daily shadow comparison PDF.

Dominic (10/12) : « une routine qui chaque jour regarde le plan de tour réalisé
par les RCAM, fait tourner l'optimiseur (sans perdre la data : pouvoir relancer
des simulations pour ajuster nos paramétrages) et édite un PDF avec un
comparatif et des cases à compléter pour avoir les explications des RCAM ».

Le PDF : indicateurs côte à côte (mêmes règles), moyens utilisés, écarts à
expliquer avec cases à cocher et lignes à remplir, liste des tournées des deux
plans, réglages utilisés. Rien n'est écrit dans les tournées ni les volumes.
"""

from __future__ import annotations

import io
import json
import logging
from datetime import date as _date, datetime, timedelta

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.base_logistics import BaseLogistics
from app.models.shadow import GAP_REASONS, ShadowReport, ShadowRun
from app.services import shadow_service

log = logging.getLogger(__name__)

ORANGE = colors.HexColor("#f97316")
GREY = colors.HexColor("#6b7280")
LIGHT = colors.HexColor("#f3f4f6")


def _eur(v) -> str:
    return "—" if v is None else f"{round(v):,} €".replace(",", " ")


def _pct(v) -> str:
    return "—" if v is None else f"{round(v * 100)} %"


def _hm(label: str | None) -> str:
    """« 2026-12-10 05:40 » -> « 10/12 05:40 »"""
    if not label:
        return "—"
    d, t = label.split(" ")
    return f"{d[8:10]}/{d[5:7]} {t}"


def build_pdf(cmp_: dict, base: BaseLogistics, generated_at: datetime) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=landscape(A4), leftMargin=12 * mm, rightMargin=12 * mm,
                            topMargin=12 * mm, bottomMargin=12 * mm,
                            title=f"Comparatif outil RCAM {base.code} {cmp_['dispatch_date']}")
    ss = getSampleStyleSheet()
    h1 = ParagraphStyle("h1", parent=ss["Heading1"], fontSize=16, textColor=ORANGE, spaceAfter=4)
    h2 = ParagraphStyle("h2", parent=ss["Heading2"], fontSize=12, spaceBefore=8, spaceAfter=4)
    body = ParagraphStyle("b", parent=ss["BodyText"], fontSize=8.5, leading=10.5)
    small = ParagraphStyle("s", parent=body, fontSize=7.5, leading=9, textColor=GREY)
    cell = ParagraphStyle("c", parent=body, fontSize=7.5, leading=9)
    d = cmp_["dispatch_date"]
    dd = f"{d[8:10]}/{d[5:7]}/{d[0:4]}"
    rk, ok = cmp_["rcam"]["kpis"], cmp_["outil"]["kpis"]
    story = [
        Paragraph(f"Plan de tour du {dd} — base {base.code} {base.name} : RCAM / outil", h1),
        Paragraph(
            f"Généré le {generated_at.strftime('%d/%m/%Y %H:%M')} — copie des volumes n°{cmp_['snapshot_id']}, "
            f"calcul n°{cmp_['run_id']}. Les deux plans sont notés avec les mêmes règles (distancier, temps, coûts, "
            "cahier des charges). Aucune tournée n'a été créée ni modifiée.", small),
        Spacer(1, 4),
    ]

    # 1. Indicateurs / KPIs
    rows = [["Indicateur", "RCAM", "Outil", "Écart (outil - RCAM)"]]

    def line(label, key, fmt, lower_better=True):
        a, b = rk.get(key), ok.get(key)
        delta = (b - a) if isinstance(a, (int, float)) and isinstance(b, (int, float)) else None
        if delta is None or abs(delta) < 1e-9:
            dtxt = "="
        elif fmt is _pct:
            dtxt = f"{'+' if delta > 0 else ''}{round(delta * 100)} pts"
        elif fmt is _eur:
            dtxt = f"{'+' if delta > 0 else '-'}{_eur(abs(delta))}"
        else:
            dtxt = f"{'+' if delta > 0 else ''}{round(delta, 1):g}"
        rows.append([label, fmt(a), fmt(b), dtxt])
        if delta not in (None, 0):
            good = delta < 0 if lower_better else delta > 0
            return good
        return None

    num = lambda v: "—" if v is None else f"{v:g}"  # noqa: E731
    marks = [
        line("Coût total", "cost_total", _eur),
        line("  dont termes fixes", "cost_fixed", _eur),
        line("  dont km + carburant", "cost_km", _eur),
        line("  dont taxe km", "cost_tax", _eur),
        line("  dont heures sup", "cost_overtime", _eur),
        line("Coût par EQC (€)", "cost_per_eqp", num),
        line("Tournées", "tours", num),
        line("Moyens utilisés", "resources", num),
        line("Kilomètres", "km", num),
        line("Remplissage moyen", "fill_rate", _pct, lower_better=False),
        line("EQC planifiés", "eqp_planned", num, lower_better=False),
        line("Livraisons à l'heure (CDC)", "on_time_rate", _pct, lower_better=False),
        line("Livraisons en retard", "late_loads", num),
        line("Infractions (capacité, gabarit, amplitude…)", "violations", num),
    ]
    t = Table(rows, colWidths=[90 * mm, 40 * mm, 40 * mm, 45 * mm])
    style = [("FONT", (0, 0), (-1, -1), "Helvetica", 8.5), ("FONT", (0, 0), (-1, 0), "Helvetica-Bold", 8.5),
             ("BACKGROUND", (0, 0), (-1, 0), LIGHT), ("ALIGN", (1, 0), (-1, -1), "RIGHT"),
             ("GRID", (0, 0), (-1, -1), 0.3, colors.lightgrey), ("FONT", (0, 1), (-1, 1), "Helvetica-Bold", 9)]
    for i, m in enumerate(marks, start=1):
        if m is not None:
            style.append(("TEXTCOLOR", (3, i), (3, i), colors.HexColor("#16a34a") if m else colors.HexColor("#dc2626")))
    t.setStyle(TableStyle(style))
    story += [Paragraph("1. Indicateurs", h2), t]
    if cmp_.get("rcam_unscheduled"):
        story.append(Paragraph(f"{cmp_['rcam_unscheduled']} tournée(s) RCAM non ordonnancée(s) : ponctualité non mesurée pour elles.", small))
    if cmp_.get("dropped"):
        story.append(Paragraph(f"L'outil n'a pas planifié {len(cmp_['dropped'])} charge(s) : "
                               + "; ".join(f"PDV #{x['pdv_id']} {x['temp']} ({x['eqp']:g} EQC) — {x['reason']}" for x in cmp_["dropped"][:8]), small))
    for w in cmp_.get("warnings", [])[:5]:
        story.append(Paragraph(f"Attention : {w}", small))

    # 2. Moyens / Means
    def res_rows(ev):
        out = [["Moyen", "Tournées", "Travail", "Amplitude", "H. sup", "Coût"]]
        for r in sorted(ev["resources"], key=lambda x: -x["cost"]):
            wm, am, om = r["work_minutes"], r["amplitude_minutes"], r["overtime_minutes"]
            out.append([Paragraph(r["label"], cell), r["tours"], f"{wm // 60}h{wm % 60:02d}",
                        "—" if am is None else f"{am // 60}h{am % 60:02d}", f"{om // 60}h{om % 60:02d}" if om else "",
                        _eur(r["cost"])])
        return out
    tbl_style = TableStyle([("FONT", (0, 0), (-1, -1), "Helvetica", 7.5), ("FONT", (0, 0), (-1, 0), "Helvetica-Bold", 7.5),
                            ("BACKGROUND", (0, 0), (-1, 0), LIGHT), ("GRID", (0, 0), (-1, -1), 0.25, colors.lightgrey),
                            ("VALIGN", (0, 0), (-1, -1), "TOP")])
    widths = [52 * mm, 14 * mm, 16 * mm, 18 * mm, 14 * mm, 18 * mm]
    ta, tb = Table(res_rows(cmp_["rcam"]), colWidths=widths, repeatRows=1), Table(res_rows(cmp_["outil"]), colWidths=widths, repeatRows=1)
    ta.setStyle(tbl_style)
    tb.setStyle(tbl_style)
    story += [PageBreak(), Paragraph("2. Moyens utilisés (rotations, journée, heures sup)", h2),
              Table([[Paragraph("<b>RCAM</b>", body), Paragraph("<b>Outil</b>", body)], [ta, tb]],
                    colWidths=[134 * mm, 134 * mm], style=[("VALIGN", (0, 0), (-1, -1), "TOP")])]

    # 3. Écarts à expliquer (cases à compléter) / Gaps to explain
    story += [Spacer(1, 8), Paragraph("3. Écarts à expliquer — à compléter par le RCAM", h2),
              Paragraph("Pour chaque écart : cocher la raison et préciser si besoin. Ce retour sert à ajuster les "
                        "réglages de l'outil (ou à confirmer qu'il a raison). Il peut aussi être saisi dans "
                        "Aide à la décision > Comparaison > « Expliquer ».", small), Spacer(1, 3)]
    reasons = "   ".join(f"[  ] {v}" for v in GAP_REASONS.values())
    gaps = cmp_["gaps"][:25] or [{"subject": "—", "text": "Aucun écart marquant détecté. Commentaire libre ci-dessous."}]
    for i, g in enumerate(gaps, start=1):
        block = Table([
            [Paragraph(f"<b>{i}. {g['subject']}</b> — {g['text']}", body)],
            [Paragraph(reasons, small)],
            [Paragraph("Explication : ______________________________________________________________________________"
                       "______________________________________________", small)],
        ], colWidths=[270 * mm])
        block.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.4, colors.grey), ("BACKGROUND", (0, 0), (-1, 0), LIGHT),
                                   ("TOPPADDING", (0, 0), (-1, -1), 2), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]))
        story += [KeepTogether([block, Spacer(1, 3)])]
    story += [Spacer(1, 4), Paragraph("Remarques générales du RCAM sur la journée :", body)]
    story += [Paragraph("_" * 160, small) for _ in range(4)]
    story += [Spacer(1, 6), Paragraph("Nom du RCAM : ____________________     Date : ___________", body)]

    # 4. Tournées des deux plans / Tours of both plans
    def tour_rows(ev):
        out = [["Tournée", "Moyen", "Départ", "Retour", "EQC", "Km", "PDV (arrivée)"]]
        pdv_code = {r["pdv_id"]: r["pdv_code"] for r in cmp_["pdvs"]}
        for t_ in ev["tours"]:
            stops = ", ".join(f"{pdv_code.get(s['pdv_id'], s['pdv_id'])}{' ' + s['arrival_label'][11:] if s.get('arrival_label') else ''}"
                              + (f" (+{s['late_minutes']} min)" if s.get("late_minutes") else "") for s in t_["stops"])
            out.append([Paragraph(f"{t_['label']}{' r' + str(t_['trip']) if t_.get('trip') else ''}", cell),
                        Paragraph(t_["resource_label"], cell), _hm(t_["departure_label"]), _hm(t_["return_label"]),
                        f"{t_['eqp']:g}/{t_['capacity']:g}", f"{t_['km']:g}", Paragraph(stops, cell)])
        return out
    w = [28 * mm, 42 * mm, 20 * mm, 20 * mm, 18 * mm, 12 * mm, 130 * mm]
    for title, ev in (("4. Tournées RCAM", cmp_["rcam"]), ("5. Tournées proposées par l'outil", cmp_["outil"])):
        tt = Table(tour_rows(ev), colWidths=w, repeatRows=1)
        tt.setStyle(tbl_style)
        story += [PageBreak(), Paragraph(title, h2), tt]

    # 6. Réglages / Parameters
    pr = cmp_["params"]
    story += [Spacer(1, 6), Paragraph("Réglages de l'optimiseur pour ce calcul", h2), Paragraph(
        f"Objectif : {pr['objective']} · cahier des charges : "
        + " ; ".join(f"{t.upper()} A+{pr['deadline_day_offset_' + t]} {pr['sas_deadline_' + t]} (SAS) / "
                     f"{pr['non_sas_deadline_' + t]}" for t in ("sec", "frais", "gel"))
        + f" · base : préparation dès A+{pr['prep_start_day_offset']} {pr['prep_start_time']}, quai "
        f"{pr['base_dock_minutes']} min + {pr['loading_eqc_per_hour']:g} EQC/h, semi préchargée "
        f"{'oui' if pr['semi_preloaded'] else 'non'} · réglementation : rotations max {pr['max_trips']}, journée "
        f"normale {pr['normal_work_minutes'] // 60} h, amplitude max {pr['max_amplitude_minutes'] // 60} h · heure sup "
        f"{pr['overtime_cost_per_hour']:g} €/h · parc propre {'oui' if pr['include_own_fleet'] else 'non'}.", small)]
    doc.build(story)
    return buf.getvalue()


async def generate_report(db: AsyncSession, dispatch_date: str, base_id: int, trigger: str = "MANUAL",
                          user_name: str | None = None, rerun: bool = False) -> ShadowReport | None:
    """Comparer la journée et produire le PDF. Lance l'optimiseur si la copie la
    plus récente n'a pas encore de résultat (ou si `rerun`). Les copies et
    résultats précédents sont conservés."""
    snap = await shadow_service.latest_snapshot(db, dispatch_date, base_id)
    if snap is None:
        snap = await shadow_service.capture_snapshot(db, dispatch_date, base_id, trigger, user_name)
    if snap is None:
        return None
    run = None
    if not rerun:
        run = (await db.execute(select(ShadowRun).where(
            ShadowRun.snapshot_id == snap.id, ShadowRun.status == "DONE",
        ).order_by(ShadowRun.id.desc()).limit(1))).scalar_one_or_none()
    if run is None:
        run = await shadow_service.run_snapshot(db, snap, user_name=user_name or "rapport")
    if run.status != "DONE":
        return None
    cmp_ = await shadow_service.compare(db, dispatch_date, base_id, run)
    base = await db.get(BaseLogistics, base_id)
    pdf = build_pdf(cmp_, base, datetime.now())
    rep = ShadowReport(dispatch_date=dispatch_date, base_id=base_id, run_id=run.id, trigger=trigger, pdf=pdf,
                       created_by=user_name,
                       summary_json=json.dumps({"rcam": cmp_["rcam"]["kpis"], "outil": cmp_["outil"]["kpis"],
                                                "gaps": len(cmp_["gaps"])}))
    if snap.tenant_id is not None:
        rep.tenant_id = snap.tenant_id
    db.add(rep)
    await db.flush()
    return rep


async def daily_reports(session: AsyncSession) -> None:
    """Routine : chaque matin (à partir de 06:00), le rapport de la veille pour
    chaque base qui a des volumes — une seule fois par journée et par base."""
    from sqlalchemy import func

    from app.database import set_session_tenant
    from app.models.volume import Volume

    if datetime.now().hour < 6:
        return
    day = (_date.today() - timedelta(days=1)).isoformat()
    set_session_tenant(session, None)
    pairs = (await session.execute(
        select(Volume.base_origin_id, Volume.tenant_id).where(Volume.dispatch_date == day)
        .group_by(Volume.base_origin_id, Volume.tenant_id)
    )).all()
    for base_id, tenant_id in pairs:
        set_session_tenant(session, tenant_id)
        exists = (await session.execute(select(func.count(ShadowReport.id)).where(
            ShadowReport.dispatch_date == day, ShadowReport.base_id == base_id, ShadowReport.trigger == "AUTO",
        ))).scalar()
        if exists:
            continue
        try:
            await generate_report(session, day, base_id, trigger="AUTO", user_name="routine")
            await session.commit()
        except Exception:  # noqa: BLE001
            await session.rollback()
            log.exception("Rapport shadow du %s (base %s) en échec", day, base_id)
