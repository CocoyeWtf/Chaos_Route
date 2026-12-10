"""Optimiseur de tournées v2 (OR-Tools) — deux étages, comme un RCAM /
Two-stage tour optimizer: build the tours, then schedule them on the means.

Étage 1 — CONSTRUCTION (OR-Tools routing) : quels PDV ensemble, dans quel
ordre. Des véhicules « virtuels » par famille de moyens (gabarit, capacité,
quai/hayon, température) ; chaque véhicule = UNE tournée. Contraintes : créneaux
PDV et consignes, marchandise prête (début de préparation), échéance du jour C
06:00 / 09:00, durée maximale d'une tournée, une température par tournée sauf
moyen bi/tri-température. Coût : km × coût moyen de la famille + taxe km + un
coût par tournée (part du terme fixe), qui pousse à remplir les camions —
« laisser une place vide plutôt qu'aller chercher un PDV à 2 palettes » en
découle tout seul.

Étage 2 — ORDONNANCEMENT (OR-Tools CP-SAT) : quel moyen fait quelle tournée,
à quelle heure. Chaque tournée a ses heures de départ possibles (créneaux,
échéances) ; un moyen enchaîne ses rotations sans chevauchement (chargement
compris), dans l'amplitude maximale du chauffeur. Coût : terme fixe UNE fois
par moyen utilisé (« faire tourner les moyens »), km au coût du moyen, heures
au-delà de la journée normale (« parfois mieux une heure sup qu'un nouveau
tour »). Objectif réglable : coût, moins de moyens, ou au plus tôt.

Historique : une version « un seul étage » enchaînait les rotations par des
contraintes globales, puis par des rechargements ; sur une vraie journée
(66 charges, 47 moyens), la recherche ne trouvait pas les rotations multiples.

Pur calcul, sans base de données ; s'exécute dans un thread.
"""

from __future__ import annotations

import logging
import math
import statistics
import time as _time
from collections import defaultdict

from ortools.constraint_solver import pywrapcp, routing_enums_pb2
from ortools.sat.python import cp_model

from app.services.planning_model import PlanContext, Resource, resource_accepts, day_offset, shift_day

log = logging.getLogger(__name__)

DROP_PENALTY = 10**10      # centimes : un PDV n'est laissé de côté que s'il est impossible
UNASSIGNED_PENALTY = 10**7  # centimes (100 000 €) : tournée sans moyen, étage 2
GRID_MINUTES = 5           # pas des heures de départ envisagées à l'étage 2


def _family(r: Resource) -> tuple:
    return (r.vehicle_type, r.short_semi, r.capacity, r.has_tailgate, r.tailgate_type,
            tuple(sorted(r.temps)) if r.temps else None, r.multi_temp)


def solve(ctx: PlanContext) -> dict:
    p = ctx.params
    t0 = _time.time()
    out = {"tours": [], "dropped": [], "warnings": list(ctx.warnings), "status": "OK", "objective": None}
    if not ctx.loads:
        out["status"] = "EMPTY"
        return out
    res = ctx.resources
    if not res:
        out["status"] = "NO_RESOURCE"
        out["dropped"] = [_drop(ld, "Aucun moyen disponible") for ld in ctx.loads]
        return out

    # Familles de moyens / Resource families
    fams: dict[tuple, list[int]] = defaultdict(list)
    for ri, r in enumerate(res):
        fams[_family(r)].append(ri)
    fam_keys = list(fams)

    loads, compat_f = [], []
    for ld in ctx.loads:
        pdv = ctx.pdvs.get(ld.pdv_id)
        ok = [fi for fi, fk in enumerate(fam_keys)
              if resource_accepts(res[fams[fk][0]], pdv, ld.temp) and res[fams[fk][0]].capacity >= ld.eqp - 1e-6]
        if not ok:
            out["dropped"].append(_drop(ld, "Aucun moyen compatible (gabarit, quai/hayon, température ou capacité)"))
            continue
        loads.append(ld)
        compat_f.append(ok)
    if not loads:
        out["status"] = "NO_FEASIBLE_LOAD"
        return out

    budget = max(4, int(p.time_limit_seconds))
    trips = _build_trips(ctx, loads, compat_f, fams, fam_keys, budget * 0.65, out)
    if trips is None:
        out["status"] = "NO_SOLUTION"
        out["warnings"].append("Construction impossible (contraintes trop serrées ?)")
        return out
    _schedule_trips(ctx, trips, max(3.0, budget * 0.35), out)
    out["solve_seconds"] = round(_time.time() - t0, 1)
    log.info("planner_v2 %s base=%s : %d charges, %d moyens, %d tournées, %d écartées, %.1fs",
             ctx.dispatch_date, ctx.base.id, len(loads), len(res), len(out["tours"]), len(out["dropped"]),
             out["solve_seconds"])
    return out


