"""Optimiseur de tournées v2 (OR-Tools) / Tour optimizer v2.

Différences avec l'aide à la décision historique (qui reste en place) :
- une journée réelle : marchandise prête à l'heure de répartition (+ délai),
  livraison jusqu'au jour C 06:00 / 09:00 (SAS / sans SAS), fenêtres des PDV
  jour par jour, consignes magasin (créneau interdit ou imposé, échéance
  repoussée, au plus tôt) ;
- toutes les températures d'une base en une résolution ; une tournée reste
  mono-température sauf moyen bi/tri-température ;
- de VRAIES rotations : chaque moyen a `max_trips` tournées enchaînées (la
  suivante part après le retour de la précédente) et son terme fixe n'est payé
  qu'une fois — c'est ce qui pousse à « faire tourner les moyens » ;
- la journée du chauffeur : amplitude maximale (dure) et heures au-delà de la
  journée normale coûtées (« parfois mieux une heure sup qu'un nouveau tour ») ;
- un objectif réglable : coût minimum, moins de moyens, ou au plus tôt.

Laisser une place vide plutôt que d'aller chercher un PDV à 2 palettes loin :
c'est le résultat naturel de la minimisation (km coûtés), aucune règle dédiée.

Pur calcul : `solve()` ne touche pas à la base de données ; il s'exécute dans
un thread (`asyncio.to_thread`) pour ne pas bloquer le serveur.
"""

from __future__ import annotations

import logging
import time as _time

from ortools.constraint_solver import pywrapcp, routing_enums_pb2

from app.services.planning_model import PlanContext, resource_accepts, day_offset, shift_day

log = logging.getLogger(__name__)

DROP_PENALTY = 10**10  # centimes : on ne laisse un PDV de côté que s'il est impossible


