/* ============================================================
   Vaks — Task detail panel (right drawer)
   Editable props · checklist · time tracking (timer) · comments + @mentions
   ============================================================ */
import { type BoardSubStatus, type Column, columns as COLUMNS, type Comment, currentUser, labels as LABELS, type Priority, projects as PROJECTS, type Task, type TimeEntry, type User, userById, users as USERS } from './data';
import { computeSuggestedDueOffset, depsCache, dueOffsetToIso, isoToDueOffset, loadDepsSWR, pickableUsers, renderBody, skillsCatalogCache, skillsMaxLevelCache, type ToastInput, useTaskHolidayCheck } from './task-detail/helpers';
import { useFormat } from '../lib/format';
import { useTranslation } from 'react-i18next';
import { useConfirm } from './confirm';
import { labelForLevel, useAuth } from '../auth/AuthContext';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiGetTaskCustomFields, apiPatchTask } from './api';
import { type AssigneeSuggestionDto, type DependencyDto, DependencyType, type SkillDto } from '@vaks-pm/shared';
import { api } from '../api/client';
import { Avatar, AvatarStack, fmt, Icon, NumberStepper, PriorityDot, subOf, Tag } from './primitives';
import { DependencyGapWarning, DependencyWarning, Dropdown, EstimateField, HolidayWarning, MentionInput, RequiredSkillChip } from './task-detail/widgets';
import { localizeColName } from './colLabel';
import { useEscapeKey } from './projects/shared';
import { DependentShiftModal, HoldReasonModal, PredecessorBlockModal, SkillRequestModal } from './task-detail/modals';
import { PlanningSection, StartDateRow } from './task-detail/PlanningSection';
import { GroupChildrenSection } from './task-detail/GroupChildrenSection';
import { RecurrenceSection } from './task-detail/RecurrenceSection';
import { AgentActivityPanel, useAgentActivity } from './task-detail/AgentActivityPanel';
import { AttachmentsSection, useTaskAttachments } from './task-detail/AttachmentsSection';
import { TimeTab, useManualTime } from './task-detail/TimeTab';
import { WatchButton } from './task-detail/WatchButton';
import { CustomFieldValuesSection } from './CustomFieldValuesSection';
import { AllocationsSection } from './task-detail/AllocationsSection';

// Ré-exports : API publique inchangée pour les importeurs existants.
export { HOURS_PER_DAY } from './task-detail/helpers';
export { PredecessorBlockModal, HoldReasonModal, SkillRequestModal } from './task-detail/modals';