def _drop(ld, reason: str) -> dict:
    return {"load_key": ld.key, "pdv_id": ld.pdv_id, "temp": ld.temp, "eqp": ld.eqp, "reason": reason}


# ── Étage 1 : construction des tournées / Stage 1: build the tours ───────

def _build_trips(ctx: PlanContext, loads, compat_f, fams, fam_keys, seconds: float, out: dict):
    p = ctx.params
    res = ctx.resources
    NL = len(loads)
    # Véhicules virtuels : autant de tournées possibles que nécessaire, par famille
    eqp_by_fam = defaultdict(float)
    for ld, fl in zip(loads, compat_f):
        for fi in fl:
            eqp_by_fam[fi] += ld.eqp
    vehicles: list[int] = []   # famille de chaque véhicule virtuel
    for fi, fk in enumerate(fam_keys):
        cap = res[fams[fk][0]].capacity
        need = int(math.ceil(eqp_by_fam[fi] / cap)) + 2 if eqp_by_fam[fi] else 0
        n = min(need, len(fams[fk]) * max(1, int(p.max_trips)))
        vehicles += [fi] * n
    if not vehicles:
        return None
    V = len(vehicles)
    fam_vehicles = defaultdict(list)
    for v, fi in enumerate(vehicles):
        fam_vehicles[fi].append(v)

    loc = [0] + [ld.pdv_id for ld in loads]
    manager = pywrapcp.RoutingIndexManager(NL + 1, V, 0)
    routing = pywrapcp.RoutingModel(manager)

    tmin = [[ctx.minutes(loc[a], loc[b]) for b in range(NL + 1)] for a in range(NL + 1)]
    kmm = [[ctx.km(loc[a], loc[b]) for b in range(NL + 1)] for a in range(NL + 1)]
    taxm = [[ctx.km_tax(loc[a], loc[b]) for b in range(NL + 1)] for a in range(NL + 1)]
    service = [0] + [ld.service for ld in loads]
    rate = p.loading_eqc_per_hour or 30.0
    load_min = [0] + [int(round(ld.eqp * 60.0 / rate)) for ld in loads]
    # Temps : quai au départ, chargement de chaque charge sur l'arc qui y mène
    tm = [[0 if a == b else service[a] + tmin[a][b] + ((p.base_dock_minutes if a == 0 else 0) + load_min[b] if b else 0)
           for b in range(NL + 1)] for a in range(NL + 1)]
    C = shift_day(ctx.dispatch_date, p.max_deadline_offset)
    horizon = day_offset(ctx.dispatch_date, C) + 1440 + p.late_tolerance_minutes
    routing.AddDimension(routing.RegisterTransitMatrix(tm), 24 * 60, horizon, False, "Time")
    time = routing.GetDimensionOrDie("Time")

    # Coûts par famille : km moyen, part du terme fixe par tournée
    cost_cb = {}
    for v, fi in enumerate(vehicles):
        members = [res[i] for i in fams[fam_keys[fi]]]
        kmc = statistics.median(r.km_cost for r in members)
        flat = all(r.billing_flat for r in members)
        if fi not in cost_cb:
            m = [[int(round((kmm[a][b] * kmc + (0 if flat else taxm[a][b])) * 100)) for b in range(NL + 1)]
                 for a in range(NL + 1)]
            cost_cb[fi] = routing.RegisterTransitMatrix(m)
        routing.SetArcCostEvaluatorOfVehicle(cost_cb[fi], v)
        trip_share = statistics.median(r.fixed_cost for r in members) / 2.0
        if p.objective == "vehicles":
            trip_share += p.vehicle_penalty / 2.0
        routing.SetFixedCostOfVehicle(int(round(trip_share * 100)), v)
        time.SetSpanUpperBoundForVehicle(p.max_trip_minutes + p.loading_time(members[0].capacity), v)

    dem = [0] + [int(round(ld.eqp * 10)) for ld in loads]
    routing.AddDimensionWithVehicleCapacity(routing.RegisterUnaryTransitVector(dem), 0,
                                            [int(round(res[fams[fam_keys[fi]][0]].capacity * 10)) for fi in vehicles],
                                            True, "Cap")

    late_cpm = int(round(p.late_cost_per_minute * 100))
    early_cpm = int(round(p.early_cost_per_hour * 100 / 60))
    min_release = min(ld.release for ld in loads)
    for i, ld in enumerate(loads, start=1):
        idx = manager.NodeToIndex(i)
        routing.VehicleVar(idx).SetValues([-1] + [v for fi in compat_f[i - 1] for v in fam_vehicles[fi]])
        routing.AddDisjunction([idx], DROP_PENALTY)
        earliest = ld.release + p.loading_time(ld.eqp) + tmin[0][i]
        dom = [(max(a, earliest), b) for a, b in sorted(ld.domain) if b >= earliest] or [(earliest, max(earliest, ld.hard_end))]
        cv = time.CumulVar(idx)
        cv.SetRange(dom[0][0], dom[-1][1])
        for (_a, b1), (a2, _b) in zip(dom, dom[1:]):
            if a2 - 1 >= b1 + 1:
                cv.RemoveInterval(b1 + 1, a2 - 1)
        if p.objective == "punctuality" or ld.early_priority:
            time.SetCumulVarSoftUpperBound(idx, dom[0][0], early_cpm + 1)
        else:
            time.SetCumulVarSoftUpperBound(idx, ld.deadline, late_cpm)
    for v in range(V):
        time.CumulVar(routing.Start(v)).SetMin(min_release)
        routing.AddVariableMinimizedByFinalizer(time.CumulVar(routing.End(v)))
        routing.AddVariableMaximizedByFinalizer(time.CumulVar(routing.Start(v)))

    # Une température par tournée, sauf moyen bi/tri-température
    temps = sorted({ld.temp for ld in loads})
    if len(temps) > 1:
        solver = routing.solver()
        dims = {}
        for tc in temps:
            cb = routing.RegisterUnaryTransitVector([0] + [1 if ld.temp == tc else 0 for ld in loads])
            routing.AddDimension(cb, 0, NL, True, f"T_{tc}")
            dims[tc] = routing.GetDimensionOrDie(f"T_{tc}")
        for v, fi in enumerate(vehicles):
            if fam_keys[fi][6]:   # multi_temp
                continue
            has = [solver.IsGreaterCstVar(dims[tc].CumulVar(routing.End(v)), 0) for tc in temps]
            solver.Add(solver.Sum(has) <= 1)

    sp = pywrapcp.DefaultRoutingSearchParameters()
    sp.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PARALLEL_CHEAPEST_INSERTION
    sp.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    sp.time_limit.FromMilliseconds(int(seconds * 1000))
    sol = routing.SolveWithParameters(sp)
    if sol is None:
        sp.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
        sol = routing.SolveWithParameters(sp)
    if sol is None:
        return None
    trips = []
    for v, fi in enumerate(vehicles):
        idx = sol.Value(routing.NextVar(routing.Start(v)))
        seq = []
        while not routing.IsEnd(idx):
            seq.append(loads[manager.IndexToNode(idx) - 1])
            idx = sol.Value(routing.NextVar(idx))
        if seq:
            trips.append({"family": fi, "loads": seq, "fams": fams, "fam_keys": fam_keys})
    for i, ld in enumerate(loads, start=1):
        idx = manager.NodeToIndex(i)
        if sol.Value(routing.NextVar(idx)) == idx:
            out["dropped"].append(_drop(ld, "Impossible à livrer dans les contraintes (créneaux, échéance, moyens)"))
    return trips


