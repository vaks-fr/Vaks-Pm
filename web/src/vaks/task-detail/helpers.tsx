/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import type { DependencyDto, SkillDto } from '@vaks-pm/shared';
import { api } from '../../api/client';
import React, { useEffect, useMemo, useState } from 'react';
import { availableAssigneeIds, type Task, type User, users as USERS } from '../data';
import { getOrgDefaultCountry, type HolidayHit, holidayHitsFor, loadHolidaysFor } from '../holidays';

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/* ---- Cache SWR des dépendances par projet --------------------------------
   Le drawer est monté/démonté à chaque ouverture : sans cache, les warnings
   FS (« Late start ») et la liste des prédécesseurs n'apparaissent qu'au
   retour du fetch → pop-in + décalage de layout à chaque ouverture. On sert
   la dernière réponse connue de façon synchrone, puis on revalide en fond.
   Les requêtes concurrentes (deux consommateurs dans le drawer) sont
   dédupliquées via `depsInflight`. */
export const depsCache = new Map<string, DependencyDto[]>();

export const depsInflight = new Map<string, Promise<DependencyDto[]>>();

export function loadDepsSWR(
  projectId: string,
  onData: (deps: DependencyDto[]) => void,
  serveStale = true,
): { cancel: () => void; done: Promise<void> } {
  let cancelled = false;
  if (serveStale) {
    const cached = depsCache.get(projectId);
    if (cached) onData(cached);
  }
  let inflight = depsInflight.get(projectId);
  if (!inflight) {
    inflight = api.listDependencies(projectId).finally(() => {
      depsInflight.delete(projectId);
    });
    depsInflight.set(projectId, inflight);
  }
  const done = inflight
    .then((deps) => {
      depsCache.set(projectId, deps);
      if (!cancelled) onData(deps);
    })
    .catch(() => { /* silencieux — l'état déjà affiché reste valable */ });
  return { cancel: () => { cancelled = true; }, done };
}

/** Convertit l'offset Vaks (jours depuis lundi) en YYYY-MM-DD pour `<input type="date">`. */
export function dueOffsetToIso(offset: number | null | undefined, monday: Date): string | null {
  if (offset == null) return null;
  const d = new Date(monday);
  d.setDate(monday.getDate() + offset);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Convertit "YYYY-MM-DD" en offset jours depuis lundi (entier signé). */
export function isoToDueOffset(iso: string, monday: Date): number {
  const [y, m, d] = iso.split('-').map(Number);
  // Comparaison en local time pour rester cohérent avec dueOffsetToIso.
  const target = new Date(y, m - 1, d);
  const ref = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate());
  return Math.round((+target - +ref) / 86_400_000);
}

/**
 * Calcule l'offset de la due date la plus courte à partir d'un `start`
 * (offset depuis monday) et d'une charge `estimateHours`. Modèle :
 *   - capacité quotidienne combinée = nombre d'assignees × HOURS_PER_DAY
 *     (les gens travaillent en parallèle sur la tâche)
 *   - on saute les week-ends (Mon-Fri par défaut)
 *
 * On travaille en LOCAL pour rester cohérent avec dueOffsetToIso /
 * isoToDueOffset qui sont aussi en local. (Une version "tout UTC" créait
 * un mismatch d'un jour avec ces fonctions dans les fuseaux négatifs.)
 *
 * Approximation MVP — on n'a pas le schedule réel de chaque user côté UI ;
 * le serveur affinera lors de l'allocation. C'est une suggestion : l'user
 * peut toujours surcharger la date manuellement après.
 */
export function computeSuggestedDueOffset(
  startOffset: number,
  estimateHours: number,
  assigneeCount: number,
  monday: Date,
  hoursPerDay = HOURS_PER_DAY,
): number {
  if (!(estimateHours > 0) || !(hoursPerDay > 0)) return startOffset;
  const N = Math.max(1, assigneeCount);
  const dailyCap = hoursPerDay * N;
  let remaining = estimateHours;
  const curDate = new Date(monday);
  curDate.setDate(monday.getDate() + startOffset);
  let curOffset = startOffset;
  let lastWorkOffset = startOffset;
  const MAX_OFFSET = startOffset + 365 * 5;
  while (remaining > 0.0001 && curOffset <= MAX_OFFSET) {
    const dow = curDate.getDay(); // 0=Dim, 6=Sam (local)
    if (dow !== 0 && dow !== 6) {
      const taken = Math.min(remaining, dailyCap);
      remaining -= taken;
      lastWorkOffset = curOffset;
      if (remaining <= 0.0001) break;
    }
    curDate.setDate(curDate.getDate() + 1);
    curOffset++;
  }
  return lastWorkOffset;
}

