import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { calcBoth, mcsOf } from '../engine/house';
import { syncUfh } from '../engine/house-draw';
import { syncNet } from '../engine/house-net';
import { tidyUnvalved } from '../engine/house-controls';
import { yearRes } from '../engine/house-sim';
import { useYearSims } from './useYearSim';
import type { Basis, House, HouseResult } from '../engine/house';
import { chain, newProject } from '../engine/house-scenarios';
import { deleteStored, hasSaved, listProjects, loadActive, newProjectId, openStored, projectKey, rawStored, readStored, saveProject, updateStored } from '../engine/projects';
import { download } from '../lib/util';
import { keepMaterials } from '../engine/data';
import { MAX_PROJECTS } from '../engine/limits';
import type { ProjectInfo } from '../engine/projects';
import type { Project, Scenario } from '../engine/house-scenarios';
import type { Stackup } from '../engine/library';

interface Ctx {
  project: Project;
  setProject: (fn: Project | ((p: Project) => Project)) => void;
  active: Scenario;
  house: House;
  setHouse: (fn: (h: House) => House) => void;
  /** Same edit, written to a copy so a page can mutate freely. */
  upd: (fn: (h: House) => void) => void;
  /** The active scenario on the selected basis, with the annual figures from its typical-year run (see annualFrom). */
  res: HouseResult;
  /** The active scenario's best estimate, whatever the basis: the MCS report reads its MCS result and its running costs. */
  best: HouseResult;
  /** Every scenario's best estimate (each carries its MCS result); pick() puts one on the selected basis. */
  results: Map<string, HouseResult>;
  /** Which basis the pages show: MCS design (the rules an installer is held to) or the best estimate. */
  basis: Basis;
  setBasis: (b: Basis) => void;
  pick: (r: HouseResult) => HouseResult;
  ordered: Scenario[];
  depth: (s: Scenario) => number;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  customStackups: Stackup[];
  setCustomStackups: (fn: (s: Stackup[]) => Stackup[]) => void;
  /** The projects stored in this browser, newest first, and which one is open. Opening or creating one starts a fresh undo history. */
  projects: ProjectInfo[];
  projectId: string;
  openProject: (id: string) => void;
  /** Opens a new project; false (and nothing made) at the beta's project limit. */
  createProject: (p: Project) => boolean;
  /** Below the beta's project limit, so a new one can be made. */
  canAddProject: boolean;
  deleteProject: (id: string) => void;
  /** Change any stored project; the open one goes through undo like any other edit. */
  editProject: (id: string, fn: (p: Project) => Project) => void;
  /** False once the browser has refused to store the latest edit. */
  saveOk: boolean;
  /** A shared snapshot on show instead of the user's own project: nothing can be edited or saved until it is closed. */
  shared: { name: string; id: string } | null;
  viewShared: (s: { name: string; id: string; project: Project } | null) => void;
}

// Houses are never mutated (edits go to a copy), so a scenario left untouched by an edit keeps its result, and so does undo.
const calcs = new WeakMap<House, HouseResult>();
const calcCached = (h: House) => { let r = calcs.get(h); if (!r) calcs.set(h, (r = calcBoth(h))); return r; };

/**
 * A scenario on the MCS basis, for the pages: its design figures, with the running costs and annual heat of the best
 * estimate, since MCS conventions are for sizing, not for predicting what the house will use.
 */
const onMcs = new WeakMap<HouseResult, HouseResult>();
export const mcsView = (best: HouseResult) => {
  let r = onMcs.get(best);
  if (!r) {
    const m = mcsOf(best);
    onMcs.set(best, (r = { ...m, annualKWh: best.annualKWh, annualFrom: best.annualFrom, months: best.months, htcYear: best.htcYear, cool: best.cool,
      hp: { ...best.hp, designEff: m.hp.designEff, spare: m.hp.spare } }));
  }
  return r;
};
const BASIS_KEY = 'insuliser.basis';
const savedBasis = (): Basis => { try { return localStorage.getItem(BASIS_KEY) === 'best' ? 'best' : 'mcs'; } catch { return 'mcs'; } };