def solve(ctx: PlanContext) -> dict:
    p = ctx.params
    t0 = _time.time()
    loads = ctx.loads
    res = ctx.resources
    out = {"tours": [], "dropped": [], "warnings": list(ctx.warnings), "status": "OK", "objective": None}
    if not loads:
        out["status"] = "EMPTY"
        return out
    if not res:
        out["status"] = "NO_RESOURCE"
        out["dropped"] = [{"load_key": ld.key, "pdv_id": ld.pdv_id, "temp": ld.temp, "eqp": ld.eqp,
                           "reason": "Aucun moyen disponible"} for ld in loads]
        return out

    # Charges qu'aucun moyen ne peut prendre : écartées d'emblée, avec la raison
    compat: list[list[int]] = []
    kept: list = []
    for ld in loads:
        pdv = ctx.pdvs.get(ld.pdv_id)
        ok = [ri for ri, r in enumerate(res) if resource_accepts(r, pdv, ld.temp) and r.capacity >= ld.eqp - 1e-6]
        if not ok:
            out["dropped"].append({"load_key": ld.key, "pdv_id": ld.pdv_id, "temp": ld.temp, "eqp": ld.eqp,
                                   "reason": "Aucun moyen compatible (gabarit, quai/hayon, température ou capacité)"})
            continue
        kept.append(ld)
        compat.append(ok)
    loads = kept
    if not loads:
        out["status"] = "NO_FEASIBLE_LOAD"
        return out

    N = len(loads)
    loc = [0] + [ld.pdv_id for ld in loads]
    slots: list[tuple[int, int]] = [(ri, t) for ri in range(len(res)) for t in range(max(1, p.max_trips))]
    V = len(slots)
    slot_of = {(ri, t): v for v, (ri, t) in enumerate(slots)}

    manager = pywrapcp.RoutingIndexManager(N + 1, V, 0)
    routing = pywrapcp.RoutingModel(manager)
    solver = routing.solver()

    tmin = [[ctx.minutes(loc[a], loc[b]) for b in range(N + 1)] for a in range(N + 1)]
    kmm = [[ctx.km(loc[a], loc[b]) for b in range(N + 1)] for a in range(N + 1)]
    taxm = [[ctx.km_tax(loc[a], loc[b]) for b in range(N + 1)] for a in range(N + 1)]
    service = [0] + [ld.service for ld in loads]

    # ── Temps (minutes absolues depuis B 00:00) ──
    tm = [[0 if (a == 0 and b == 0) else service[a] + tmin[a][b] + (p.loading_minutes if a == 0 and b != 0 else 0)
           for b in range(N + 1)] for a in range(N + 1)]
    time_cb = routing.RegisterTransitMatrix(tm)
    C = shift_day(ctx.dispatch_date, p.deadline_day_offset)
    horizon = day_offset(ctx.dispatch_date, C) + 1440 + p.late_tolerance_minutes
    routing.AddDimension(time_cb, 24 * 60, horizon, False, "Time")
    time = routing.GetDimensionOrDie("Time")
    # Travail effectif (sans attente), cumulé sur les rotations d'un moyen
    routing.AddDimension(time_cb, 0, horizon, False, "Work")
    work = routing.GetDimensionOrDie("Work")

    # ── Coût des arcs : km × coût du moyen + taxe km (sauf forfait journalier) ──
    cost_cb: dict[tuple, int] = {}
    for v, (ri, _t) in enumerate(slots):
        r = res[ri]
        prof = (round(r.km_cost, 4), r.billing_flat)
        if prof not in cost_cb:
            mat = [[int(round((kmm[a][b] * r.km_cost + (0 if r.billing_flat else taxm[a][b])) * 100))
                    for b in range(N + 1)] for a in range(N + 1)]
            cost_cb[prof] = routing.RegisterTransitMatrix(mat)
        routing.SetArcCostEvaluatorOfVehicle(cost_cb[prof], v)
        # Terme fixe payé une fois par jour : sur la 1re rotation seulement
        fixed = r.fixed_cost + (p.vehicle_penalty if p.objective == "vehicles" else 0.0)
        routing.SetFixedCostOfVehicle(int(round(fixed * 100)) if _t == 0 else 0, v)
        if r.hour_cost:
            time.SetSpanCostCoefficientForVehicle(int(round(r.hour_cost * 100 / 60)), v)
        time.SetSpanUpperBoundForVehicle(p.max_trip_minutes + p.loading_minutes, v)

    # ── Capacité (EQC × 10, les EQC sont fractionnaires) ──
    dem = [0] + [int(round(ld.eqp * 10)) for ld in loads]
    dem_cb = routing.RegisterUnaryTransitVector(dem)
    routing.AddDimensionWithVehicleCapacity(dem_cb, 0, [int(round(res[ri].capacity * 10)) for ri, _ in slots], True, "Cap")

    # ── Charges : moyens compatibles, créneaux, échéances, mise à disposition ──
    min_release = min(ld.release for ld in loads)
    late_cpm = int(round(p.late_cost_per_minute * 100))
    early_cpm = int(round(p.early_cost_per_hour * 100 / 60))
    for i, ld in enumerate(loads, start=1):
        idx = manager.NodeToIndex(i)
        allowed = [slot_of[(ri, t)] for ri in compat[i - 1] for t in range(max(1, p.max_trips))]
        # (-1 = non servie, permis par la disjonction) / -1 = unperformed
        routing.VehicleVar(idx).SetValues([-1] + allowed)
        routing.AddDisjunction([idx], DROP_PENALTY)
        cv = time.CumulVar(idx)
        dom = sorted(ld.domain)
        cv.SetRange(dom[0][0], dom[-1][1])
        for (a1, b1), (a2, _b2) in zip(dom, dom[1:]):
            if a2 - 1 >= b1 + 1:
                cv.RemoveInterval(b1 + 1, a2 - 1)
        earliest = ld.release + p.loading_minutes + tmin[0][i]
        if p.objective == "punctuality" or ld.early_priority:
            time.SetCumulVarSoftUpperBound(idx, max(earliest, dom[0][0]), early_cpm + 1)
        else:
            time.SetCumulVarSoftUpperBound(idx, ld.deadline, late_cpm)
        if ld.release > min_release:
            for v in allowed:
                b = solver.IsEqualCstVar(routing.VehicleVar(idx), v)
                solver.Add(time.CumulVar(routing.Start(v)) >= b * ld.release)

    # ── Moyens : départ après la 1re mise à disposition, rotations enchaînées,
    #    amplitude maximale, heures supplémentaires ──
    for ri, r in enumerate(res):
        vs = [slot_of[(ri, t)] for t in range(max(1, p.max_trips))]
        for v in vs:
            time.CumulVar(routing.Start(v)).SetMin(min_release)
        work.CumulVar(routing.Start(vs[0])).SetRange(0, 0)
        for prev, cur in zip(vs, vs[1:]):
            solver.Add(routing.ActiveVehicleVar(cur) <= routing.ActiveVehicleVar(prev))
            solver.Add(time.CumulVar(routing.Start(cur)) >= time.CumulVar(routing.End(prev)))
            solver.Add(work.CumulVar(routing.Start(cur)) == work.CumulVar(routing.End(prev)))
        for v in vs:
            solver.Add(time.CumulVar(routing.End(v)) <= time.CumulVar(routing.Start(vs[0]))
                       + p.max_amplitude_minutes + horizon - horizon * routing.ActiveVehicleVar(v))
        work.SetCumulVarSoftUpperBound(routing.End(vs[-1]), p.normal_work_minutes,
                                       max(1, int(round(r.overtime_cost_per_min * 100))))

    # ── Une tournée = une température, sauf moyen bi/tri-température ──
    temps = sorted({ld.temp for ld in loads})
    if len(temps) > 1:
        dims = {}
        for tcls in temps:
            cb = routing.RegisterUnaryTransitVector([0] + [1 if ld.temp == tcls else 0 for ld in loads])
            routing.AddDimension(cb, 0, N, True, f"T_{tcls}")
            dims[tcls] = routing.GetDimensionOrDie(f"T_{tcls}")
        for v, (ri, _t) in enumerate(slots):
            if res[ri].multi_temp:
                continue
            has = [solver.IsGreaterCstVar(dims[tc].CumulVar(routing.End(v)), 0) for tc in temps]
            solver.Add(solver.Sum(has) <= 1)

    for v in range(V):
        routing.AddVariableMinimizedByFinalizer(time.CumulVar(routing.End(v)))
        routing.AddVariableMaximizedByFinalizer(time.CumulVar(routing.Start(v)))

    sp = pywrapcp.DefaultRoutingSearchParameters()
    sp.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    sp.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    sp.time_limit.FromSeconds(max(1, int(p.time_limit_seconds)))
    sol = routing.SolveWithParameters(sp)
    if sol is None:
        sp.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
        sol = routing.SolveWithParameters(sp)
    if sol is None:
        out["status"] = "NO_SOLUTION"
        out["warnings"].append("Aucune solution trouvée (contraintes trop serrées ?)")
        return out

    out["objective"] = sol.ObjectiveValue() / 100.0
    for v, (ri, trip) in enumerate(slots):
        idx = routing.Start(v)
        if routing.IsEnd(sol.Value(routing.NextVar(idx))):
            continue
        r = res[ri]
        start = sol.Min(time.CumulVar(idx))
        stops = []
        idx = sol.Value(routing.NextVar(idx))
        while not routing.IsEnd(idx):
            node = manager.IndexToNode(idx)
            ld = loads[node - 1]
            stops.append({"pdv_id": ld.pdv_id, "temp": ld.temp, "eqp": ld.eqp, "load_key": ld.key,
                          "volumes": [[vid, e] for vid, e in ld.volumes],
                          "solver_arrival": sol.Min(time.CumulVar(idx))})
            idx = sol.Value(routing.NextVar(idx))
        out["tours"].append({
            "resource_key": r.key, "resource_label": r.label, "own": r.kind == "own",
            "contract_id": r.contract.id if r.contract is not None else None,
            "trip": trip + 1, "departure": start + p.loading_minutes, "stops": stops,
        })
    for i, ld in enumerate(loads, start=1):
        if sol.Value(routing.NextVar(manager.NodeToIndex(i))) == manager.NodeToIndex(i):
            out["dropped"].append({"load_key": ld.key, "pdv_id": ld.pdv_id, "temp": ld.temp, "eqp": ld.eqp,
                                   "reason": "Impossible à livrer dans les contraintes (créneaux, échéance, moyens)"})
    out["solve_seconds"] = round(_time.time() - t0, 1)
    log.info("planner_v2 %s base=%s : %d charges, %d moyens, %d tournées, %d écartées, %.1fs",
             ctx.dispatch_date, ctx.base.id, N, len(res), len(out["tours"]), len(out["dropped"]), out["solve_seconds"])
    return out