# ── Étage 2 : ordonnancement sur les moyens / Stage 2: schedule on means ─

def _simulate(ctx: PlanContext, seq, dep: int):
    """Tournée partant du quai à `dep` : (fin, retard total, faisable dans les créneaux)."""
    t, prev, late = dep, 0, 0
    for ld in seq:
        arr = t + ctx.minutes(prev, ld.pdv_id)
        ok = False
        for a, b in sorted(ld.domain):
            if arr <= b:
                arr = max(arr, a)
                ok = True
                break
        if not ok:
            return None
        late += max(0, arr - ld.deadline)
        t = arr + ld.service
        prev = ld.pdv_id
    return t + ctx.minutes(prev, 0), late


def _trip_options(ctx: PlanContext, trips: list[dict], out: dict, offset: int = 0) -> list[dict]:
    """Pour chaque tournée : départs possibles du quai (q, durée remorque
    chargement compris, retard), moyens compatibles, km, taxe."""
    p = ctx.params
    res = ctx.resources
    horizon = day_offset(ctx.dispatch_date, shift_day(ctx.dispatch_date, p.max_deadline_offset)) + 1440 + p.late_tolerance_minutes
    infos = []
    for k, tr in enumerate(trips):
        ti = offset + k
        seq = tr["loads"]
        eqp = sum(ld.eqp for ld in seq)
        L = p.loading_time(eqp)
        q0 = max(ld.release for ld in seq) + L
        options = []
        for q in range(q0, min(horizon, q0 + 1440) + 1, GRID_MINUTES):
            sim = _simulate(ctx, seq, q)
            if sim is not None:
                end, late = sim
                options.append((q, end - q + L, late))
        if not options:
            for ld in seq:
                out["dropped"].append(_drop(ld, "Tournée impossible à placer dans le temps"))
            continue
        best_late = min(o[2] for o in options)
        options = [o for o in options if o[2] <= best_late + 60]
        pts = [0] + [ld.pdv_id for ld in seq] + [0]
        km = sum(ctx.km(a, b) for a, b in zip(pts, pts[1:]))
        tax = sum(ctx.km_tax(a, b) for a, b in zip(pts, pts[1:]))
        cand = [ri for ri, r in enumerate(res)
                if r.capacity >= eqp - 1e-6 and all(resource_accepts(r, ctx.pdvs.get(ld.pdv_id), ld.temp) for ld in seq)
                and (r.multi_temp or len({ld.temp for ld in seq}) == 1)]
        prep = {ri: p.driver_prep(res[ri], eqp) for ri in cand}
        infos.append({"ti": ti, "L": L, "options": options, "km": km, "tax": tax, "cand": cand, "eqp": eqp,
                      "prep": prep, "loads": seq})
    return infos


