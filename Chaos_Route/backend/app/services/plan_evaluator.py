"""Évaluateur de plan / Plan evaluator.

Note un plan — celui de l'optimiseur OU celui des RCAM — avec les mêmes
règles (`planning_model`) : mêmes distances et temps, même coût (terme fixe
une fois par moyen et par jour, km, taxe km, heures supplémentaires), même
cahier des charges (jour C 06:00 / 09:00), mêmes contrôles (capacité, gabarit,
10 h par tournée, amplitude). C'est la condition d'une comparaison honnête.

Format d'une tournée en entrée :
  {label, resource_key, resource_label, contract_id, own, trip, departure (min abs),
   stops: [{pdv_id, temp, eqp}], capacity (facultatif)}
"""

from __future__ import annotations

from collections import defaultdict

from app.services.planning_model import PlanContext, Resource, abs_to_label, resource_accepts, own_resource


def _arrive(ctx: PlanContext, pdv_id: int, temp: str, t: int) -> tuple[int, bool]:
    """Heure d'arrivée effective (attente jusqu'au prochain créneau ouvert).
    Retourne (heure, hors_créneau)."""
    dom = sorted(ctx.rules(pdv_id, temp).domain)
    for a, b in dom:
        if t <= b:
            return max(t, a), False
    return t, True