const C = createContext<Ctx | null>(null);
export const useProject = (): Ctx => {
  const c = useContext(C);
  if (!c) throw new Error('useProject outside ProjectProvider');
  return c;
};

/** Every scenario's pipe runs read from their net (see house-net), as a project is opened; with no valves, a plan's leftovers tidied away. */
const netted = (p: Project): Project => { const s = p.scenarios.map((x) => ({ ...x, house: syncNet(tidyUnvalved(x.house)) })); return s.every((x, i) => x.house === p.scenarios[i].house) ? p : { ...p, scenarios: s }; };

export function ProjectProvider({ customStackups, setCustomStackups, children }: {
  customStackups: Stackup[]; setCustomStackups: Ctx['setCustomStackups']; children: ReactNode;
}) {
  // Undo / redo over the whole project (board 1f history). Edits typed in a field are grouped by the browser's own input events.
  const [first] = useState(loadActive);
  const [projectId, setProjectId] = useState(first.id);
  const [hist, setHist] = useState<{ past: Project[]; now: Project; future: Project[] }>(() => ({ past: [], now: netted(first.project), future: [] }));
  // A shared snapshot shown read-only: edits, undo and saving all leave the user's own project (hist) alone.
  const [view, setView] = useState<{ name: string; id: string; project: Project } | null>(null);
  const viewing = useRef(false);
  viewing.current = !!view;
  const project = view?.project ?? hist.now;
  // A first visit shows the start screen, so the demo house loaded behind it isn't saved until something changes; a project just opened needn't be saved again.
  const skipSave = useRef<Project | null>(hasSaved() ? null : project);
  const [ver, bump] = useState(0);
  const setProject: Ctx['setProject'] = (fn) => viewing.current
    // Read-only, but picking another scenario to look at is allowed.
    ? setView((v) => v && { ...v, project: { ...v.project, active: (typeof fn === 'function' ? fn(v.project) : fn).active } })
    : setHist((h) => {
      const next = typeof fn === 'function' ? fn(h.now) : fn;
      return next === h.now ? h : { past: [...h.past.slice(-49), h.now], now: next, future: [] };
    });
  const undo = () => !viewing.current && setHist((h) => (h.past.length ? { past: h.past.slice(0, -1), now: h.past[h.past.length - 1], future: [h.now, ...h.future] } : h));
  const redo = () => !viewing.current && setHist((h) => (h.future.length ? { past: [...h.past, h.now], now: h.future[0], future: h.future.slice(1) } : h));
  const [saveOk, setSaveOk] = useState(true);
  useEffect(() => { if (hist.now !== skipSave.current) setSaveOk(saveProject(projectId, hist.now)); }, [hist.now, projectId]);
  const show = (id: string, p0: Project) => { setView(null); const p = netted(p0); skipSave.current = p; setProjectId(id); setHist({ past: [], now: p, future: [] }); bump((n) => n + 1); };
  const openProject = (id: string) => {
    if (id === projectId) { setView(null); return; }
    const p = openStored(id);
    if (p) { setSaveOk(true); show(id, p); return; }
    const raw = rawStored(id);
    if (raw && confirm('This project can\'t be opened. Download its saved data to keep a copy?')) download(`project-${id}.json`, raw, 'application/json');
  };
  const createProject = (p: Project) => {
    if (listProjects().length >= MAX_PROJECTS) return false;
    keepMaterials(p.scenarios.flatMap((s) => s.house.buildups.flatMap((b) => b.layers))); // a copy of a shared project keeps the materials it borrowed
    const id = newProjectId(); setSaveOk(saveProject(id, p)); show(id, p);
    return true;
  };
  const deleteProject = (id: string) => {
    deleteStored(id);
    if (id !== projectId) { bump((n) => n + 1); return; }
    const next = listProjects()[0];
    const p = next && openStored(next.id);
    if (next && p) show(next.id, p); else createProject(newProject());
  };
  const editProject = (id: string, fn: (p: Project) => Project) => {
    if (id === projectId) setProject(fn); else { updateStored(id, fn); bump((n) => n + 1); }
  };
  // Another tab saved this project: take its version, so this tab's next save doesn't wipe out those edits.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key?.startsWith('insulation-visualiser.project')) bump((n) => n + 1); // the list of projects may have changed
      if (e.key !== projectKey(projectId) || !e.newValue) return;
      const p = readStored(projectId);
      if (p) show(projectId, p);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [projectId]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      // Text fields keep the browser's own typing undo; everywhere else (checkboxes, sliders, number fields, the canvas) undoes the project.
      if (!(e.ctrlKey || e.metaKey) || t?.matches?.('textarea, input:not([type]), input[type=text], input[type=search], [contenteditable]')) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); } else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const active = project.scenarios.find((s) => s.id === project.active) ?? project.scenarios[0];
  const setHouse: Ctx['setHouse'] = (fn) =>
    setProject((p) => ({ ...p, scenarios: p.scenarios.map((s) => (s.id === p.active ? { ...s, house: syncNet(tidyUnvalved(syncUfh(fn(s.house)))) } : s)) }));
  const upd: Ctx['upd'] = (fn) => setHouse((prev) => { const n = structuredClone(prev); fn(n); return n; });
  const houses = useMemo(() => project.scenarios.map((s) => s.house), [project.scenarios]);
  const sims = useYearSims(houses);
  // Year run ÷ degree days, per scenario: while an edit's run is going, its quick estimate is scaled by the last one so figures don't jump.
  const ratio = useRef(new Map<string, number>());
  const simsDone = sims.map((x) => (x ? 1 : 0)).join('');
  const results = useMemo(() => new Map(project.scenarios.map((s, i) => {
    const r = calcCached(s.house), sim = sims[i];
    if (sim && r.annualKWh > 0) ratio.current.set(s.id, sim.heatKWh / r.annualKWh);
    return [s.id, yearRes(s.house, r, sim, ratio.current.get(s.id) ?? 1)];
  })), [project.scenarios, simsDone]); // eslint-disable-line react-hooks/exhaustive-deps
  const ordered = useMemo(() => {
    const out: Scenario[] = [];
    const walk = (parent: string | null) => project.scenarios.filter((s) => s.parent === parent).forEach((s) => { out.push(s); walk(s.id); });
    walk(null);
    return out;
  }, [project.scenarios]);
  const depth = (s: Scenario) => chain(project, s.id).length - 1;
  const [basis, setBasisState] = useState<Basis>(savedBasis);
  const setBasis = (b: Basis) => { setBasisState(b); try { localStorage.setItem(BASIS_KEY, b); } catch { /* a convenience only */ } };
  const pick = (r: HouseResult) => (basis === 'mcs' ? mcsView(r) : r);
  const best = results.get(active.id)!;

  const projects = useMemo(() => listProjects(), [project, projectId, hist, ver]);
  const value: Ctx = {
    project, setProject, active, house: active.house, setHouse, upd, res: pick(best), best, results, basis, setBasis, pick, ordered, depth,
    undo, redo, canUndo: !view && hist.past.length > 0, canRedo: !view && hist.future.length > 0, customStackups, setCustomStackups,
    projects, projectId, openProject, createProject, canAddProject: projects.length < MAX_PROJECTS, deleteProject, editProject, saveOk,
    shared: view && { name: view.name, id: view.id }, viewShared: (s) => setView(s && { ...s, project: netted(s.project) }),
  };
  return <C.Provider value={value}>{children}</C.Provider>;
}