def _driver_iv(inf: dict, ri: int, opt: tuple) -> tuple[int, int]:
    """Créneau du chauffeur pour cette tournée sur ce moyen : de sa prise de
    poste à quai jusqu'au retour à la base."""
    q, size, _late = opt
    return q - inf["prep"][ri], q - inf["L"] + size


def _plan_cost(ctx: PlanContext, infos: list[dict], assign: dict) -> float:
    """Coût (centimes) d'une affectation {ti: (moyen, option)}."""
    p = ctx.params
    res = ctx.resources
    total = 0
    by_res = defaultdict(list)
    for inf in infos:
        if inf["ti"] not in assign:
            total += UNASSIGNED_PENALTY
            continue
        ri, opt = assign[inf["ti"]]
        r = res[ri]
        total += int(round((inf["km"] * r.km_cost + (0 if r.billing_flat else inf["tax"])) * 100))
        total += opt[2] * int(round(p.late_cost_per_minute * 100))
        if p.objective == "punctuality":
            total += opt[0] * int(round(p.early_cost_per_hour * 100 / 60))
        by_res[ri].append(_driver_iv(inf, ri, opt))
    for ri, iv in by_res.items():
        r = res[ri]
        span = max(e for _s, e in iv) - min(s_ for s_, _e in iv)
        total += int(round((r.fixed_cost + (p.vehicle_penalty if p.objective == "vehicles" else 0.0)) * 100))
        total += max(0, span - p.normal_work_minutes) * max(1, int(round(r.overtime_cost_per_min * 100)))
        if r.hour_cost:
            total += span * int(round(r.hour_cost * 100 / 60))
    return total