export function useOutside(ref: React.RefObject<HTMLElement | null>, onClose: () => void, active: boolean) {
  useEffect(() => {
    if (!active) return;
    function h(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener('pointerdown', h, true);
    return () => document.removeEventListener('pointerdown', h, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}

/**
 * Sous-ensemble des utilisateurs assignables aux tâches du projet courant.
 * Si `availableAssigneeIds` est null (config non chargée / aucune équipe), on
 * retombe sur l'annuaire complet.
 *
 * Les agents IA sont exclus par défaut (le modèle historique est « pull » — un
 * agent claim, il n'est pas assigné). `includeAgents` (projets `agentsEnabled`)
 * les réintègre : un humain peut alors assigner un agent **membre** du projet
 * (le nudge se déclenche sur `task.assigned`). `availableAssigneeIds` contient
 * déjà les membres directs (agents inclus), donc seuls les agents membres
 * apparaissent ; le serveur re-valide de toute façon (agentsEnabled + membership).
 */
export function pickableUsers(includeAgents = false): User[] {
  const base = includeAgents ? USERS : USERS.filter((u) => u.kind !== 'AGENT');
  if (!availableAssigneeIds || availableAssigneeIds.size === 0) return base;
  return base.filter((u) => availableAssigneeIds!.has(u.id));
}

/* ---- mention-aware comment body ---- */
export function renderBody(body: string) {
  const shorts = new Set(USERS.map((u) => u.short.toLowerCase()));
  return body.split(/(@\w+)/g).map((seg, i) => {
    if (seg[0] === '@' && shorts.has(seg.slice(1).toLowerCase())) {
      return (
        <span className="mention" key={i}>
          {seg}
        </span>
      );
    }
    return <React.Fragment key={i}>{seg}</React.Fragment>;
  });
}

export interface ToastInput {
  actor: User;
  text: string;
  warn?: boolean;
}

/**
 * Hook : pour la tâche courante, résout les jours fériés à signaler.
 *   - Si la tâche a au moins un assignee : on prend le pays de chacun
 *     (User.countryCode, ou défaut org si null).
 *   - Sinon : on prend uniquement le pays par défaut de l'organisation.
 * Retourne une fonction `(offset:number|null) => HolidayHit[]` à utiliser
 * sur les champs date pour décider d'afficher l'avertissement.
 */
export function useTaskHolidayCheck(task: Task, monday: Date) {
  const [orgDefault, setOrgDefault] = useState<string | null>(null);
  const [maps, setMaps] = useState<Map<string, Map<string, string>> | null>(null);

  // Charge le défaut org une seule fois.
  useEffect(() => {
    let cancelled = false;
    getOrgDefaultCountry().then((c) => {
      if (!cancelled) setOrgDefault(c);
    });
    return () => { cancelled = true; };
  }, []);

  // Pays pertinents pour cette tâche. Dépend du défaut org + des assignees.
  const countries = useMemo(() => {
    const out = new Set<string>();
    if (task.assignees.length > 0) {
      for (const uid of task.assignees) {
        const u = USERS.find((x) => x.id === uid);
        const cc = (u?.countryCode || orgDefault || '').toUpperCase();
        if (/^[A-Z]{2}$/.test(cc)) out.add(cc);
      }
    } else if (orgDefault) {
      out.add(orgDefault.toUpperCase());
    }
    return out;
  }, [task.assignees, orgDefault]);

  // Dates concernées pour borner les années à charger (start, due, aujourd'hui en filet).
  const dates = useMemo(() => {
    const arr: Date[] = [new Date()];
    if (task.start != null) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + task.start);
      arr.push(d);
    }
    if (task.due != null) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + task.due);
      arr.push(d);
    }
    return arr;
  }, [task.start, task.due, monday]);

  useEffect(() => {
    let cancelled = false;
    if (countries.size === 0) {
      setMaps(null);
      return;
    }
    loadHolidaysFor(countries, dates).then((m) => {
      if (!cancelled) setMaps(m);
    });
    return () => { cancelled = true; };
  }, [countries, dates]);

  return (offset: number | null | undefined): HolidayHit[] => {
    if (offset == null || !maps) return [];
    const d = new Date(monday);
    d.setDate(monday.getDate() + offset);
    return holidayHitsFor(d, maps);
  };
}

/* ============================================================ PANEL */
// Catalogue de skills + maxLevel mis en cache côté module pour éviter de
// refetcher à chaque ouverture du panneau. Invalidé naturellement à chaque
// reload de la page (suffisant pour cette donnée à faible volatilité).
export const skillsCatalogCache: { current: SkillDto[] | null } = { current: null };

export const skillsMaxLevelCache: { current: number } = { current: 10 };

/* ============================================================
   Estimate field.
   - Regular task: editable number input (hours).
   - Group: read-only sum of all descendant non-group tasks. Updated live
     from local state — when a child's estimate changes, the Workspace's
     updateTask propagates the new sum up to every ancestor group both
     locally and via the API.
   ============================================================ */
/**
 * Heures par jour ouvré — **valeur de repli uniquement**. La vraie valeur vient
 * désormais du backend (`org.hoursPerDay`, panneau admin > Working Time), exposée
 * via `/admin/settings/public` et lue dans les composants par
 * `useAuth().orgSettings.hoursPerDay`. Cette constante ne sert plus que de défaut
 * statique (composants non montés sous l'AuthProvider, ou paramètre optionnel).
 */
export const HOURS_PER_DAY = 8;

/* ============================================================
   Allocations section (Phase 5)
   Liste les allocations (user × plage × h/jour) pour la tâche.
   Permet de saisir directement "2h/j sur 10 jours" sans passer
   par la vue Workload. Total prévu calculé en jours ouvrés
   Mon-Fri × hoursPerDay, comparé à `task.estimate` pour
   afficher un warning d'overrun.
   ============================================================ */
export function workdaysBetweenIso(startIso: string, endIso: string): number {
  if (!startIso || !endIso) return 0;
  const s = new Date(startIso + 'T00:00:00Z');
  const e = new Date(endIso + 'T00:00:00Z');
  if (isNaN(+s) || isNaN(+e) || +e < +s) return 0;
  let count = 0;
  for (let d = +s; d <= +e; d += 86_400_000) {
    const dow = new Date(d).getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}
