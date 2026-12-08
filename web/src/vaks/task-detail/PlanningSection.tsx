/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import type { Task } from '../data';
import { useTranslation } from 'react-i18next';
import React, { useEffect, useMemo, useState } from 'react';
import { type DependencyDto, DependencyType } from '@vaks-pm/shared';
import { depsCache, dueOffsetToIso, isoToDueOffset, loadDepsSWR } from './helpers';
import { api } from '../../api/client';
import { Icon } from '../primitives';
import { Dropdown, GroupColorPicker } from './widgets';
import { useFormat } from '../../lib/format';
import { StartCascadeModal } from './modals';

/* ============================================================
   "Planning" section: group flag · parent group · milestone
   · predecessors & successors. Loads dependencies from the API.
   Group rules enforced both client- and server-side:
     - A regular task can belong to a group, or to nothing (root). Never to another task.
     - A group can belong to another group, or be a root.
     - A regular task can require any task or group.
     - A group can require another group or a standalone (root, non-group) task.
   ============================================================ */
/** Forme minimale d'une tâche pour la résolution des libellés/pickers du
 *  panneau Planning (titres de prédécesseurs/successeurs, sélecteur parent). */
export type PlanTask = Pick<Task, 'id' | 'title' | 'isGroup' | 'parentTaskId'> & {
  /** Statut, pour afficher l'avancement du découpage. Absent des tâches venant
   *  du board courant si la carte ne le porte pas — d'où l'optionalité. */
  status?: string;
};