def _greedy(ctx: PlanContext, infos: list[dict], seed: dict | None = None, seed_infos: list[dict] | None = None) -> dict:
    """Affectation chronologique : chaque tournée va au moyen qui la prend au
    moindre coût — rotation de plus sur un moyen déjà payé (avec ses heures
    sup), ou nouveau moyen (avec son terme fixe). `seed` : affectations déjà
    faites, conservées (réparation)."""
    p = ctx.params
    res = ctx.resources
    late_c = p.late_cost_per_minute * 100
    state: dict = {}
    assign: dict = dict(seed or {})
    by_ti = {i["ti"]: i for i in (seed_infos or [])}
    for ti, (ri, opt) in (seed or {}).items():
        s_, e_ = _driver_iv(by_ti[ti], ri, opt)
        st = state.setdefault(ri, {"ivs": []})
        st["ivs"].append((s_, e_))
    order = sorted(infos, key=lambda inf: min(inf["options"], key=lambda o: (o[2], o[0]))[0])
    for inf in order:
        best = None
        for ri in inf["cand"]:
            r = res[ri]
            st = state.get(ri)
            km_c = (inf["km"] * r.km_cost + (0 if r.billing_flat else inf["tax"])) * 100
            if st is None:
                opt = min(inf["options"], key=lambda o: (o[2], o[0]))
                s_, e_ = _driver_iv(inf, ri, opt)
                fixed = r.fixed_cost + (p.vehicle_penalty if p.objective == "vehicles" else 0)
                cost = fixed * 100 + km_c + max(0, e_ - s_ - p.normal_work_minutes) * r.overtime_cost_per_min * 100 + opt[2] * late_c
            else:
                if len(st["ivs"]) >= max(1, int(p.max_trips)):
                    continue
                first = min(a for a, _b in st["ivs"])
                last = max(b for _a, b in st["ivs"])
                feas = []
                for o in inf["options"]:
                    s_, e_ = _driver_iv(inf, ri, o)
                    if any(s_ < b and e_ > a for a, b in st["ivs"]):
                        continue
                    if max(last, e_) - min(first, s_) > p.max_amplitude_minutes:
                        continue
                    feas.append(o)
                if not feas:
                    continue
                opt = min(feas, key=lambda o: (o[2], abs(_driver_iv(inf, ri, o)[0] - last)))
                s_, e_ = _driver_iv(inf, ri, opt)
                old = max(0, last - first - p.normal_work_minutes)
                new = max(0, max(last, e_) - min(first, s_) - p.normal_work_minutes)
                cost = km_c + (new - old) * r.overtime_cost_per_min * 100 + opt[2] * late_c
            if r.hour_cost:
                cost += (e_ - s_) * r.hour_cost * 100 / 60
            if best is None or cost < best[0]:
                best = (cost, ri, opt)
        if best is None:
            continue
        _c, ri, opt = best
        state.setdefault(ri, {"ivs": []})["ivs"].append(_driver_iv(inf, ri, opt))
        assign[inf["ti"]] = (ri, opt)
    return assign