export function TaskDetail({
  task,
  monday,
  projectId,
  foreign,
  comments,
  entries,
  allTasks,
  onClose,
  onUpdate,
  onUpdateOther,
  onMoveColumn,
  onAddComment,
  onAddTime,
  onToggleCheck,
  onDelete,
  pushToast,
  onCreateLabel,
  subStatuses = [],
}: {
  task: Task;
  monday: Date;
  /** Permet de fetcher les dépendances du projet pour avertir des violations
   *  FS quand l'utilisateur change la start date manuellement. */
  projectId?: string;
  /** Vrai si la tâche appartient à un autre projet que celui actuellement
   *  ouvert (ex. ouverture depuis la vue Workload en scope global). Affiche un
   *  bandeau d'avertissement. */
  foreign?: boolean;
  comments: Comment[];
  entries: TimeEntry[];
  allTasks: Task[];
  onClose: () => void;
  onUpdate: (patch: Partial<Task>) => void;
  /** Optimistic update for ANOTHER task (used by cascade flows). Falls back to direct API if absent. */
  onUpdateOther?: (id: string, patch: Partial<Task>) => void;
  /** Déplace la tâche vers une colonne (persiste le statut via l'API move).
   *  `completePredecessors` autorise la clôture en cascade des prédécesseurs. */
  onMoveColumn?: (columnId: string, opts?: { completePredecessors?: boolean }) => void;
  onAddComment: (body: string) => void;
  onAddTime: (entry: TimeEntry) => void;
  onToggleCheck: (itemId: string) => void;
  onDelete: () => void;
  pushToast: (t: ToastInput) => void;
  /** Crée un label dans le projet et renvoie le label réel (id serveur) ou null. */
  onCreateLabel?: (name: string) => Promise<{ id: string } | null>;
  /** Sous-statuts (Custom Status) applicables au projet courant. Le sélecteur
   *  n'offre que ceux du statut courant de la tâche (changer de phase se fait
   *  par le statut, pas par le sous-statut). */
  subStatuses?: BoardSubStatus[];
}) {
  const fmtDate = useFormat();
  const { t } = useTranslation('tasks');
  const confirm = useConfirm();
  const { orgSettings, can } = useAuth();
  const levelScale = orgSettings.skillsLevelScale;

  // Onglets du panneau (redesign « tabbed ») : un seul jeu de contenu visible
  // à la fois pour réduire le scroll « tout en même temps ». Les avertissements
  // et le récapitulatif restent au-dessus des onglets (jamais masqués).
  const [tab, setTab] = useState<'details' | 'fields' | 'planning' | 'time' | 'ai' | 'activity'>('details');

  // Nombre de champs personnalisés applicables : sert à n'afficher l'onglet
  // « Champs » que s'il y en a (comme l'onglet IA). Le contenu est rendu par
  // CustomFieldValuesSection, qui recharge sa propre donnée à l'ouverture.
  const [cfCount, setCfCount] = useState<number>(0);
  useEffect(() => {
    if (foreign) { setCfCount(0); return; }
    let alive = true;
    apiGetTaskCustomFields(task.id)
      .then((rows) => { if (alive) setCfCount(rows.length); })
      .catch(() => { if (alive) setCfCount(0); });
    return () => { alive = false; };
  }, [task.id, foreign]);

  // Le projet effectif de la tâche : on résout par `projectId` (prop) ou par
  // le champ `projectId` posé sur la tâche au moment du toVaksTask. Fallback
  // PROJECTS[0] uniquement si rien n'est trouvé (cas dégradé maquette).
  // Déclaré ici (haut du composant) car des effets ci-dessous (onglet AI) le lisent.
  const proj =
    PROJECTS.find((p) => p.id === (projectId ?? task.projectId)) ?? PROJECTS[0];

  // ---- Activité agent (onglet AI) : rechargée à l'ouverture de l'onglet ----
  const { aiActivity, aiLoading } = useAgentActivity(tab === 'ai', task.id, foreign, proj?.agentsEnabled);

  const manualTime = useManualTime(monday, onAddTime);
  // Création de label en ligne depuis le dropdown des labels.
  const [newLabelName, setNewLabelName] = useState('');
  const submitNewLabel = async () => {
    const name = newLabelName.trim();
    if (!name || !onCreateLabel) return;
    const created = await onCreateLabel(name);
    if (created) onUpdate({ labels: [...task.labels, created.id] });
    setNewLabelName('');
  };
  // Wrap onUpdate : si on touche à start ou estimate ET que la due est null,
  // on auto-suggère la due la plus courte en fonction du nombre d'assignees.
  // L'utilisateur peut toujours surcharger ensuite (on ne touche pas une due
  // déjà posée). Demandé pour fluidifier la création de plan.
  const onUpdateAuto = useCallback(
    (patch: Partial<Task>) => {
      const touchedStartOrEstimate = 'start' in patch || 'estimate' in patch;
      const nextStart = 'start' in patch ? patch.start : task.start;
      const nextEstimate = 'estimate' in patch ? patch.estimate : task.estimate;
      const nextDue = 'due' in patch ? patch.due : task.due;
      if (
        touchedStartOrEstimate &&
        nextStart != null &&
        nextEstimate != null &&
        nextEstimate > 0 &&
        nextDue == null
      ) {
        const suggested = computeSuggestedDueOffset(
          nextStart,
          nextEstimate,
          task.assignees?.length ?? 0,
          monday,
          orgSettings.hoursPerDay,
        );
        onUpdate({ ...patch, due: suggested });
      } else {
        onUpdate(patch);
      }
    },
    [task.start, task.estimate, task.due, task.assignees, monday, onUpdate],
  );
  // Patch d'une AUTRE tâche (ex. successeurs à décaler quand on change la due).
  // Utilise le hook parent s'il existe (maj du board en mémoire), sinon
  // persiste directement via l'API.
  const patchOtherTask = useCallback(
    (id: string, patch: Partial<Task>) => {
      if (onUpdateOther) onUpdateOther(id, patch);
      else
        apiPatchTask(id, patch, monday).catch((err) => {
          // eslint-disable-next-line no-console
          console.error('apiPatchTask failed', err);
          alert((err as Error).message);
        });
    },
    [onUpdateOther, monday],
  );

  // Prompt « décaler les tâches dépendantes » quand on modifie la due date.
  // Propagation transitive : chaque tâche décalée conserve sa durée (la due
  // suit le start), ce qui fait cascader le décalage à TOUTE la chaîne FS.
  const [depShiftPrompt, setDepShiftPrompt] = useState<{
    successors: {
      id: string;
      title: string;
      oldStart: number | null;
      newStart: number;
      oldDue: number | null;
      newDue: number | null;
    }[];
  } | null>(null);

  const attachmentsState = useTaskAttachments(task.id, pushToast);

  // ---------- Skills (catalogue org + suggestions assignees) ----------
  // Le catalogue est org-global, chargé une fois et caché en module-level
  // dans skillsCatalogCache pour éviter de fetcher à chaque ouverture d'un
  // TaskDetail. Les suggestions d'assignees, elles, sont fetchées par tâche
  // et rafraîchies quand task.id / task.requiredSkillId / fenêtre changent.
  const [skillsCatalog, setSkillsCatalog] = useState<SkillDto[]>(
    () => skillsCatalogCache.current ?? [],
  );
  const [skillsMaxLevel, setSkillsMaxLevel] = useState<number>(skillsMaxLevelCache.current);
  const [suggestions, setSuggestions] = useState<AssigneeSuggestionDto[]>([]);
  useEffect(() => {
    if (skillsCatalog.length > 0) return;
    api.listSkills()
      .then((list) => {
        skillsCatalogCache.current = list;
        setSkillsCatalog(list);
      })
      .catch(() => { /* non bloquant */ });
    api.getPublicSettings()
      .then((s) => {
        const n = s?.skillsMaxLevel;
        if (typeof n === 'number' && n >= 1 && n <= 100) {
          skillsMaxLevelCache.current = n;
          setSkillsMaxLevel(n);
        }
      })
      .catch(() => { /* défaut 10 */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const requiredSkill = useMemo(
    () => skillsCatalog.find((s) => s.id === task.requiredSkillId) ?? null,
    [skillsCatalog, task.requiredSkillId],
  );
  useEffect(() => {
    // (Re)charge les suggestions à chaque changement de tâche ou de skill.
    let cancelled = false;
    const from = task.start != null
      ? new Date(monday.getTime() + task.start * 86_400_000).toISOString().slice(0, 10)
      : undefined;
    const to = task.due != null
      ? new Date(monday.getTime() + task.due * 86_400_000).toISOString().slice(0, 10)
      : undefined;
    api.suggestAssignees(task.id, { from, to })
      .then((rows) => { if (!cancelled) setSuggestions(rows); })
      .catch(() => { /* non bloquant */ });
    return () => { cancelled = true; };
  }, [task.id, task.requiredSkillId, task.requiredSkillLevel, task.start, task.due, monday]);

  // Catalogue restreint au périmètre des équipes du projet (soft scoping).
  // `scoped=false` ⇒ aucune équipe sur le projet ⇒ fallback catalogue complet.
  const [scopedSkills, setScopedSkills] = useState<SkillDto[] | null>(null);
  const [skillsScoped, setSkillsScoped] = useState(false);
  const [canRequestSkill, setCanRequestSkill] = useState(false);
  const [requestModal, setRequestModal] = useState<{ initialName: string } | null>(null);
  // Picker d'assignés : par défaut on filtre sur le skill requis ; ce flag
  // lève le filtre pour montrer tous les membres. Remis à false quand le
  // skill requis change (sinon on garderait un filtre levé hors contexte).
  const [showAllAssignees, setShowAllAssignees] = useState(false);
  useEffect(() => {
    setShowAllAssignees(false);
  }, [task.requiredSkillId, task.requiredSkillLevel]);
  useEffect(() => {
    const pid = projectId ?? task.projectId;
    if (!pid) {
      setScopedSkills(null);
      return;
    }
    let cancelled = false;
    api
      .availableProjectSkills(pid)
      .then((r) => {
        if (cancelled) return;
        setScopedSkills(r.skills);
        setSkillsScoped(r.scoped);
        setCanRequestSkill(!!r.canRequestSkill);
      })
      .catch(() => {
        if (!cancelled) setScopedSkills(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, task.projectId]);
  // Catalogue présenté dans le picker : périmètre projet si dispo, sinon org.
  const pickerCatalog = scopedSkills ?? skillsCatalog;
  // Le skill requis actuel est-il hors périmètre des équipes du projet ?
  const requiredSkillOutOfScope = useMemo(
    () =>
      !!requiredSkill &&
      skillsScoped &&
      scopedSkills !== null &&
      !scopedSkills.some((s) => s.id === requiredSkill.id),
    [requiredSkill, skillsScoped, scopedSkills],
  );

  const sub = subOf(task);
  const due = fmt.due(task.due, monday);
  // Pour une tâche d'un autre projet (`foreign`), `task.col` référence une
  // colonne du board de CET autre projet, absente du store `COLUMNS` courant.
  // On retombe alors sur une colonne synthétique pour ne pas crasher (le statut
  // précis n'est pas éditable depuis ce contexte — voir bandeau d'avertissement).
  const col =
    COLUMNS.find((c) => c.id === task.col) ??
    ({ id: task.col, name: '—', status: 'todo', wip: null } as Column);
  const holidayCheck = useTaskHolidayCheck(task, monday);
  const startHolidayHits = holidayCheck(task.start);
  const dueHolidayHits = holidayCheck(task.due);

  // Dépendances du projet pour avertir des violations FS (la start date ne
  // doit pas être avant la due date d'une tâche prédécesseur + lag).
  const [taskDeps, setTaskDeps] = useState<DependencyDto[]>(
    // Valeur connue servie dès le premier rendu : les warnings FS sont
    // affichés immédiatement, sans pop-in (revalidation dans l'effet).
    () => (projectId && depsCache.get(projectId)) || [],
  );
  useEffect(() => {
    if (!projectId) {
      setTaskDeps([]);
      return;
    }
    const sub = loadDepsSWR(projectId, setTaskDeps);
    return sub.cancel;
  }, [projectId]);

  /** Prédécesseurs TRANSITIFS (toutes natures de dépendance) NON terminés :
   *  on remonte toute la chaîne (prédécesseurs des prédécesseurs inclus) tant
   *  qu'on croise des tâches ouvertes ; un prédécesseur déjà terminé arrête
   *  l'exploration sur sa branche. Une tâche est « terminée » si sa colonne a
   *  le statut `done`. Sert au pré-check avant de passer la tâche à « Done ». */
  const blockingPreds = useMemo(() => {
    const isDone = (t: Task) => COLUMNS.find((c) => c.id === t.col)?.status === 'done';
    // Index prédécesseurs par successeur (toutes natures de dépendance).
    const predsOf = new Map<string, string[]>();
    for (const d of taskDeps) {
      predsOf.set(d.successorId, [...(predsOf.get(d.successorId) ?? []), d.predecessorId]);
    }
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const out: Task[] = [];
    const collected = new Set<string>();
    const visited = new Set<string>([task.id]);
    let frontier = [task.id];
    while (frontier.length) {
      const next: string[] = [];
      for (const sid of frontier) {
        for (const pid of predsOf.get(sid) ?? []) {
          if (visited.has(pid)) continue;
          visited.add(pid);
          const pred = byId.get(pid);
          if (!pred || isDone(pred)) continue; // branche satisfaite : on s'arrête
          if (!collected.has(pid)) {
            collected.add(pid);
            out.push(pred);
          }
          next.push(pid);
        }
      }
      frontier = next;
    }
    return out;
  }, [task.id, taskDeps, allTasks]);

  // Popup affiché quand on tente de clôturer une tâche dont des prédécesseurs
  // restent ouverts. `col` = colonne « Done » cible choisie.
  const [predBlock, setPredBlock] = useState<Column | null>(null);

  // Édition de la raison de mise en pause (tâche déjà en colonne On Hold).
  const [holdEdit, setHoldEdit] = useState(false);
  const onHold = !foreign && col.status === 'hold';

  /** Sélection d'une colonne de statut dans le dropdown. Pour la colonne
   *  « Done » avec des prédécesseurs ouverts, on intercepte pour afficher le
   *  popup. Sinon on persiste directement via l'API move. */
  function pickColumn(c: Column, completePredecessors = false) {
    if (c.status === 'done' && !completePredecessors && blockingPreds.length > 0) {
      setPredBlock(c);
      return;
    }
    // Optimistic local (col + avancement 100 % pour Done) ; persistance réelle
    // via onMoveColumn (endpoint move). Fallback onUpdate si non câblé.
    onUpdate({ col: c.id, progress: c.status === 'done' ? 100 : task.progress });
    if (onMoveColumn) onMoveColumn(c.id, { completePredecessors });
  }

  /** Analyse des 4 types de dépendance sur la start date (Lot 1c.3, généralise
   *  l'ancien calcul FS-only) :
   *   - violation (rouge) : start < plancher calculé → contrainte non respectée
   *   - gap (jaune)       : start > plancher calculé → démarrage en retard
   *  FS/SS contraignent directement le start ; FF/SF contraignent la due date
   *  de CETTE tâche, ramenée à un plancher de start via sa propre durée
   *  (approximation en jours calendaires, cohérente avec le reste de l'UI —
   *  pas le CPM jours-ouvrés exact du backend). `predDue` porte l'ancre du
   *  prédécesseur pertinente pour ce type (sa due date pour FS/FF, son start
   *  pour SS/SF — `anchorIsStart` distingue les deux pour l'affichage).
   *  Calculé en une passe pour éviter de re-parcourir les deps deux fois. */
  const { startDateConflicts, startDateGaps } = useMemo(() => {
    const conflicts: { predTitle: string; predDue: number; minStart: number; lagDays: number; anchorIsStart: boolean }[] = [];
    const gaps: { predTitle: string; predDue: number; minStart: number; lagDays: number; gapDays: number; anchorIsStart: boolean }[] = [];
    if (task.start == null) return { startDateConflicts: conflicts, startDateGaps: gaps };
    const myDuration = task.due != null ? Math.max(0, task.due - task.start) : 0;
    for (const d of taskDeps) {
      if (d.successorId !== task.id) continue;
      const pred = allTasks.find((x) => x.id === d.predecessorId);
      if (!pred) continue;
      const lag = d.lagDays ?? 0;
      const anchorIsStart = d.type === DependencyType.SS || d.type === DependencyType.SF;
      const predAnchor = anchorIsStart ? pred.start : pred.due;
      if (predAnchor == null) continue;
      const constrainsEnd = d.type === DependencyType.FF || d.type === DependencyType.SF;
      const rawConstraint = predAnchor + lag;
      const minStart = constrainsEnd ? rawConstraint - myDuration : rawConstraint;
      if (task.start < minStart) {
        conflicts.push({ predTitle: pred.title, predDue: predAnchor, minStart, lagDays: lag, anchorIsStart });
      } else if (task.start > minStart) {
        gaps.push({
          predTitle: pred.title, predDue: predAnchor, minStart, lagDays: lag,
          gapDays: task.start - minStart, anchorIsStart,
        });
      }
    }
    return { startDateConflicts: conflicts, startDateGaps: gaps };
  }, [task.id, task.start, task.due, taskDeps, allTasks]);

  /**
   * Quand la due date de cette tâche change, calcule la cascade complète des
   * décalages le long de la chaîne de dépendances FS.
   *
   *  - On parcourt le graphe de dépendances (4 types, Lot 1c.3 — avant : FS
   *    seul) en ordre topologique (prédécesseurs avant successeurs), en
   *    injectant la NOUVELLE due pour la tâche courante.
   *  - Pour chaque tâche, contrainte de START = max sur ses prédécesseurs de
   *    l'ancre pertinente + lag (due effective pour FS, start effectif pour
   *    SS ; pour FF/SF la contrainte porte sur la DUE de cette tâche,
   *    ramenée à un plancher de start via sa propre durée — approximation
   *    calendaire, cohérente avec le reste de l'UI). Si elle démarre trop tôt
   *    (ou n'a pas de start), on la décale à cette contrainte ; sinon (gap
   *    volontaire) on la laisse — et la cascade s'arrête sur cette branche
   *    (sa due ne bouge pas).
   *  - Une tâche décalée CONSERVE sa durée : la due suit le start du même
   *    delta, ce qui propage le décalage à ses propres successeurs.
   *
   * Retourne la liste des tâches à décaler (start + due), hors tâche courante.
   */
  function computeDependentShifts(newDue: number | null) {
    const out: {
      id: string;
      title: string;
      oldStart: number | null;
      newStart: number;
      oldDue: number | null;
      newDue: number | null;
    }[] = [];
    if (newDue == null) return out;

    // Graphe limité aux tâches connues, TOUS types de dépendance (avant :
    // FS seul — SS/FF/SF ne débloquaient/décalaient jamais rien).
    const known = new Set(allTasks.map((t) => t.id));
    const deps = taskDeps.filter(
      (d) => known.has(d.predecessorId) && known.has(d.successorId),
    );
    const predsOf = new Map<string, { pred: string; lag: number; type: DependencyType }[]>();
    const succsOf = new Map<string, string[]>();
    const indeg = new Map<string, number>();
    for (const id of known) indeg.set(id, 0);
    for (const d of deps) {
      predsOf.set(d.successorId, [
        ...(predsOf.get(d.successorId) ?? []),
        { pred: d.predecessorId, lag: d.lagDays ?? 0, type: d.type },
      ]);
      succsOf.set(d.predecessorId, [...(succsOf.get(d.predecessorId) ?? []), d.successorId]);
      indeg.set(d.successorId, (indeg.get(d.successorId) ?? 0) + 1);
    }

    // Tri topologique (Kahn). En cas de cycle (théoriquement bloqué côté
    // serveur), les nœuds restants sont simplement ignorés.
    const work = new Map(indeg);
    const queue: string[] = [];
    for (const [id, deg] of work) if (deg === 0) queue.push(id);
    const order: string[] = [];
    while (queue.length) {
      const n = queue.shift()!;
      order.push(n);
      for (const s of succsOf.get(n) ?? []) {
        work.set(s, (work.get(s) ?? 0) - 1);
        if ((work.get(s) ?? 0) === 0) queue.push(s);
      }
    }

    // Dues/starts effectifs propagés le long de la chaîne (SS/SF ont besoin du
    // start effectif du prédécesseur, pas seulement de sa due).
    const effDue = new Map<string, number | null>();
    const effStart = new Map<string, number | null>();
    for (const t of allTasks) {
      effDue.set(t.id, t.due ?? null);
      effStart.set(t.id, t.start ?? null);
    }
    effDue.set(task.id, newDue);
    const anchorFor = (predId: string, type: DependencyType): number | null =>
      type === DependencyType.SS || type === DependencyType.SF
        ? effStart.get(predId) ?? null
        : effDue.get(predId) ?? null;

    for (const id of order) {
      if (id === task.id) continue; // sa due est fixée par l'utilisateur
      const preds = predsOf.get(id) ?? [];
      if (!preds.length) continue;
      const t = allTasks.find((x) => x.id === id);
      if (!t) continue;
      // Durée courante de CETTE tâche (jours calendaires) — sert à convertir
      // une contrainte FF/SF (posée sur sa due) en plancher de start.
      const myDuration = t.start != null && t.due != null ? Math.max(0, t.due - t.start) : 0;
      let constraint: number | null = null;
      for (const { pred, lag, type } of preds) {
        const anchor = anchorFor(pred, type);
        if (anchor == null) continue;
        const raw = anchor + lag;
        const constrainsEnd = type === DependencyType.FF || type === DependencyType.SF;
        const c = constrainsEnd ? raw - myDuration : raw;
        if (constraint == null || c > constraint) constraint = c;
      }
      if (constraint == null) continue;
      const oldStart = t.start ?? null;
      // Gap volontaire : la tâche démarre déjà après la contrainte → on ne
      // touche pas, et la cascade s'arrête ici (sa due ne bouge pas).
      if (oldStart != null && oldStart >= constraint) continue;
      const newStart = constraint;
      // Conserve la durée : décale la due du même delta (si start+due connus).
      const oldDue = t.due ?? null;
      const computedNewDue =
        oldStart != null && oldDue != null ? oldDue + (newStart - oldStart) : oldDue;
      effDue.set(id, computedNewDue);
      effStart.set(id, newStart);
      out.push({ id, title: t.title, oldStart, newStart, oldDue, newDue: computedNewDue });
    }
    return out;
  }

  // Échap ferme le panneau via la PILE partagée (`useEscapeKey`) : un dialogue
  // ouvert par-dessus (aperçu de document…) est en haut de la pile et se ferme
  // seul. Un écouteur brut sur window fermait aussi le panneau derrière lui.
  useEscapeKey(onClose);

  return (
    <div className="td-overlay">
      <div className="td-scrim" onClick={onClose} />
      <aside className="td-drawer" role="dialog" aria-label={t('detail.dialogLabel')}>
        {/* header */}
        <div className="td-head">
          <div className="row gap2" style={{ minWidth: 0 }}>
            <span className="td-pkey mono" style={{ color: `oklch(0.6 0.15 ${proj.color})` }}>
              {proj.key}
            </span>
            <span className="mono td-key">{task.key}</span>
          </div>
          <div className="row gap1">
            <WatchButton taskId={task.id} pushToast={pushToast} />
            <Dropdown
              align="right"
              width={180}
              trigger={
                <button className="icon-btn" title={t('detail.more')} aria-label={t('detail.moreActions')}>
                  <Icon name="dots" size={18} />
                </button>
              }
            >
              <button
                className="dd-item"
                style={{ color: 'oklch(0.72 0.18 25)' }}
                onClick={async () => {
                  if (await confirm({ title: t('common:delete'), message: t('confirmDelete', { title: task.title }), confirmLabel: t('common:delete'), danger: true })) {
                    onDelete();
                  }
                }}
              >
                <Icon name="x" size={14} /> {t('detail.deleteTask')}
              </button>
            </Dropdown>
            <button className="icon-btn" onClick={onClose} aria-label={t('common:close')}>
              <Icon name="x" size={18} />
            </button>
          </div>
        </div>

        <div className="td-body">
          {foreign && (
            <div className="td-foreign-banner" role="note">
              <Icon name="warn" size={14} />
              <span>
                {t('detail.foreignBanner')}
                {proj?.name ? <> — <b>{proj.name}</b></> : null}
              </span>
            </div>
          )}
          {/* title (cliquable / éditable — pencil affordance) */}
          <div className="td-editable td-title-wrap" style={{ position: 'relative' }}>
            <textarea
              className="td-title"
              value={task.title}
              rows={1}
              onChange={(e) => onUpdate({ title: e.target.value })}
              onInput={(e) => {
                const el = e.target as HTMLTextAreaElement;
                el.style.height = 'auto';
                el.style.height = el.scrollHeight + 'px';
              }}
            />
            <Icon
              name="pencil"
              size={13}
              className="td-edit-hint"
              style={{
                position: 'absolute',
                top: 8,
                right: 6,
                color: 'var(--text-3)',
                pointerEvents: 'none',
                opacity: 0.5,
              }}
            />
          </div>

          {/* Récapitulatif (lecture seule) : statut · priorité · assignés · échéance.
              Toujours visible, quel que soit l'onglet actif. */}
          <div className="td-summary">
            <span className="td-summary-item">
              <span className="col-dot" data-status={col.status} />
              <span>{col.name !== '—' ? localizeColName(col.name, t) : `${task.progress}%`}</span>
            </span>
            <span className="td-summary-sep" />
            <PriorityDot level={task.priority} withLabel />
            <span className="td-summary-sep" />
            {task.assignees.length > 0 ? (
              <AvatarStack ids={task.assignees} size={22} />
            ) : (
              <span className="td-empty">{t('detail.unassigned')}</span>
            )}
            <span className="td-summary-sep" />
            {task.due != null && due ? (
              <span
                className="td-summary-item mono"
                style={{
                  color: due.overdue
                    ? 'var(--danger)'
                    : due.today
                      ? 'var(--accent)'
                      : 'var(--text-2)',
                }}
              >
                <Icon name="cal" size={14} /> {due.label}
              </span>
            ) : (
              <span className="td-empty">{t('detail.noDue')}</span>
            )}
          </div>

          {/* Bandeau « En pause » : visible tant que la tâche est en colonne On Hold.
              Affiche la raison courante (si saisie) et permet de l'éditer. */}
          {onHold && (
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 10,
                margin: '0 0 12px',
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid color-mix(in oklch, oklch(0.62 0.16 300) 40%, var(--border))',
                background: 'color-mix(in oklch, oklch(0.62 0.16 300) 10%, transparent)',
              }}
            >
              <span className="col-dot" data-status="hold" style={{ marginTop: 5 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 13 }}>{t('hold.banner')}</div>
                <div style={{ fontSize: 13, color: 'var(--text-2)', marginTop: 2, whiteSpace: 'pre-wrap' }}>
                  {task.holdReason ? task.holdReason : t('hold.noReason')}
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => setHoldEdit(true)}>
                {task.holdReason ? t('hold.edit') : t('hold.add')}
              </button>
            </div>
          )}
          {holdEdit && (
            <HoldReasonModal
              initial={task.holdReason ?? ''}
              onClose={() => setHoldEdit(false)}
              onSubmit={(reason) => {
                setHoldEdit(false);
                onUpdate({ holdReason: reason || null });
              }}
            />
          )}

          {/* Avertissements hissés au-dessus des onglets (jamais masqués par un onglet).
              Chaque composant se garde lui-même (rend null si rien à signaler). */}
          <DependencyGapWarning gaps={startDateGaps} monday={monday} />
          <DependencyWarning conflicts={startDateConflicts} monday={monday} />
          {task.externalBlocked && (
            <div className="td-callout td-callout-danger" role="alert">
              <Icon name="warn" size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <div className="grow">
                <strong>{t('detail.blockedTitle')}</strong>{' '}
                {task.externalDependency
                  ? task.externalDependency
                  : t('detail.blockedGeneric')}
              </div>
            </div>
          )}

          {/* Barre d'onglets */}
          <div className="td-tabbar" role="tablist">
            {([
              { id: 'details' as const, label: t('detail.tabs.details') },
              // Onglet « Champs » masqué si la tâche n'a aucun champ personnalisé.
              ...(cfCount > 0 ? [{ id: 'fields' as const, label: t('detail.tabs.fields') }] : []),
              { id: 'planning' as const, label: t('detail.tabs.planning') },
              { id: 'time' as const, label: t('detail.tabs.time') },
              // Onglet IA masqué si le projet n'a pas activé les agents.
              ...(proj?.agentsEnabled ? [{ id: 'ai' as const, label: t('detail.tabs.ai') }] : []),
              { id: 'activity' as const, label: t('detail.tabs.activity'), count: comments.length },
            ]).map((tb) => (
              <button
                key={tb.id}
                type="button"
                role="tab"
                aria-selected={tab === tb.id}
                className={'td-tabbar-btn' + (tab === tb.id ? ' on' : '')}
                onClick={() => setTab(tb.id)}
              >
                {tb.label}
                {tb.count != null && tb.count > 0 && (
                  <span className="td-tabbar-cnt mono">{tb.count}</span>
                )}
              </button>
            ))}
          </div>

          {/* ============ Onglet DÉTAILS : propriétés ============ */}
          {tab === 'details' && (
          <div className="td-props">
            <div className="td-prop">
              <span className="td-plabel">{t('detail.status')}</span>
              {foreign ? (
                // Tâche d'un autre projet : les colonnes du board courant ne
                // s'appliquent pas. On affiche le statut en lecture seule
                // (la progression reste visible plus bas).
                <span className="td-pval" title={t('detail.statusNotEditable')}>
                  <span className="col-dot" data-status={col.status} />{' '}
                  {col.name !== '—' ? localizeColName(col.name, t) : `${task.progress}%`}
                </span>
              ) : (
                <Dropdown
                  width={180}
                  trigger={
                    <button className="td-pval td-select">
                      <span className="col-dot" data-status={col.status} /> {localizeColName(col.name, t)}{' '}
                      <Icon name="chevDown" size={14} style={{ color: 'var(--text-3)' }} />
                    </button>
                  }
                >
                  {COLUMNS.map((c) => (
                    <button
                      key={c.id}
                      className="dd-item"
                      onClick={() => pickColumn(c)}
                    >
                      <span className="col-dot" data-status={c.status} /> {localizeColName(c.name, t)}
                    </button>
                  ))}
                </Dropdown>
              )}
            </div>

            {/* Sous-statut (Custom Status) : seulement ceux du statut courant —
                affiné dans la phase, jamais un changement de phase déguisé.
                Masqué si aucun sous-statut applicable. */}
            {!foreign &&
              (() => {
                const colSubs = subStatuses.filter((s) => s.status === col.status);
                if (colSubs.length === 0) return null;
                const current = colSubs.find((s) => s.id === task.subStatusId);
                return (
                  <div className="td-prop">
                    <span className="td-plabel">{t('detail.subStatus')}</span>
                    <Dropdown
                      width={200}
                      trigger={
                        <button className="td-pval td-select">
                          <span
                            className="col-dot"
                            style={current?.color ? { background: current.color } : undefined}
                            data-status={col.status}
                          />{' '}
                          {current?.name ?? t('detail.subStatusNone')}{' '}
                          <Icon name="chevDown" size={14} style={{ color: 'var(--text-3)' }} />
                        </button>
                      }
                    >
                      <button className="dd-item" onClick={() => onUpdate({ subStatusId: null })}>
                        <span className="col-dot" data-status={col.status} /> {t('detail.subStatusNone')}
                      </button>
                      {colSubs.map((s) => (
                        <button
                          key={s.id}
                          className="dd-item"
                          onClick={() => onUpdate({ subStatusId: s.id })}
                        >
                          <span
                            className="col-dot"
                            style={s.color ? { background: s.color } : undefined}
                            data-status={col.status}
                          />{' '}
                          {s.name}
                        </button>
                      ))}
                    </Dropdown>
                  </div>
                );
              })()}

            <div className="td-prop">
              <span className="td-plabel">{t('detail.priority')}</span>
              <Dropdown
                width={160}
                trigger={
                  <button className="td-pval td-select">
                    <PriorityDot level={task.priority} withLabel /> <Icon name="chevDown" size={14} style={{ color: 'var(--text-3)' }} />
                  </button>
                }
              >
                {(['urgent', 'high', 'normal', 'low'] as Priority[]).map((p) => (
                  <button key={p} className="dd-item" onClick={() => onUpdate({ priority: p })}>
                    <PriorityDot level={p} withLabel />
                  </button>
                ))}
              </Dropdown>
            </div>

            {/* Skill démoté après l'échéance (ordre visuel via grid `order`) */}
            <div className="td-prop" style={{ order: 1 }}>
              <span className="td-plabel">{t('detail.requiredSkill')}</span>
              <div
                className="row"
                style={{ alignItems: 'center', flexWrap: 'wrap', gap: 8, rowGap: 6 }}
              >
                <RequiredSkillChip
                  selected={requiredSkill}
                  catalog={pickerCatalog}
                  onPick={(s) => {
                    // Niveau par défaut à la sélection : 50 % du max (arrondi sup,
                    // borné ≥ 1). Si la tâche avait déjà un niveau, on le conserve.
                    const defaultLevel = Math.max(1, Math.ceil(skillsMaxLevel / 2));
                    onUpdate({
                      requiredSkillId: s.id,
                      requiredSkillLevel: task.requiredSkillLevel ?? defaultLevel,
                    });
                  }}
                  onClear={() =>
                    onUpdate({ requiredSkillId: null, requiredSkillLevel: null })
                  }
                  canRequestMissing={canRequestSkill}
                  onRequestMissing={(initialName) =>
                    setRequestModal({ initialName })
                  }
                />
                {requiredSkillOutOfScope && (
                  <span
                    title={t('detail.outOfScopeTitle')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      fontSize: 11,
                      fontWeight: 600,
                      color: '#b45309',
                      background: '#fef3c7',
                      border: '1px solid #fcd34d',
                      borderRadius: 999,
                      padding: '2px 8px',
                      flexShrink: 0,
                    }}
                  >
                    <Icon name="warn" size={12} /> {t('detail.outOfTeamScope')}
                  </span>
                )}
                {requiredSkill && (() => {
                  const scaleMode =
                    orgSettings.skillsLevelInputMode === 'scale' && levelScale.length > 0;
                  const lvl =
                    task.requiredSkillLevel ??
                    Math.max(1, Math.ceil(skillsMaxLevel / 2));
                  return (
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
                      {t('detail.desiredLevel')}
                    </span>
                    {scaleMode ? (
                      <select
                        value={(labelForLevel(lvl, levelScale) ?? levelScale[0].label) as string}
                        onChange={(e) => {
                          const row = levelScale.find((r) => r.label === e.target.value);
                          if (!row) return;
                          onUpdate({ requiredSkillLevel: row.level });
                        }}
                        aria-label={t('detail.desiredLevelAria')}
                        style={{
                          padding: '4px 8px',
                          border: '1px solid var(--border)',
                          borderRadius: 6,
                          background: 'var(--surface)',
                          color: 'var(--text)',
                          fontSize: 13,
                          minWidth: 140,
                        }}
                      >
                        {levelScale.map((r) => (
                          <option key={r.level} value={r.label}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <>
                        <NumberStepper
                          value={lvl}
                          onChange={(n) => {
                            if (n == null) return;
                            const clamped = Math.max(1, Math.min(skillsMaxLevel, Math.round(n)));
                            onUpdate({ requiredSkillLevel: clamped });
                          }}
                          step={1}
                          min={1}
                          max={skillsMaxLevel}
                          width={72}
                          ariaLabel={t('detail.desiredLevelAria')}
                        />
                        <span style={{ fontSize: 12, color: 'var(--text-3)' }}>
                          / {skillsMaxLevel}
                        </span>
                        {(() => {
                          const tier = labelForLevel(lvl, levelScale);
                          if (!tier) return null;
                          return (
                            <span
                              title={t('detail.tierConfigured', { tier })}
                              style={{
                                fontSize: 11,
                                color: 'var(--text-3)',
                                fontStyle: 'italic',
                                padding: '2px 8px',
                                background: 'var(--surface-2)',
                                border: '1px solid var(--border)',
                                borderRadius: 999,
                              }}
                            >
                              {tier}
                            </span>
                          );
                        })()}
                      </>
                    )}
                  </div>
                  );
                })()}
              </div>
            </div>

            <div className="td-prop">
              <span className="td-plabel">{t('detail.assignees')}</span>
              <div className="row gap2" style={{ flexWrap: 'wrap' }}>
                {task.assignees.length > 0 ? (
                  task.assignees.map((uid) => (
                    <span key={uid} className="td-assignee-chip">
                      <Avatar user={userById[uid]} size={22} title={false} />
                      <span className="td-assignee-name truncate">{userById[uid]?.short ?? uid.slice(0, 6)}</span>
                      <button
                        type="button"
                        className="td-assignee-x"
                        title={t('detail.removeAssignee')}
                        aria-label={t('detail.removeAssignee')}
                        onClick={() => onUpdate({ assignees: task.assignees.filter((a) => a !== uid) })}
                      >
                        <Icon name="x" size={12} />
                      </button>
                    </span>
                  ))
                ) : (
                  <span className="td-empty">{t('detail.unassigned')}</span>
                )}
                <Dropdown
                  width={320}
                  trigger={
                    <button className="td-add-btn" title={t('detail.addAssignee')}>
                      <Icon name="plus" size={15} />
                    </button>
                  }
                >
                  {(() => {
                    // Fusionne suggestions API (triées skill×dispo) + fallback
                    // local. Garde tous les pickables pour ne jamais cacher
                    // un user que la suggestion n'aurait pas renvoyé. Sur un
                    // projet agents-enabled, les agents membres sont assignables.
                    const local = pickableUsers(!!proj?.agentsEnabled);
                    const byId = new Map(local.map((u) => [u.id, u]));
                    type Row = {
                      user: User;
                      sug?: AssigneeSuggestionDto;
                    };
                    const rows: Row[] = [];
                    const seen = new Set<string>();
                    for (const s of suggestions) {
                      const u = byId.get(s.userId);
                      if (!u) continue;
                      rows.push({ user: u, sug: s });
                      seen.add(s.userId);
                    }
                    for (const u of local) {
                      if (!seen.has(u.id)) rows.push({ user: u });
                    }
                    if (rows.length === 0) {
                      return (
                        <div style={{ padding: 10, fontSize: 12, opacity: 0.6 }}>
                          {t('detail.noAssignableUser')}
                        </div>
                      );
                    }
                    // Quand un skill est requis, on ne montre par défaut que
                    // les personnes qui l'atteignent au niveau souhaité (ou
                    // déjà assignées). Le bouton « voir tous les membres »
                    // lève ce filtre.
                    const filtering = !!requiredSkill && !showAllAssignees;
                    const matches = (r: Row) =>
                      task.assignees.includes(r.user.id) || r.sug?.meetsRequired === true;
                    const visible = filtering ? rows.filter(matches) : rows;
                    const hiddenCount = rows.length - visible.length;
                    const renderRow = ({ user: u, sug }: Row) => {
                      const on = task.assignees.includes(u.id);
                      const lvl = sug?.level ?? 0;
                      const meets = sug?.meetsRequired ?? true;
                      const free = sug?.availableForTask;
                      return (
                        <button
                          key={u.id}
                          className="dd-item"
                          onClick={(e) => {
                            e.stopPropagation();
                            onUpdate({
                              assignees: on
                                ? task.assignees.filter((a) => a !== u.id)
                                : [...task.assignees, u.id],
                            });
                          }}
                          style={{ alignItems: 'center', gap: 8 }}
                        >
                          <Avatar user={u} size={22} title={false} />
                          <span
                            className="grow truncate"
                            style={{ textAlign: 'left', display: 'grid', lineHeight: 1.15 }}
                          >
                            <span>{u.name}</span>
                            {sug && (
                              <span style={{ fontSize: 11, opacity: 0.65 }}>
                                {sug.capacityHours > 0
                                  ? t('detail.freeHoursOfCapacity', { free: sug.freeHours.toFixed(0), capacity: sug.capacityHours.toFixed(0) })
                                  : t('detail.freeHours', { free: sug.freeHours.toFixed(0) })}
                              </span>
                            )}
                          </span>
                          {requiredSkill && (() => {
                            const tier = labelForLevel(lvl, levelScale);
                            const requiredLvl = task.requiredSkillLevel ?? 0;
                            const requiredTier = labelForLevel(requiredLvl, levelScale);
                            const tt = t('detail.levelTooltip', {
                              level: lvl,
                              max: skillsMaxLevel,
                              tier: tier ? t('detail.levelTierSuffix', { tier }) : '',
                              skill: requiredSkill.name,
                              required: requiredLvl
                                ? t('detail.requiredSuffix', {
                                    level: requiredLvl,
                                    tier: requiredTier ? t('detail.levelTierSuffix', { tier: requiredTier }) : '',
                                  })
                                : '',
                            });
                            return (
                            <span
                              title={tt}
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: 999,
                                background: meets
                                  ? 'rgba(22,163,74,0.15)'
                                  : lvl > 0
                                    ? 'rgba(234,179,8,0.15)'
                                    : 'rgba(220,38,38,0.12)',
                                color: meets
                                  ? '#15803d'
                                  : lvl > 0
                                    ? '#92400e'
                                    : '#991b1b',
                              }}
                            >
                              {orgSettings.skillsLevelInputMode === 'scale' && levelScale.length > 0
                                ? (tier ?? (lvl > 0 ? t('detail.levelLabel', { level: lvl }) : '—'))
                                : (
                                  <>
                                    {lvl}/{skillsMaxLevel}
                                    {tier && (
                                      <span
                                        style={{
                                          marginLeft: 4,
                                          fontWeight: 400,
                                          opacity: 0.85,
                                        }}
                                      >
                                        · {tier}
                                      </span>
                                    )}
                                  </>
                                )}
                            </span>
                            );
                          })()}
                          {free === false && sug && (
                            <span
                              title={t('detail.insufficientCapacity')}
                              style={{ color: '#dc2626' }}
                            >
                              <Icon name="warn" size={14} />
                            </span>
                          )}
                          {on && (
                            <Icon
                              name="check"
                              size={15}
                              style={{ color: 'var(--accent)' }}
                            />
                          )}
                        </button>
                      );
                    };
                    return (
                      <>
                        {visible.length > 0 ? (
                          visible.map(renderRow)
                        ) : (
                          <div style={{ padding: 10, fontSize: 12, opacity: 0.7 }}>
                            {t('detail.noOneHasSkill', { skill: requiredSkill!.name })}
                          </div>
                        )}
                        {filtering && hiddenCount > 0 && (
                          <button
                            className="dd-item"
                            onClick={(e) => {
                              e.stopPropagation();
                              setShowAllAssignees(true);
                            }}
                            style={{
                              alignItems: 'center',
                              gap: 8,
                              borderTop: '1px solid var(--border)',
                              opacity: 0.85,
                            }}
                          >
                            <Icon name="users" size={14} />
                            <span className="grow truncate" style={{ textAlign: 'left' }}>
                              {t('detail.showAllMembers', { count: hiddenCount })}
                            </span>
                          </button>
                        )}
                        {filtering && canRequestSkill && (
                          <button
                            className="dd-item"
                            onClick={(e) => {
                              e.stopPropagation();
                              setRequestModal({ initialName: requiredSkill!.name });
                            }}
                            style={{
                              alignItems: 'center',
                              gap: 8,
                              borderTop: '1px solid var(--border)',
                            }}
                          >
                            <Icon name="plus" size={14} />
                            <span className="grow truncate" style={{ textAlign: 'left' }}>
                              {t('detail.requestSkillFromLead')}
                            </span>
                          </button>
                        )}
                      </>
                    );
                  })()}
                </Dropdown>
              </div>
            </div>

            <div className="td-prop">
              <span className="td-plabel">{t('detail.startDate')}</span>
              <div>
                <StartDateRow
                  task={task}
                  monday={monday}
                  allTasks={allTasks}
                  onUpdate={onUpdateAuto}
                  onUpdateOther={(id, patch) => {
                    if (onUpdateOther) onUpdateOther(id, patch);
                    else {
                      apiPatchTask(id, patch, monday).catch((err) => {
                        // eslint-disable-next-line no-console
                        console.error('apiPatchTask failed', err);
                        alert((err as Error).message);
                      });
                    }
                  }}
                />
                <HolidayWarning hits={startHolidayHits} />
              </div>
            </div>

            <div className="td-prop">
              <span className="td-plabel">{t('detail.estimate')}</span>
              <div className="row gap1" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <EstimateField task={task} allTasks={allTasks} onUpdate={onUpdateAuto} />
                {task.start != null && task.estimate != null && task.estimate > 0 && (() => {
                  const aCount = Math.max(1, task.assignees?.length ?? 0);
                  const dailyCap = orgSettings.hoursPerDay * aCount;
                  const workDays = Math.ceil(task.estimate / dailyCap);
                  const suggested = computeSuggestedDueOffset(
                    task.start!,
                    task.estimate!,
                    task.assignees?.length ?? 0,
                    monday,
                    orgSettings.hoursPerDay,
                  );
                  const startIso = dueOffsetToIso(task.start, monday) ?? '?';
                  const dueIso = dueOffsetToIso(suggested, monday) ?? '?';
                  return (
                    <button
                      className="btn btn-ghost btn-sm"
                      title={t('detail.suggestDueTooltip', {
                        estimate: task.estimate,
                        dailyCap,
                        count: aCount,
                        who: aCount > 1 ? t('detail.assigneesParallel') : t('detail.assigneeOne'),
                        days: workDays,
                        start: startIso,
                        due: dueIso,
                      })}
                      onClick={() => {
                        onUpdate({ due: suggested });
                        const shifts = computeDependentShifts(suggested);
                        if (shifts.length) setDepShiftPrompt({ successors: shifts });
                      }}
                      style={{ fontSize: 11, padding: '2px 8px' }}
                    >
                      {t('detail.suggestDue', { days: workDays })}
                    </button>
                  );
                })()}
              </div>
            </div>

            <div className="td-prop">
              <span className="td-plabel">{t('detail.dueDate')}</span>
              <div>
              <div className="row gap1" style={{ alignItems: 'center' }}>
                <Icon
                  name="cal"
                  size={14}
                  style={{
                    color: due?.overdue
                      ? 'var(--c-bad, oklch(0.65 0.18 25))'
                      : 'var(--text-3)',
                  }}
                />
                <input
                  type="date"
                  lang={fmtDate.locale}
                  className={
                    'td-date mono ' +
                    (due?.overdue ? 'due-over' : due?.today ? 'due-today' : '')
                  }
                  value={dueOffsetToIso(task.due, monday) ?? ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    const off = v ? isoToDueOffset(v, monday) : null;
                    onUpdate({ due: off });
                    // Propose de décaler les tâches dépendantes (successeurs FS).
                    const shifts = computeDependentShifts(off);
                    if (shifts.length) setDepShiftPrompt({ successors: shifts });
                  }}
                  style={{
                    background: 'transparent',
                    border: '1px solid var(--line)',
                    color: 'var(--text-1)',
                    borderRadius: 6,
                    padding: '4px 8px',
                    fontSize: 13,
                    fontFamily: 'inherit',
                    colorScheme: 'dark light',
                  }}
                />
                {task.due != null && (
                  <button
                    className="icon-btn"
                    onClick={() => onUpdate({ due: null })}
                    title={t('detail.clearDueDate')}
                    style={{ width: 22, height: 22 }}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
                <HolidayWarning hits={dueHolidayHits} />
              </div>
            </div>

            <div className="td-prop" style={{ order: 2 }}>
              <span className="td-plabel">{t('detail.labels')}</span>
              <div className="row gap1" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
                {task.labels.length ? (
                  task.labels.map((l) => (
                    <span key={l} className="row" style={{ gap: 2, alignItems: 'center' }}>
                      <Tag id={l} />
                      <button
                        className="td-label-x"
                        title={t('detail.removeLabel')}
                        aria-label={t('detail.removeLabel')}
                        onClick={() => onUpdate({ labels: task.labels.filter((x) => x !== l) })}
                      >
                        <Icon name="x" size={11} />
                      </button>
                    </span>
                  ))
                ) : (
                  <span className="td-empty">{t('detail.noLabels')}</span>
                )}
                <Dropdown
                  width={240}
                  trigger={
                    <button className="td-add-btn" title={t('detail.addLabel')}>
                      <Icon name="plus" size={15} />
                    </button>
                  }
                >
                  {Object.values(LABELS).map((l) => {
                    const on = task.labels.includes(l.id);
                    return (
                      <button
                        key={l.id}
                        className="dd-item"
                        onClick={(e) => {
                          e.stopPropagation();
                          onUpdate({
                            labels: on
                              ? task.labels.filter((x) => x !== l.id)
                              : [...task.labels, l.id],
                          });
                        }}
                        style={{ alignItems: 'center', gap: 8 }}
                      >
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: `oklch(0.6 0.16 ${l.hue})`,
                          }}
                        />
                        <span className="grow truncate" style={{ textAlign: 'left' }}>
                          {l.name}
                        </span>
                        {on && <Icon name="check" size={15} style={{ color: 'var(--accent)' }} />}
                      </button>
                    );
                  })}
                  {/* Création d'un label dans le projet, directement depuis le dropdown. */}
                  {onCreateLabel && (
                    <div
                      className="row"
                      style={{ gap: 6, padding: '6px 4px 2px', marginTop: 4, borderTop: '1px solid var(--border)' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        className="td-in grow"
                        style={{ fontSize: 13 }}
                        placeholder={t('detail.newLabelPlaceholder')}
                        value={newLabelName}
                        onChange={(e) => setNewLabelName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.preventDefault(); void submitNewLabel(); }
                        }}
                      />
                      <button
                        className="btn btn-accent btn-sm"
                        disabled={!newLabelName.trim()}
                        onClick={() => void submitNewLabel()}
                      >
                        <Icon name="plus" size={13} />
                      </button>
                    </div>
                  )}
                </Dropdown>
              </div>
            </div>

            {/* Dépendance prestataire externe : compacte, entre Labels et Planning.
                Masquée sur les tickets externes (timesheet only). */}
            {!foreign && (
              <div className="td-prop" style={{ order: 2 }}>
                <span className="td-plabel">{t('detail.externalDep.title')}</span>
                <div className="row gap1" style={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 6 }}>
                  <input
                    className="td-in"
                    style={{ flex: 1, minWidth: 150, fontSize: 13 }}
                    value={task.externalDependency ?? ''}
                    placeholder={t('detail.externalDep.placeholder')}
                    maxLength={500}
                    onChange={(e) => onUpdate({ externalDependency: e.target.value })}
                  />
                  <label
                    className="row"
                    style={{
                      gap: 4,
                      fontSize: 12,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                      color: task.externalBlocked ? 'oklch(0.62 0.2 25)' : 'var(--text-3)',
                      fontWeight: task.externalBlocked ? 700 : 400,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={!!task.externalBlocked}
                      onChange={(e) => onUpdate({ externalBlocked: e.target.checked })}
                    />
                    {t('detail.externalDep.blocked')}
                  </label>
                </div>
              </div>
            )}
          </div>
          )}

          {/* ============ Onglet PLANIFICATION ============ */}
          {tab === 'planning' && (
            <PlanningSection task={task} allTasks={allTasks} onUpdate={onUpdate} projectId={projectId ?? task.projectId ?? null} />
          )}
          {tab === 'planning' && task.isGroup && (
            <GroupChildrenSection task={task} allTasks={allTasks} />
          )}

          {/* ============ Onglet ACTIVITÉ ============ */}
          {/* description */}
          {tab === 'activity' && (
          <div className="td-section">
            <div className="td-stitle row gap1">
              <span>{t('detail.description')}</span>
              <Icon
                name="pencil"
                size={11}
                style={{ color: 'var(--text-3)', opacity: 0.7 }}
              />
            </div>
            <textarea
              className="td-desc"
              value={task.desc}
              placeholder={t('detail.descriptionPlaceholder')}
              onChange={(e) => onUpdate({ desc: e.target.value })}
              rows={3}
            />
          </div>
          )}

          {/* Récurrence (Activité) — indisponible sur une sous-tâche (on ne fabrique
              pas d'arbres récurrents) et sur les tickets externes. */}
          {tab === 'activity' && !sub && !foreign && <RecurrenceSection taskId={task.id} />}

          {/* ============ Onglet CHAMPS (champs personnalisés) ============ */}
          {tab === 'fields' && !foreign && (
            <CustomFieldValuesSection
              kind="task"
              entityId={task.id}
              pushError={(msg) => pushToast({ actor: userById[currentUser], text: msg, warn: true })}
            />
          )}

          {/* checklist (Activité) */}
          {tab === 'activity' && sub && task.checklist && (
            <div className="td-section">
              <div className="td-stitle row" style={{ justifyContent: 'space-between' }}>
                <span>{t('detail.subtasks')}</span>
                <span className="mono td-stcount">
                  {sub.done}/{sub.total}
                </span>
              </div>
              <div className="td-checkprog">
                <div className="td-checkprog-bar" style={{ width: (sub.total ? (sub.done / sub.total) * 100 : 0) + '%' }} />
              </div>
              <div className="td-checklist">
                {task.checklist.map((item) => (
                  <button
                    key={item.id}
                    className={'td-check' + (item.done ? ' td-check-on' : '')}
                    onClick={() => onToggleCheck(item.id)}
                  >
                    <span className="td-check-box">{item.done && <Icon name="check" size={13} />}</span>
                    <span className="td-check-text">{item.text}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* ============ Onglet TEMPS ============ */}
          {tab === 'time' && (
          <TimeTab task={task} monday={monday} entries={entries} state={manualTime} />
          )}

          {/* allocations / workload (Phase 5) — onglet Temps */}
          {tab === 'time' && (
            <AllocationsSection task={task} monday={monday} onUpdate={onUpdate} />
          )}

          {/* ============ Onglet IA ============ */}
          {tab === 'ai' && (
            <AgentActivityPanel
              task={task}
              agentsEnabled={proj?.agentsEnabled}
              aiActivity={aiActivity}
              aiLoading={aiLoading}
              pushToast={pushToast}
            />
          )}

          {/* attachments (Activité) */}
          {tab === 'activity' && (
          <AttachmentsSection state={attachmentsState} />
          )}

          {/* deliverables (chantier 2c) — Activité, uniquement si le projet autorise
              les agents IA (livrables/critères/budget IA sont des concepts agent). */}
          {/* Livrables agent : déplacés vers l'onglet IA (leur place logique). */}

          {/* comments (Activité) */}
          {tab === 'activity' && (
          <div className="td-section">
            <div className="td-stitle">
              {t('detail.comments')} <span className="td-stcount">{comments.length}</span>
            </div>

            <div className="td-comments">
              {comments.map((c) => {
                // Fallback : auteur absent de l'annuaire (compte supprimé,
                // agent hors périmètre…) → on rend depuis le nom snapshoté
                // dans le commentaire, JAMAIS de crash.
                const u =
                  userById[c.user] ??
                  {
                    id: c.user,
                    name: c.userName ?? '—',
                    short: (c.userName ?? '—').split(' ')[0],
                    initials: (c.userName ?? '?')
                      .split(' ')
                      .map((w) => w[0])
                      .join('')
                      .slice(0, 2)
                      .toUpperCase(),
                    role: '',
                    hue: 220,
                    online: false,
                  };
                return (
                  <div className="td-comment" key={c.id}>
                    <Avatar user={u} size={30} />
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="row gap2">
                        <span className="td-cname">{u.name}</span>
                        {u.kind === 'AGENT' && (
                          <span
                            className="pill"
                            style={{
                              background: 'color-mix(in oklch, var(--accent) 16%, var(--surface))',
                              color: 'var(--accent)',
                              fontSize: 10,
                            }}
                          >
                            Agent
                          </span>
                        )}
                        <span className="td-cat">{c.at}</span>
                      </div>
                      <div className="td-cbody">{renderBody(c.body)}</div>
                    </div>
                  </div>
                );
              })}
              <MentionInput
                onSubmit={(body) => {
                  onAddComment(body);
                  const shorts = USERS.filter((u) => new RegExp('@' + u.short + '\\b', 'i').test(body));
                  if (shorts.length) pushToast({ actor: userById[currentUser], text: t('comment.mentionedToast', { names: shorts.map((s) => s.short).join(', ') }) });
                }}
              />
            </div>
          </div>
          )}
        </div>
      </aside>
      {requestModal && (
        <SkillRequestModal
          taskId={task.id}
          projectId={projectId ?? task.projectId ?? null}
          initialName={requestModal.initialName}
          onClose={() => setRequestModal(null)}
        />
      )}
      {depShiftPrompt && (
        <DependentShiftModal
          successors={depShiftPrompt.successors}
          monday={monday}
          onClose={() => setDepShiftPrompt(null)}
          onApply={() => {
            for (const s of depShiftPrompt.successors) {
              const patch: Partial<Task> = { start: s.newStart };
              // Conserve la durée : applique aussi la nouvelle due si elle
              // change (c'est ce qui propage la cascade à toute la chaîne).
              if (s.newDue != null && s.newDue !== s.oldDue) patch.due = s.newDue;
              patchOtherTask(s.id, patch);
            }
            setDepShiftPrompt(null);
          }}
        />
      )}
      {predBlock && (
        <PredecessorBlockModal
          predecessors={blockingPreds.map((p) => ({ id: p.id, title: p.title }))}
          onCancel={() => setPredBlock(null)}
          onConfirm={() => {
            const target = predBlock;
            setPredBlock(null);
            // Marque optimistiquement les prédécesseurs directs comme terminés ;
            // le serveur clôture la chaîne complète + émet les events WS.
            const doneCol = COLUMNS.find((c) => c.status === 'done');
            if (doneCol) {
              for (const p of blockingPreds)
                patchOtherTask(p.id, { col: doneCol.id, progress: 100 });
            }
            pickColumn(target, true);
          }}
        />
      )}
    </div>
  );
}