def evaluate(ctx: PlanContext, tours: list[dict], resources: dict[str, Resource],
             total_eqp_to_plan: float | None = None) -> dict:
    p = ctx.params
    tours_out = []
    per_res: dict[str, list[dict]] = defaultdict(list)
    load_results = []
    violations: list[dict] = []

    for tr in tours:
        r = resources.get(tr["resource_key"])
        if r is None:
            r = own_resource(tr["resource_key"], tr.get("resource_label") or tr["resource_key"], p)
        dep = tr.get("departure")
        stops_out = []
        if dep is None:
            # Tournée non ordonnancée : notée sans horaires
            km = sum(ctx.km(a["pdv_id"] if i else 0, b["pdv_id"]) for i, (a, b) in
                     enumerate(zip([{"pdv_id": 0}] + tr["stops"], tr["stops"])))
            if tr["stops"]:
                km += ctx.km(tr["stops"][-1]["pdv_id"], 0)
            tax = 0.0
            for i, s in enumerate(tr["stops"]):
                prev = tr["stops"][i - 1]["pdv_id"] if i else 0
                tax += ctx.km_tax(prev, s["pdv_id"])
            if tr["stops"]:
                tax += ctx.km_tax(tr["stops"][-1]["pdv_id"], 0)
            start = end = None
            work = 0
            for s in tr["stops"]:
                stops_out.append({**s, "arrival": None, "deadline": ctx.rules(s["pdv_id"], s["temp"]).deadline,
                                  "late_minutes": None})
            violations.append({"tour": tr.get("label"), "type": "NON_ORDONNANCEE",
                               "text": "Tournée sans heure de départ : ponctualité non mesurable"})
        else:
            t = dep
            prev = 0
            km = 0.0
            tax = 0.0
            for s in tr["stops"]:
                km += ctx.km(prev, s["pdv_id"])
                tax += ctx.km_tax(prev, s["pdv_id"])
                arr, outside = _arrive(ctx, s["pdv_id"], s["temp"], t + ctx.minutes(prev, s["pdv_id"]))
                rule = ctx.rules(s["pdv_id"], s["temp"])
                late = max(0, arr - rule.deadline)
                pdv = ctx.pdvs.get(s["pdv_id"])
                dock = pdv.dock_time_minutes if pdv and pdv.dock_time_minutes else p.default_dock_minutes
                unload = pdv.unload_time_per_eqp_minutes if pdv and pdv.unload_time_per_eqp_minutes else p.default_unload_per_eqp_minutes
                t = arr + int(round(dock + float(s["eqp"]) * unload))
                prev = s["pdv_id"]
                stops_out.append({**s, "arrival": arr, "arrival_label": abs_to_label(ctx.dispatch_date, arr),
                                  "deadline": rule.deadline, "late_minutes": late, "outside_window": outside})
                if outside:
                    violations.append({"tour": tr.get("label"), "type": "CRENEAU",
                                       "text": f"{_code(ctx, s['pdv_id'])} livré hors créneau / consigne"})
            if tr["stops"]:
                km += ctx.km(prev, 0)
                tax += ctx.km_tax(prev, 0)
                t += ctx.minutes(prev, 0)
            start = dep - p.driver_prep(r, sum(float(x["eqp"]) for x in tr["stops"]))
            end = t
            work = end - start

        eqp = sum(float(s["eqp"]) for s in tr["stops"])
        cap = float(tr.get("capacity") or r.capacity or 0)
        if cap and eqp > cap + 0.01:
            violations.append({"tour": tr.get("label"), "type": "CAPACITE",
                               "text": f"{eqp:g} EQC pour {cap:g} de capacité"})
        for s in tr["stops"]:
            if not resource_accepts(r, ctx.pdvs.get(s["pdv_id"]), s["temp"]):
                violations.append({"tour": tr.get("label"), "type": "GABARIT",
                                   "text": f"{_code(ctx, s['pdv_id'])} : moyen non adapté (gabarit, quai/hayon ou température)"})
        if start is not None and dep is not None and end - dep > p.max_trip_minutes:
            violations.append({"tour": tr.get("label"), "type": "DUREE",
                               "text": f"Tournée de {work // 60} h {work % 60:02d} (> {p.max_trip_minutes // 60} h)"})
        km_cost = km * r.km_cost
        tax_cost = 0.0 if r.billing_flat else tax
        row = {
            "label": tr.get("label"), "resource_key": r.key, "resource_label": tr.get("resource_label") or r.label,
            "trip": tr.get("trip"), "departure": tr.get("departure"),
            "departure_label": abs_to_label(ctx.dispatch_date, tr.get("departure")),
            "return": end, "return_label": abs_to_label(ctx.dispatch_date, end),
            "km": round(km, 1), "eqp": round(eqp, 2), "capacity": cap, "fill": round(eqp / cap, 3) if cap else None,
            "work_minutes": work, "km_cost": round(km_cost, 2), "tax_cost": round(tax_cost, 2),
            "stops": stops_out,
        }
        tours_out.append(row)
        per_res[r.key].append({**row, "_start": start, "_end": end, "_r": r})
        for s in stops_out:
            load_results.append({"pdv_id": s["pdv_id"], "pdv_code": _code(ctx, s["pdv_id"]), "temp": s["temp"],
                                 "eqp": s["eqp"], "tour": tr.get("label"), "arrival": s.get("arrival"),
                                 "arrival_label": s.get("arrival_label"), "deadline": s["deadline"],
                                 "late_minutes": s.get("late_minutes")})

    # Coût par moyen : terme fixe UNE fois, km, taxe, heures sup / Per-resource cost
    fixed_total = km_total_cost = tax_total = overtime_total = hour_total = 0.0
    res_out = []
    for key, rows in per_res.items():
        r = rows[0]["_r"]
        # Temps de travail = réunion des créneaux des rotations : deux tournées
        # qui se chevauchent ne se comptent pas deux fois, et sont signalées.
        ivs = sorted((x["_start"], x["_end"]) for x in rows if x["_start"] is not None)
        work, cur_s, cur_e, overlap = 0, None, None, 0
        for s_, e_ in ivs:
            if cur_e is None or s_ >= cur_e:
                if cur_e is not None:
                    work += cur_e - cur_s
                cur_s, cur_e = s_, e_
            else:
                overlap += min(e_, cur_e) - s_
                cur_e = max(cur_e, e_)
        if cur_e is not None:
            work += cur_e - cur_s
        if overlap > 0:
            violations.append({"tour": rows[0]["label"], "type": "CHEVAUCHEMENT",
                               "text": f"{r.label} : rotations qui se chevauchent ({overlap} min) avec les temps de chargement retenus"})
        starts = [x["_start"] for x in rows if x["_start"] is not None]
        ends = [x["_end"] for x in rows if x["_end"] is not None]
        amplitude = (max(ends) - min(starts)) if starts and ends else None
        overtime_min = max(0, work - p.normal_work_minutes)
        overtime = overtime_min * r.overtime_cost_per_min
        hours = work / 60 * r.hour_cost
        fixed = r.fixed_cost
        fixed_total += fixed
        km_total_cost += sum(x["km_cost"] for x in rows)
        tax_total += sum(x["tax_cost"] for x in rows)
        overtime_total += overtime
        hour_total += hours
        if amplitude is not None and amplitude > p.max_amplitude_minutes:
            violations.append({"tour": rows[0]["label"], "type": "AMPLITUDE",
                               "text": f"{r.label} : amplitude {amplitude // 60} h {amplitude % 60:02d}"})
        res_out.append({"resource_key": key, "label": r.label, "tours": len(rows), "work_minutes": work,
                        "amplitude_minutes": amplitude, "overtime_minutes": overtime_min,
                        "cost": round(fixed + sum(x["km_cost"] + x["tax_cost"] for x in rows) + overtime + hours, 2)})

    measured = [x for x in load_results if x["late_minutes"] is not None]
    on_time = [x for x in measured if x["late_minutes"] == 0]
    eqp_planned = sum(float(x["eqp"]) for x in load_results)
    caps = sum(x["capacity"] for x in tours_out if x["capacity"])
    total = fixed_total + km_total_cost + tax_total + overtime_total + hour_total
    kpis = {
        "cost_total": round(total, 2),
        "cost_fixed": round(fixed_total, 2),
        "cost_km": round(km_total_cost, 2),
        "cost_tax": round(tax_total, 2),
        "cost_overtime": round(overtime_total, 2),
        "cost_hours": round(hour_total, 2),
        "tours": len(tours_out),
        "resources": len(per_res),
        "km": round(sum(x["km"] for x in tours_out), 1),
        "eqp_planned": round(eqp_planned, 2),
        "eqp_to_plan": round(total_eqp_to_plan, 2) if total_eqp_to_plan is not None else None,
        "fill_rate": round(eqp_planned / caps, 3) if caps else None,
        "cost_per_eqp": round(total / eqp_planned, 2) if eqp_planned else None,
        "loads_measured": len(measured),
        "on_time_rate": round(len(on_time) / len(measured), 3) if measured else None,
        "late_loads": len(measured) - len(on_time),
        "late_minutes": sum(x["late_minutes"] for x in measured),
        "violations": len(violations),
    }
    return {"kpis": kpis, "tours": tours_out, "resources": res_out, "loads": load_results, "violations": violations}


def _code(ctx: PlanContext, pdv_id: int) -> str:
    pdv = ctx.pdvs.get(pdv_id)
    return pdv.code if pdv else f"#{pdv_id}"