def _schedule_trips(ctx: PlanContext, trips: list[dict], seconds: float, out: dict) -> None:
    res = ctx.resources
    infos = _trip_options(ctx, trips, out)
    greedy = _greedy(ctx, infos)
    best_assign, best_cost = greedy, _plan_cost(ctx, infos, greedy)
    out["schedule_status"] = "GREEDY"
    # Amélioration par CP-SAT, à partir de l'heuristique / CP-SAT refinement
    try:
        cp_assign = _cpsat(ctx, infos, greedy, seconds)
        if cp_assign is not None:
            c = _plan_cost(ctx, infos, cp_assign)
            if c < best_cost:
                best_assign, best_cost = cp_assign, c
                out["schedule_status"] = "CP-SAT"
    except Exception:  # noqa: BLE001 — l'heuristique suffit si l'amélioration échoue
        log.exception("planner_v2 : amélioration CP-SAT en échec, heuristique conservée")

    # Réparation : une tournée sans moyen est éclatée (une charge par tournée)
    # et replacée, plutôt que de laisser des PDV sans livraison.
    orphans = [inf for inf in infos if inf["ti"] not in best_assign]
    if orphans:
        pieces = [{"family": None, "loads": [ld]} for inf in orphans for ld in inf["loads"]]
        new_infos = _trip_options(ctx, pieces, out, offset=len(trips) + 1000)
        repaired = _greedy(ctx, new_infos, seed=best_assign, seed_infos=infos)
        if len(repaired) > len(best_assign):
            infos = [i for i in infos if i["ti"] in best_assign] + new_infos
            best_assign = repaired
            out["warnings"].append(f"{len(orphans)} tournée(s) sans moyen disponible ont été éclatées pour être livrées.")
        best_cost = _plan_cost(ctx, infos, best_assign)

    out["objective"] = best_cost / 100.0
    per_res = defaultdict(list)
    for inf in infos:
        if inf["ti"] not in best_assign:
            for ld in inf["loads"]:
                out["dropped"].append(_drop(ld, "Pas de moyen disponible à temps (amplitude, chevauchement)"))
            continue
        ri, opt = best_assign[inf["ti"]]
        per_res[ri].append((opt[0], inf))
    for ri, lst in per_res.items():
        r = res[ri]
        for k, (q, inf) in enumerate(sorted(lst, key=lambda x: x[0]), start=1):
            out["tours"].append({
                "resource_key": r.key, "resource_label": r.label, "own": r.kind == "own",
                "contract_id": r.contract.id if r.contract is not None else None,
                "trip": k, "departure": q,
                "stops": [{"pdv_id": ld.pdv_id, "temp": ld.temp, "eqp": ld.eqp, "load_key": ld.key,
                           "volumes": [[vid, e] for vid, e in ld.volumes]} for ld in inf["loads"]],
            })