export function PlanningSection({
  task,
  allTasks,
  onUpdate,
  projectId,
}: {
  task: Task;
  allTasks: Task[];
  onUpdate: (patch: Partial<Task>) => void;
  projectId: string | null;
}) {
  const { t } = useTranslation('tasks');
  const [deps, setDeps] = useState<DependencyDto[]>(
    // Cache SWR : liste connue affichée dès le montage (pas de « load… »).
    () => ((projectId ?? task.projectId) && depsCache.get((projectId ?? task.projectId)!)) || [],
  );
  // Tâches du projet, chargées à la demande UNIQUEMENT quand `allTasks` est
  // insuffisant (tâche « étrangère » ouverte hors du projet courant : Workspace
  // passe alors `allTasks=[openTask]`). Sert à résoudre les titres des
  // prédécesseurs/successeurs et à peupler le sélecteur — sinon ils s'affichent
  // en UUID brut et le picker reste vide.
  const [projTasks, setProjTasks] = useState<PlanTask[] | null>(null);
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  // Type du lien choisi dans chaque picker « Ajouter » (Lot 1c.3, défaut FS —
  // rétro-compat avec le comportement historique).
  const [predLinkType, setPredLinkType] = useState<DependencyType>(DependencyType.FS);
  const [succLinkType, setSuccLinkType] = useState<DependencyType>(DependencyType.FS);

  // Charge les dépendances du PROJET DE LA TÂCHE (pas du premier projet actif —
  // sinon les prédécesseurs d'une tâche hors de ce projet n'apparaissent jamais
  // alors que le Gantt les affiche).
  const effectiveProjectId = projectId ?? task.projectId ?? null;
  // On charge TOUJOURS les tâches du projet pour résoudre les libellés des
  // prédécesseurs/successeurs (sinon une dépendance vers une tâche absente de
  // `allTasks` — filtrée, autre groupe, vue Workload — s'affiche en UUID brut).
  // L'onglet Planning est monté à la demande : ce fetch n'a lieu qu'à son
  // ouverture, pas à chaque ouverture du panneau.
  const needsProjectTasks = true;
  useEffect(() => {
    let cancelled = false;
    let sub: { cancel: () => void; done: Promise<void> } | null = null;
    (async () => {
      try {
        let pid = effectiveProjectId;
        if (!pid) {
          const projects = await api.listProjects();
          const proj = projects.find((p) => p.status === 'ACTIVE') ?? projects[0];
          pid = proj?.id ?? null;
        }
        if (!pid || cancelled) return;
        // Dépendances via le cache SWR (liste connue affichée immédiatement,
        // revalidation en fond). Après une mutation (tick > 0) on attend la
        // version fraîche pour ne pas ré-afficher l'état d'avant.
        const s = loadDepsSWR(pid, (d) => { if (!cancelled) setDeps(d); }, tick === 0);
        sub = s;
        const [, tasksRes] = await Promise.all([
          s.done,
          needsProjectTasks ? api.listTasks(pid) : Promise.resolve(null),
        ]);
        if (tasksRes && !cancelled) {
          setProjTasks(
            tasksRes.map((tk) => ({
              id: tk.id,
              title: tk.title,
              isGroup: tk.isGroup,
              parentTaskId: tk.parentTaskId,
            })),
          );
        }
      } catch {
        // silent — empty state is acceptable
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; sub?.cancel(); };
  }, [tick, effectiveProjectId, needsProjectTasks]);

  // Liste effective pour résoudre titres + pickers : union des tâches du projet
  // (chargées ci-dessus) et de `allTasks`, ces dernières prioritaires (données
  // les plus fraîches du board courant). Garantit que chaque prédécesseur/
  // successeur résout son titre, jamais un UUID brut.
  const tasks: PlanTask[] = useMemo(() => {
    if (!projTasks) return allTasks;
    const map = new Map<string, PlanTask>();
    for (const t of projTasks) map.set(t.id, t);
    for (const t of allTasks)
      map.set(t.id, {
        id: t.id,
        title: t.title,
        isGroup: t.isGroup,
        parentTaskId: t.parentTaskId,
      });
    return [...map.values()];
  }, [projTasks, allTasks]);

  const incoming = deps.filter((d) => d.successorId === task.id);
  const outgoing = deps.filter((d) => d.predecessorId === task.id);

  // Parent picker : on exclut soi-même et ses descendants (anti-cycle). Depuis
  // la séparation affichage/découpage, le parent n'a plus à être un « groupe » —
  // une tâche ordinaire peut porter un découpage sans devenir un conteneur de
  // board (elle resterait alors invisible dans sa colonne de statut).
  const forbiddenParents = useMemo(() => {
    const set = new Set<string>([task.id]);
    let added = true;
    while (added) {
      added = false;
      for (const t of tasks) {
        if (t.parentTaskId && set.has(t.parentTaskId) && !set.has(t.id)) {
          set.add(t.id);
          added = true;
        }
      }
    }
    return set;
  }, [task.id, tasks]);

  // Les groupes d'abord (le cas le plus courant du rattachement manuel), puis
  // les tâches ordinaires — l'ordre guide sans interdire.
  const candidateParents = tasks
    .filter((t) => !forbiddenParents.has(t.id))
    .sort((a, b) => Number(!!b.isGroup) - Number(!!a.isGroup));
  const parentTask = task.parentTaskId
    ? tasks.find((t) => t.id === task.parentTaskId)
    : null;

  // Predecessor picker:
  //  - if the current task is a group, only standalone tasks (root, non-group) or groups.
  //  - if the current task is a regular task, any other task or group.
  const alreadyPredIds = new Set(incoming.map((d) => d.predecessorId));
  const candidatePredecessors = tasks.filter((t) => {
    if (t.id === task.id) return false;
    if (alreadyPredIds.has(t.id)) return false;
    if (task.isGroup) {
      const standaloneTask = !t.isGroup && (t.parentTaskId == null);
      return t.isGroup || standaloneTask;
    }
    return true;
  });

  // Successor picker (« Blocks ») : toute autre tâche non déjà successeur ni
  // prédécesseur direct (évite un cycle immédiat). Les règles de groupe fines
  // sont validées côté serveur au createDependency (rejet remonté à l'UI).
  const alreadySuccIds = new Set(outgoing.map((d) => d.successorId));
  const candidateSuccessors = tasks.filter((t) => {
    if (t.id === task.id) return false;
    if (alreadySuccIds.has(t.id)) return false;
    if (alreadyPredIds.has(t.id)) return false;
    return true;
  });

  const childTasks = useMemo(
    () => tasks.filter((t) => t.parentTaskId === task.id),
    [tasks, task.id],
  );
  const hasChildren = childTasks.length > 0;

  async function addPredecessor(predId: string, type: DependencyType = predLinkType) {
    setAdding(true);
    try {
      await api.createDependency({
        predecessorId: predId,
        successorId: task.id,
        type,
      });
      // Aligne automatiquement la date de début sur la due date du
      // prédécesseur le plus tardif (max sur tous les prédécesseurs FS,
      // lag inclus) — UNIQUEMENT pour les contraintes FS, les seules qui
      // contraignent directement le start via due+lag (SS/FF/SF sont posées
      // consciemment par l'utilisateur, pas d'auto-ajustement pour elles —
      // Lot 1c.3). Évite de créer d'emblée un conflit de contrainte
      // (start < pred.due + lag). On ne tire PAS la date en arrière si
      // l'utilisateur a déjà posé un début plus tardif (gap volontaire),
      // et on ignore les prédécesseurs sans due date.
      const candidates = [
        ...(type === DependencyType.FS ? [{ id: predId, lag: 0 }] : []), // dépendance qu'on vient de créer (lag 0)
        ...incoming
          .filter((d) => d.type === DependencyType.FS)
          .map((d) => ({ id: d.predecessorId, lag: d.lagDays ?? 0 })),
      ]
        .map(({ id, lag }) => {
          const p = allTasks.find((t) => t.id === id);
          return p && p.due != null ? p.due + lag : null;
        })
        .filter((v): v is number => v != null);
      if (candidates.length) {
        const minStart = Math.max(...candidates);
        if (task.start == null || task.start < minStart) {
          onUpdate({ start: minStart });
        }
      }
      setTick((n) => n + 1);
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setAdding(false);
    }
  }

  async function removeDep(id: string) {
    try {
      await api.deleteDependency(id);
      setTick((n) => n + 1);
    } catch (e) {
      alert((e as Error).message);
    }
  }

  async function changeDepType(id: string, type: DependencyType) {
    try {
      await api.updateDependency(id, { type });
      setTick((n) => n + 1);
    } catch (e) {
      alert((e as Error).message);
    }
  }

  // Ajoute un successeur : cette tâche devient le prédécesseur de `succId`
  // (type choisi dans le picker, défaut FS — Lot 1c.3).
  async function addSuccessor(succId: string, type: DependencyType = succLinkType) {
    setAdding(true);
    try {
      await api.createDependency({
        predecessorId: task.id,
        successorId: succId,
        type,
      });
      setTick((n) => n + 1);
    } catch (e) {
      alert((e as Error).message);
    } finally {
      setAdding(false);
    }
  }

  // Dégrouper une tâche qui a des enfants est désormais légitime : elle redevient
  // une tâche ordinaire portant un découpage (le serveur ne le refuse plus).
  // Le drapeau `isGroup` ne pilote plus que l'affichage board.
  const groupToggleDisabled = false;

  return (
    <div className="td-section">
      <div className="td-stitle">{t('planning.title')}</div>

      {/* Group flag */}
      <div className="td-prop" style={{ marginBottom: 8 }}>
        <span className="td-plabel">{t('planning.type')}</span>
        <button
          className="td-pval td-select"
          disabled={groupToggleDisabled}
          title={
            groupToggleDisabled
              ? t('planning.cannotDemote')
              : t('planning.toggleTaskGroup')
          }
          onClick={() => onUpdate({ isGroup: !task.isGroup })}
          style={{ maxWidth: '100%' }}
        >
          {task.isGroup ? (
            <>
              <Icon name="branch" size={13} style={{ color: 'var(--accent)' }} />
              <span>{t('planning.group')}</span>
            </>
          ) : (
            <>
              <Icon name="board" size={13} style={{ color: 'var(--text-3)' }} />
              <span>{t('planning.task')}</span>
            </>
          )}
          <Icon
            name="pencil"
            size={11}
            style={{ color: 'var(--text-3)', marginLeft: 4, opacity: 0.6 }}
          />
        </button>
      </div>

      {/* Color picker — groups only */}
      {task.isGroup && (
        <div className="td-prop" style={{ marginBottom: 8 }}>
          <span className="td-plabel">{t('planning.color')}</span>
          <GroupColorPicker
            color={task.color ?? null}
            onChange={(hex) => onUpdate({ color: hex })}
          />
        </div>
      )}

      {/* Rattachement : « Groupe parent » quand le parent EST un conteneur de
          board, « Tâche parente » quand c'est une tâche ordinaire qui porte un
          découpage. Le libellé doit dire la vérité de ce qu'on voit. */}
      <div className="td-prop" style={{ marginBottom: 8 }}>
        <span className="td-plabel">
          {parentTask && !parentTask.isGroup
            ? t('planning.parentTask', { defaultValue: 'Tâche parente' })
            : t('planning.parentGroup')}
        </span>
        <Dropdown
          width={260}
          trigger={
            <button
              className="td-pval td-select"
              style={{
                maxWidth: '100%',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {parentTask ? (
                <>
                  <Icon name="branch" size={13} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      maxWidth: 140,
                    }}
                  >
                    {parentTask.title}
                  </span>
                </>
              ) : (
                <span className="td-empty">{t('planning.noneRoot')}</span>
              )}
              <Icon name="chevDown" size={14} style={{ color: 'var(--text-3)' }} />
            </button>
          }
        >
          <button
            className="dd-item"
            onClick={() => onUpdate({ parentTaskId: null })}
          >
            <span className="td-empty">{t('planning.noneRootDash')}</span>
          </button>
          {candidateParents.length === 0 && (
            <div className="dd-item td-empty">{t('planning.noGroupAvailable')}</div>
          )}
          {candidateParents.map((t) => (
            <button
              key={t.id}
              className="dd-item"
              onClick={() => onUpdate({ parentTaskId: t.id })}
            >
              <Icon name={t.isGroup ? 'branch' : 'list'} size={13} />
              <span className="grow truncate" style={{ textAlign: 'left' }}>
                {t.title}
              </span>
              {t.id === task.parentTaskId && (
                <Icon name="check" size={14} style={{ color: 'var(--accent)' }} />
              )}
            </button>
          ))}
        </Dropdown>
      </div>

      {/* Découpage : les tâches enfants. Rendu dès qu'il y en a, que la tâche
          soit un « groupe » de board ou une tâche ordinaire — c'est le pendant
          descendant du rattachement ci-dessus, et sans lui une tâche découpée ne
          montre nulle part qu'elle l'est. (À ne pas confondre avec la checklist,
          appelée « sous-tâches » dans l'onglet Activité.) */}
      {childTasks.length > 0 && (
        <div className="td-prop td-prop-col" style={{ marginBottom: 8, display: 'block' }}>
          <span className="td-plabel">
            {t('planning.breakdown', { defaultValue: 'Découpage' })}{' '}
            <span className="mono td-stcount">
              {childTasks.filter((c) => c.status === 'DONE').length}/{childTasks.length}
            </span>
          </span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
            {childTasks.map((c) => (
              <div
                key={c.id}
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--text-2)' }}
              >
                <Icon name="list" size={12} style={{ color: 'var(--text-3)', flexShrink: 0 }} />
                <span className="truncate" style={{ flex: 1 }}>{c.title}</span>
                <span style={{ color: 'var(--text-3)', fontSize: 11.5, whiteSpace: 'nowrap' }}>
                  {c.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Milestone */}
      <div className="td-prop" style={{ marginBottom: 8 }}>
        <span className="td-plabel">{t('planning.milestone')}</span>
        <button
          className="td-pval td-select"
          onClick={() => onUpdate({ isMilestone: !task.isMilestone })}
          title={t('planning.clickToToggle')}
        >
          {task.isMilestone ? (
            <>
              <Icon name="flag" size={13} style={{ color: 'var(--accent)' }} /> {t('planning.yes')}
            </>
          ) : (
            <span className="td-empty">{t('planning.no')}</span>
          )}
          <Icon
            name="pencil"
            size={11}
            style={{ color: 'var(--text-3)', marginLeft: 4, opacity: 0.6 }}
          />
        </button>
      </div>

      {/* Bug / défaut */}
      <div className="td-prop" style={{ marginBottom: 8 }}>
        <span className="td-plabel">{t('planning.bug')}</span>
        <button
          className="td-pval td-select"
          onClick={() => onUpdate({ isBug: !task.isBug })}
          title={t('planning.bugTitle')}
        >
          {task.isBug ? (
            <>
              <Icon name="warn" size={13} style={{ color: 'var(--c-over)' }} /> {t('planning.bugYes')}
            </>
          ) : (
            <span className="td-empty">{t('planning.bugNo')}</span>
          )}
          <Icon name="pencil" size={11} style={{ color: 'var(--text-3)', marginLeft: 4, opacity: 0.6 }} />
        </button>
      </div>

      {/* Predecessors */}
      <PlanSub
        title={t('planning.predecessors')}
        loading={loading}
        empty={t('planning.noIncoming')}
      >
        {incoming.map((d) => {
          const t = tasks.find((x) => x.id === d.predecessorId);
          return (
            <DepRow
              key={d.id}
              icon="branch"
              title={t?.title ?? d.predecessorId}
              isGroup={t?.isGroup}
              type={d.type}
              lagDays={d.lagDays}
              onRemove={() => removeDep(d.id)}
              onChangeType={(nt) => changeDepType(d.id, nt)}
            />
          );
        })}
        <Dropdown
          width={280}
          trigger={
            <button className="td-add-row" disabled={adding}>
              <Icon name="plus" size={14} />
              <span className="grow truncate" style={{ textAlign: 'left' }}>
                {t('planning.addPredecessor')}
              </span>
            </button>
          }
        >
          <DepTypePicker value={predLinkType} onChange={setPredLinkType} />
          {candidatePredecessors.length === 0 && (
            <div className="dd-item td-empty">{t('planning.noEligibleTask')}</div>
          )}
          {candidatePredecessors.map((t2) => (
            <button
              key={t2.id}
              className="dd-item"
              onClick={() => addPredecessor(t2.id)}
            >
              <Icon
                name={t2.isGroup ? 'branch' : 'board'}
                size={13}
                style={{ color: t2.isGroup ? 'var(--accent)' : 'var(--text-3)' }}
              />
              <span className="grow truncate" style={{ textAlign: 'left' }}>
                {t2.title}
              </span>
              <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>
                {t2.isGroup ? t('planning.kindGroup') : t2.parentTaskId ? t('planning.kindInGroup') : t('planning.kindTask')}
              </span>
            </button>
          ))}
        </Dropdown>
        {task.isGroup && (
          <div
            style={{
              fontSize: 11,
              color: 'var(--text-3)',
              marginTop: 6,
              lineHeight: 1.4,
            }}
          >
            {t('planning.groupDepHint')}
          </div>
        )}
      </PlanSub>

      {/* Successors (« Blocks ») — symétrique aux prédécesseurs : rangs compacts,
          suppression ×, et une ligne « Ajouter » en pointillés. */}
      <PlanSub title={t('planning.successors')} empty={t('planning.noOutgoing')}>
        {outgoing.map((d) => {
          const st = tasks.find((x) => x.id === d.successorId);
          return (
            <DepRow
              key={d.id}
              icon="arrowR"
              title={st?.title ?? d.successorId}
              isGroup={st?.isGroup}
              type={d.type}
              lagDays={d.lagDays}
              onRemove={() => removeDep(d.id)}
              onChangeType={(nt) => changeDepType(d.id, nt)}
            />
          );
        })}
        <Dropdown
          width={280}
          trigger={
            <button className="td-add-row" disabled={adding}>
              <Icon name="plus" size={14} />
              <span className="grow truncate" style={{ textAlign: 'left' }}>
                {t('planning.addSuccessor')}
              </span>
            </button>
          }
        >
          <DepTypePicker value={succLinkType} onChange={setSuccLinkType} />
          {candidateSuccessors.length === 0 && (
            <div className="dd-item td-empty">{t('planning.noEligibleTask')}</div>
          )}
          {candidateSuccessors.map((t2) => (
            <button
              key={t2.id}
              className="dd-item"
              onClick={() => addSuccessor(t2.id)}
            >
              <Icon
                name={t2.isGroup ? 'branch' : 'board'}
                size={13}
                style={{ color: t2.isGroup ? 'var(--accent)' : 'var(--text-3)' }}
              />
              <span className="grow truncate" style={{ textAlign: 'left' }}>
                {t2.title}
              </span>
              <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>
                {t2.isGroup ? t('planning.kindGroup') : t2.parentTaskId ? t('planning.kindInGroup') : t('planning.kindTask')}
              </span>
            </button>
          ))}
        </Dropdown>
      </PlanSub>
    </div>
  );
}

export function PlanSub({
  title,
  loading,
  empty,
  children,
}: {
  title: string;
  loading?: boolean;
  empty?: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation('tasks');
  const arr = React.Children.toArray(children);
  const hasContent = arr.length > 0;
  return (
    <div style={{ marginTop: 12 }}>
      <div
        className="row"
        style={{
          justifyContent: 'space-between',
          marginBottom: 6,
          fontSize: 11,
          color: 'var(--text-3)',
          textTransform: 'uppercase',
          letterSpacing: 0.4,
          fontWeight: 600,
        }}
      >
        <span>{title}</span>
        {loading && <span style={{ textTransform: 'none' }}>{t('planning.loading')}</span>}
      </div>
      {!hasContent && empty && (
        <div className="td-empty" style={{ fontSize: 12, marginBottom: 6 }}>
          {empty}
        </div>
      )}
      {children}
    </div>
  );
}

/** Petit sélecteur de type de dépendance (4 options + aide), utilisé au
 *  moment de créer un lien (Lot 1c.3). Empêche le clic d'ouvrir/refermer le
 *  `Dropdown` englobant (qui ferme sur tout clic dans son menu). */
export function DepTypePicker({
  value,
  onChange,
}: {
  value: DependencyType;
  onChange: (t: DependencyType) => void;
}) {
  const { t } = useTranslation('tasks');
  return (
    <div
      className="dd-item"
      style={{ cursor: 'default', gap: 8 }}
      onClick={(e) => e.stopPropagation()}
    >
      <span style={{ fontSize: 11, color: 'var(--text-3)', flexShrink: 0 }}>
        {t('common:depType.pickerLabel')}
      </span>
      <select
        className="td-select-inline"
        value={value}
        title={t(`common:depType.${value}.help`)}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => onChange(e.target.value as DependencyType)}
        style={{ marginLeft: 'auto' }}
      >
        {(['FS', 'SS', 'FF', 'SF'] as const).map((dt) => (
          <option key={dt} value={dt}>
            {t(`common:depType.${dt}.label`)}
          </option>
        ))}
      </select>
    </div>
  );
}

export function DepRow({
  icon,
  title,
  isGroup,
  type,
  lagDays,
  onRemove,
  onChangeType,
  muted,
}: {
  icon: string;
  title: string;
  isGroup?: boolean;
  type: string;
  lagDays: number;
  onRemove?: () => void;
  /** Change le type d'un lien EXISTANT (Lot 1c.3). Absent = affichage figé
   *  (compat. avec d'éventuels appelants read-only futurs). */
  onChangeType?: (type: DependencyType) => void;
  muted?: boolean;
}) {
  const { t } = useTranslation('tasks');
  return (
    <div
      className="row gap2"
      style={{
        padding: '6px 8px',
        borderRadius: 6,
        background: 'var(--bg-2)',
        marginBottom: 4,
        fontSize: 13,
        opacity: muted ? 0.85 : 1,
        minWidth: 0,
      }}
    >
      <Icon
        name={isGroup ? 'branch' : icon}
        size={13}
        style={{ color: isGroup ? 'var(--accent)' : 'var(--text-3)', flexShrink: 0 }}
      />
      <span
        className="grow"
        style={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          minWidth: 0,
        }}
        title={title}
      >
        {title}
      </span>
      {onChangeType ? (
        <span className="row gap1" style={{ flexShrink: 0, alignItems: 'center' }}>
          <select
            className="mono td-select-inline"
            value={type}
            title={t(`common:depType.${type}.help`)}
            onChange={(e) => onChangeType(e.target.value as DependencyType)}
            style={{ fontSize: 11, color: 'var(--text-3)' }}
          >
            {(['FS', 'SS', 'FF', 'SF'] as const).map((dt) => (
              <option key={dt} value={dt}>
                {dt}
              </option>
            ))}
          </select>
          {lagDays !== 0 && (
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-3)' }}>
              {`+${lagDays}d`}
            </span>
          )}
        </span>
      ) : (
        <span
          className="mono"
          style={{ fontSize: 11, color: 'var(--text-3)', flexShrink: 0 }}
        >
          {type}
          {lagDays ? ` +${lagDays}d` : ''}
        </span>
      )}
      {onRemove && (
        <button
          className="icon-btn"
          onClick={onRemove}
          title={t('planning.removeDependency')}
          style={{ width: 22, height: 22, flexShrink: 0 }}
        >
          <Icon name="x" size={12} />
        </button>
      )}
    </div>
  );
}

/* ============================================================
   Start date row.
   When the task is a group, changing the start date opens a small
   modal listing descendant tasks so the user can pick which ones
   should also adopt the new start date.
   ============================================================ */
export function StartDateRow({
  task,
  monday,
  allTasks,
  onUpdate,
  onUpdateOther,
}: {
  task: Task;
  monday: Date;
  allTasks: Task[];
  onUpdate: (patch: Partial<Task>) => void;
  onUpdateOther: (id: string, patch: Partial<Task>) => void;
}) {
  const { locale } = useFormat();
  const { t } = useTranslation('tasks');
  const [cascadeFor, setCascadeFor] = useState<number | null>(null);
  // Descendants leaf-tasks (non-group) of the current task, computed lazily.
  const descendants = useMemo(() => {
    if (!task.isGroup) return [];
    const out: Task[] = [];
    const stack = [task.id];
    const visited = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const t of allTasks) {
        if (t.parentTaskId === cur) {
          out.push(t);
          if (t.isGroup) stack.push(t.id);
        }
      }
    }
    return out;
  }, [task, allTasks]);

  const iso = dueOffsetToIso(task.start ?? null, monday);
  const overdue =
    task.start != null && task.due != null && task.start > task.due;

  return (
    <>
      <div className="row gap1" style={{ alignItems: 'center' }}>
        <Icon
          name="cal"
          size={14}
          style={{
            color: overdue
              ? 'var(--c-bad, oklch(0.65 0.18 25))'
              : 'var(--text-3)',
          }}
        />
        <input
          type="date"
          lang={locale}
          className="td-date mono"
          value={iso ?? ''}
          onChange={(e) => {
            const v = e.target.value;
            const off = v ? isoToDueOffset(v, monday) : null;
            onUpdate({ start: off });
            // Pour un groupe : si on a posé une vraie date (pas null), proposer
            // de la propager aux sous-tâches.
            if (task.isGroup && off != null) {
              setCascadeFor(off);
            }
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
        {task.start != null && (
          <button
            className="icon-btn"
            onClick={() => onUpdate({ start: null })}
            title={t('detail.clearStartDate')}
            style={{ width: 22, height: 22 }}
          >
            <Icon name="x" size={12} />
          </button>
        )}
      </div>
      {cascadeFor != null && (
        <StartCascadeModal
          startOffset={cascadeFor}
          monday={monday}
          group={task}
          descendants={descendants}
          onClose={() => setCascadeFor(null)}
          onApply={(ids) => {
            for (const id of ids) onUpdateOther(id, { start: cascadeFor });
            setCascadeFor(null);
          }}
        />
      )}
    </>
  );
}