def _cpsat(ctx: PlanContext, infos: list[dict], hint: dict, seconds: float):
    p = ctx.params
    res = ctx.resources
    model = cp_model.CpModel()
    H = day_offset(ctx.dispatch_date, shift_day(ctx.dispatch_date, p.max_deadline_offset)) + 2 * 1440
    late_c = int(round(p.late_cost_per_minute * 100))
    early_c = int(round(p.early_cost_per_hour * 100 / 60))
    objective = []
    by_res = defaultdict(list)
    tv = {}
    for inf in infos:
        ti = inf["ti"]
        opts = inf["options"]
        h = hint.get(ti)
        q = model.NewIntVar(min(o[0] for o in opts), max(o[0] for o in opts), f"q{ti}")
        size = model.NewIntVar(0, H, f"d{ti}")
        late = model.NewIntVar(0, H, f"l{ti}")
        model.AddAllowedAssignments([q, size, late], opts)
        end = model.NewIntVar(-H, 2 * H, f"e{ti}")
        model.Add(end == q - inf["L"] + size)
        if h:
            model.AddHint(q, h[1][0])
            model.AddHint(size, h[1][1])
            model.AddHint(late, h[1][2])
        un = model.NewBoolVar(f"u{ti}")
        xs = []
        for ri in inf["cand"]:
            prep = inf["prep"][ri]
            x = model.NewBoolVar(f"x{ti}_{ri}")
            model.AddHint(x, 1 if h and h[0] == ri else 0)
            iv = model.NewOptionalIntervalVar(q - prep, size + (prep - inf["L"]), end, x, f"i{ti}_{ri}")
            by_res[ri].append((x, iv, q - prep, end))
            r = res[ri]
            objective.append(x * int(round((inf["km"] * r.km_cost + (0 if r.billing_flat else inf["tax"])) * 100)))
            xs.append(x)
        model.AddHint(un, 0 if h else 1)
        model.Add(sum(xs) + un == 1)
        objective.append(un * UNASSIGNED_PENALTY)
        objective.append(late * late_c)
        if p.objective == "punctuality":
            objective.append(q * early_c)
        tv[ti] = (q, xs, inf["cand"], un)
    hint_res = defaultdict(list)
    info_by_ti = {i["ti"]: i for i in infos}
    for ti, (ri, opt) in hint.items():
        if ti in info_by_ti:
            hint_res[ri].append(_driver_iv(info_by_ti[ti], ri, opt))
    for ri, items in by_res.items():
        r = res[ri]
        model.AddNoOverlap([iv for _x, iv, _s, _e in items])
        used = model.NewBoolVar(f"used{ri}")
        for x, _iv, _s, _e in items:
            model.AddImplication(x, used)
        model.Add(sum(x for x, *_ in items) <= max(1, int(p.max_trips)))
        first = model.NewIntVar(-H, 2 * H, f"f{ri}")
        last = model.NewIntVar(-H, 2 * H, f"z{ri}")
        for x, _iv, s_, e_ in items:
            model.Add(first <= s_).OnlyEnforceIf(x)
            model.Add(last >= e_).OnlyEnforceIf(x)
        span = model.NewIntVar(0, 3 * H, f"span{ri}")
        model.Add(span >= last - first).OnlyEnforceIf(used)
        model.Add(span <= p.max_amplitude_minutes).OnlyEnforceIf(used)
        model.Add(span == 0).OnlyEnforceIf(used.Not())
        ot = model.NewIntVar(0, 3 * H, f"ot{ri}")
        model.Add(ot >= span - p.normal_work_minutes)
        hr = hint_res.get(ri)
        model.AddHint(used, 1 if hr else 0)
        if hr:
            f_, l_ = min(a for a, _b in hr), max(b for _a, b in hr)
            model.AddHint(first, f_)
            model.AddHint(last, l_)
            model.AddHint(span, l_ - f_)
            model.AddHint(ot, max(0, l_ - f_ - p.normal_work_minutes))
        else:
            model.AddHint(span, 0)
            model.AddHint(ot, 0)
        fixed = r.fixed_cost + (p.vehicle_penalty if p.objective == "vehicles" else 0.0)
        objective.append(used * int(round(fixed * 100)))
        objective.append(ot * max(1, int(round(r.overtime_cost_per_min * 100))))
        if r.hour_cost:
            objective.append(span * int(round(r.hour_cost * 100 / 60)))
    model.Minimize(sum(objective))
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = seconds
    solver.parameters.num_workers = 4
    status = solver.Solve(model)
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return None
    out = {}
    for inf in infos:
        q, xs, cand, un = tv[inf["ti"]]
        if solver.Value(un):
            continue
        ri = next(c for c, x in zip(cand, xs) if solver.Value(x))
        qv = solver.Value(q)
        opt = next(o for o in inf["options"] if o[0] == qv)
        out[inf["ti"]] = (ri, opt)
    return out
