/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import type { Task } from '../data';
import type { AllocationDto, UserDto, WorkScheduleDto } from '@vaks-pm/shared';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../auth/AuthContext';
import { dueOffsetToIso, isoToDueOffset, workdaysBetweenIso } from './helpers';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import { Icon } from '../primitives';

/* ============================================================
   AutoSplitDialog — modal d'aide à la planification.
   Demande la cadence souhaitée (full / half / quarter / custom),
   propose des valeurs par défaut intelligentes (start = task.start,
   total = estimate - already planned), prévisualise et flagge les
   conflits avec task.start / task.due. En cas d'impossibilité de
   tout caser avant la due date, propose 3 résolutions :
     - autoriser l'overtime
     - étendre la due date
     - renvoyer vers l'attribution d'un autre assignee
   ============================================================ */
export function AutoSplitDialog({
  task,
  monday,
  allUsers,
  assignees,
  alreadyPlanned,
  existingAllocs,
  onClose,
  onCreated,
  onTaskPatch,
}: {
  task: Task;
  monday: Date;
  allUsers: UserDto[];
  assignees: UserDto[];
  alreadyPlanned: number;
  existingAllocs: AllocationDto[];
  onClose: () => void;
  onCreated: (
    created: AllocationDto[],
    info: {
      workdays: number;
      blockedDays: number;
      effectiveHours: number;
      requestedHours: number;
    },
    removedIds?: string[],
  ) => void;
  onTaskPatch: (patch: Partial<Task>) => void;
}) {
  const { t } = useTranslation('tasks');
  const { orgSettings } = useAuth();
  const taskStartIso = dueOffsetToIso(task.start ?? null, monday);
  const taskDueIso = dueOffsetToIso(task.due ?? null, monday);
  const defaultRemaining = Math.max(
    (task.estimate ?? 0) - alreadyPlanned,
    0,
  );

  const [userId, setUserId] = useState<string>(
    assignees[0]?.id ?? task.assignees[0] ?? '',
  );
  const [startDate, setStartDate] = useState<string>(
    taskStartIso ?? new Date().toISOString().slice(0, 10),
  );
  const [pace, setPace] = useState<'full' | 'half' | 'quarter' | 'custom'>(
    'full',
  );
  const [customHpd, setCustomHpd] = useState<string>('4');
  const [userSchedule, setUserSchedule] = useState<WorkScheduleDto | null>(
    null,
  );
  // Default : ce qui reste à planifier. Avant on retombait sur task.estimate
  // quand defaultRemaining === 0, ce qui faisait doublonner les allocations
  // si l'utilisateur rouvrait le dialogue. On préfère afficher 0 + un
  // warning explicite (la création devient impossible tant qu'on n'a pas
  // bumpé manuellement OU activé "replace existing").
  const [totalHours, setTotalHours] = useState<string>(String(defaultRemaining));
  const [constrainByDue, setConstrainByDue] = useState<boolean>(
    !!taskDueIso,
  );
  const [allowOvertime, setAllowOvertime] = useState(false);
  // Quand on planifie pour un user qui a déjà des allocations sur cette
  // tâche, on offre l'option "remplacer" : les anciennes sont supprimées
  // avant de créer les nouvelles. Évite de cumuler en rouvrant le dialogue.
  const [replaceExisting, setReplaceExisting] = useState(false);

  // --- Mode multi-personnes : répartit le total sur plusieurs assignees.
  // Activable seulement si la tâche a au moins 2 assignees. En mode multi
  // on n'utilise plus `userId`/`pace` mais la checklist + la stratégie.
  const canMulti = assignees.length >= 2;
  const [multiMode, setMultiMode] = useState(false);
  const [multiUserIds, setMultiUserIds] = useState<string[]>(
    assignees.map((u) => u.id),
  );
  const [strategy, setStrategy] = useState<
    'proportional' | 'equal' | 'greedy'
  >('proportional');

  const [preview, setPreview] = useState<{
    endDate: string;
    workdays: number;
    blockedDays: number;
    effectiveHours: number;
    requestedHours: number;
    shortfallHours: number;
    hitDeadline: boolean;
    chunks: Array<{ startDate: string; endDate: string; hoursPerDay: number }>;
  } | null>(null);
  const [multiPreview, setMultiPreview] = useState<{
    startDate: string;
    endDate: string;
    requestedHours: number;
    effectiveHours: number;
    shortfallHours: number;
    hitDeadline: boolean;
    peopleUsed: number;
    peopleShort: number;
    perUser: Array<{
      userId: string;
      targetHours: number;
      effectiveHours: number;
      workdays: number;
      blockedDays: number;
      shortfallHours: number;
      startDate: string;
      endDate: string;
      chunks: Array<{ startDate: string; endDate: string; hoursPerDay: number }>;
    }>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Capacité quotidienne du user : on prend le max des heures contractuelles
  // sur la semaine × le pourcentage d'occupation. Représente "une journée
  // pleine pour cette personne" (8h pour un full-time standard, 4h pour un
  // mi-temps à 4h/j, etc.). Fallback HOURS_PER_DAY tant que le schedule
  // n'est pas chargé.
  const userDailyCap = useMemo(() => {
    if (!userSchedule) return orgSettings.hoursPerDay;
    const maxHours = Math.max(
      userSchedule.hoursMon,
      userSchedule.hoursTue,
      userSchedule.hoursWed,
      userSchedule.hoursThu,
      userSchedule.hoursFri,
      userSchedule.hoursSat,
      userSchedule.hoursSun,
    );
    const occ = (userSchedule.occupancyPct ?? 100) / 100;
    return Math.round(maxHours * occ * 100) / 100;
  }, [userSchedule, orgSettings.hoursPerDay]);

  const hoursPerDay = useMemo(() => {
    if (pace === 'full') return userDailyCap;
    if (pace === 'half') return 4;
    if (pace === 'quarter') return 2;
    return parseFloat(customHpd) || 0;
  }, [pace, customHpd, userDailyCap]);

  // Charge le schedule du user choisi (pour calibrer "full day" et les
  // warnings). Refait à chaque changement d'assignee.
  useEffect(() => {
    if (!userId) {
      setUserSchedule(null);
      return;
    }
    let cancelled = false;
    api
      .getWorkSchedule(userId)
      .then((s) => {
        if (!cancelled) setUserSchedule(s);
      })
      .catch(() => {
        if (!cancelled) setUserSchedule(null);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // ESC pour fermer — en capture + stopPropagation : ferme cette modale sans
  // fermer aussi le drawer de la tâche (son listener est en phase bubble).
  useEffect(() => {
    function esc(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    }
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [onClose]);

  // Warnings purement front (la vérité finale vient du preview serveur).
  const startBeforeTaskStart =
    taskStartIso != null && startDate < taskStartIso;

  async function computePreview() {
    setError(null);
    setPreview(null);
    if (!userId) {
      setError(t('autoSplit.errPickAssignee'));
      return;
    }
    const total = parseFloat(totalHours);
    if (!(total > 0)) {
      setError(t('autoSplit.errTotalPositive'));
      return;
    }
    if (!(hoursPerDay > 0)) {
      setError(t('autoSplit.errPacePositive'));
      return;
    }
    setBusy(true);
    try {
      // Si on est en mode "replace existing", on demande au serveur
      // d'ignorer les allocations qu'on va supprimer juste après — sinon
      // il croit que ces jours sont déjà occupés et reporte un faux
      // shortfall ("cannot fit in the deadline").
      const excludeAllocationIds = replaceExisting
        ? existingAllocs
            .filter((a) => a.userId === userId)
            .map((a) => a.id)
        : undefined;
      const res = await api.autoSplitAllocation({
        userId,
        taskId: task.id,
        startDate,
        totalHours: total,
        hoursPerDay,
        mustFinishBy:
          constrainByDue && taskDueIso ? taskDueIso : undefined,
        allowOvertime,
        excludeAllocationIds,
      });
      setPreview(res);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function computeMultiPreview() {
    setError(null);
    setMultiPreview(null);
    if (multiUserIds.length === 0) {
      setError(t('autoSplit.errPickAtLeastOne'));
      return;
    }
    const total = parseFloat(totalHours);
    if (!(total > 0)) {
      setError(t('autoSplit.errTotalPositive'));
      return;
    }
    setBusy(true);
    try {
      const res = await api.autoSplitMultiAllocation({
        taskId: task.id,
        userIds: multiUserIds,
        startDate,
        totalHours: total,
        strategy,
        // En mode multi, le pace "custom" sert de plafond par personne ;
        // sinon on remplit chacun à pleine capacité (côté serveur).
        hoursPerDayCap: pace === 'custom' ? parseFloat(customHpd) || undefined : undefined,
        mustFinishBy: constrainByDue && taskDueIso ? taskDueIso : undefined,
        allowOvertime,
      });
      setMultiPreview(res);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Re-compute le preview à chaque changement de paramètre (debounce léger).
  // En mode multi on appelle l'endpoint multi, sinon le mono.
  useEffect(() => {
    if (!startDate) return;
    if (multiMode) {
      if (multiUserIds.length === 0) return;
    } else if (!userId) {
      return;
    }
    const t = window.setTimeout(() => {
      if (multiMode) void computeMultiPreview();
      else void computePreview();
    }, 250);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    multiMode,
    multiUserIds,
    strategy,
    userId,
    startDate,
    totalHours,
    hoursPerDay,
    customHpd,
    pace,
    constrainByDue,
    allowOvertime,
    replaceExisting,
  ]);

  const endAfterTaskDue =
    preview != null &&
    taskDueIso != null &&
    preview.endDate > taskDueIso &&
    !constrainByDue;

  async function createMultiIt() {
    if (!multiPreview) return;
    setBusy(true);
    setError(null);
    try {
      // Une allocation par chunk et par personne. Les co-assignees non
      // mobilisés (chunks vides en greedy) sont simplement ignorés.
      const createdList: AllocationDto[] = [];
      for (const p of multiPreview.perUser) {
        for (const c of p.chunks) {
          const a = await api.createAllocation({
            userId: p.userId,
            taskId: task.id,
            startDate: c.startDate,
            endDate: c.endDate,
            hoursPerDay: c.hoursPerDay,
            origin: 'auto_split',
          });
          createdList.push(a);
        }
      }
      const totalWorkdays = multiPreview.perUser.reduce(
        (s, p) => s + p.workdays,
        0,
      );
      const totalBlocked = multiPreview.perUser.reduce(
        (s, p) => s + p.blockedDays,
        0,
      );
      onCreated(createdList, {
        workdays: totalWorkdays,
        blockedDays: totalBlocked,
        effectiveHours: multiPreview.effectiveHours,
        requestedHours: multiPreview.requestedHours,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function createIt() {
    if (!preview) return;
    if (preview.shortfallHours > 0.01) {
      setError(
        t('autoSplit.cannotPlaceResolution', { hours: preview.shortfallHours.toFixed(1) }),
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // (Replace mode) D'abord supprimer les allocations existantes : pour
      // le user choisi si l'utilisateur veut juste re-planifier sa part, OU
      // toutes les allocs de la tâche si on veut un reset complet. On va au
      // plus simple : on supprime celles du user choisi UNIQUEMENT (les
      // co-assignees ne sont pas touchés — c'est leur planning à eux).
      const removedIds: string[] = [];
      if (replaceExisting) {
        const toDelete = existingAllocs.filter((a) => a.userId === userId);
        for (const a of toDelete) {
          await api.deleteAllocation(a.id);
          removedIds.push(a.id);
        }
      }
      // Une allocation par chunk : ça évite de surévaluer le dernier jour
      // (ex. 41h à 4h/j = 10j×4h + 1j×1h, pas 11j×4h). Fallback sur l'ancien
      // mode "1 seule allocation" si le serveur n'a pas renvoyé de chunks
      // (compat).
      const chunks =
        preview.chunks && preview.chunks.length > 0
          ? preview.chunks
          : [
              {
                startDate,
                endDate: preview.endDate,
                hoursPerDay,
              },
            ];
      const createdList: AllocationDto[] = [];
      for (const c of chunks) {
        const a = await api.createAllocation({
          userId,
          taskId: task.id,
          startDate: c.startDate,
          endDate: c.endDate,
          hoursPerDay: c.hoursPerDay,
          origin: 'auto_split',
        });
        createdList.push(a);
      }
      onCreated(
        createdList,
        {
          workdays: preview.workdays,
          blockedDays: preview.blockedDays,
          effectiveHours: preview.effectiveHours,
          requestedHours: preview.requestedHours,
        },
        removedIds.length > 0 ? removedIds : undefined,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Résolution "déplacer la due date" : on convertit le nouvel endDate en
  // offset (jours depuis monday) et on patche la tâche, puis on désactive
  // le constraint pour que le preview recharge sans deadline.
  function extendDueDate() {
    if (!preview) return;
    const newOffset = isoToDueOffset(preview.endDate, monday);
    onTaskPatch({ due: newOffset });
    setConstrainByDue(false);
  }

  const userName = (uid: string) =>
    allUsers.find((u) => u.id === uid)?.name ?? uid.slice(0, 8);

  return (
    <div
      className="md-overlay"
      onMouseDown={onClose}
      style={{ zIndex: 1000 }}
    >
      <div
        className="md-card"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        style={{ width: 'min(640px, 96vw)' }}
      >
        <div className="md-head">
          <div className="anav-mark" style={{ width: 38, height: 38 }}>
            <Icon name="zap" size={20} />
          </div>
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="md-eyebrow mono">{t('autoSplit.eyebrow')}</div>
            <div className="md-title">{t('autoSplit.title')}</div>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label={t('common:close')}>
            <Icon name="x" size={18} />
          </button>
        </div>

        <div style={{ padding: 16, display: 'grid', gap: 14 }}>
          {/* Toggle multi-personnes (≥ 2 assignees) */}
          {canMulti && (
            <label
              className="row"
              style={{
                gap: 8,
                cursor: 'pointer',
                alignItems: 'center',
                padding: '8px 10px',
                border: '1px solid var(--border)',
                borderRadius: 'var(--r-sm)',
                background: multiMode ? 'var(--surface-2)' : 'transparent',
              }}
            >
              <input
                type="checkbox"
                checked={multiMode}
                onChange={(e) => setMultiMode(e.target.checked)}
              />
              <span>
                <b>{t('autoSplit.spreadMultiple')}</b>{' '}
                <span className="td-empty" style={{ fontSize: 12 }}>
                  {t('autoSplit.spreadMultipleHint')}
                </span>
              </span>
            </label>
          )}

          {/* Assignee (mono) ou checklist + stratégie (multi) */}
          {!multiMode ? (
            <label style={{ display: 'grid', gap: 4 }}>
              <span className="td-plabel">{t('autoSplit.assignee')}</span>
              <select
                className="td-in"
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
              >
                <option value="">{t('alloc.pickAssignee')}</option>
                {assignees.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              <div style={{ display: 'grid', gap: 4 }}>
                <span className="td-plabel">
                  {t('autoSplit.people')}{' '}
                  <span className="td-empty" style={{ fontWeight: 400 }}>
                    {t('autoSplit.peopleSelected', { selected: multiUserIds.length, total: assignees.length })}
                  </span>
                </span>
                <div
                  className="row"
                  style={{ gap: 10, flexWrap: 'wrap' }}
                >
                  {assignees.map((u) => (
                    <label
                      key={u.id}
                      className="row"
                      style={{ gap: 4, cursor: 'pointer' }}
                    >
                      <input
                        type="checkbox"
                        checked={multiUserIds.includes(u.id)}
                        onChange={(e) =>
                          setMultiUserIds((prev) =>
                            e.target.checked
                              ? [...prev, u.id]
                              : prev.filter((x) => x !== u.id),
                          )
                        }
                      />
                      <span>{u.name}</span>
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ display: 'grid', gap: 4 }}>
                <span className="td-plabel">{t('autoSplit.distributionStrategy')}</span>
                <div
                  className="row"
                  style={{ gap: 12, flexWrap: 'wrap' }}
                >
                  {(
                    [
                      {
                        k: 'proportional',
                        label: t('autoSplit.strategyProportional'),
                      },
                      { k: 'equal', label: t('autoSplit.strategyEqual') },
                      { k: 'greedy', label: t('autoSplit.strategyGreedy') },
                    ] as const
                  ).map((opt) => (
                    <label
                      key={opt.k}
                      className="row"
                      style={{ gap: 4, cursor: 'pointer' }}
                    >
                      <input
                        type="radio"
                        checked={strategy === opt.k}
                        onChange={() => setStrategy(opt.k)}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Total hours */}
          <label style={{ display: 'grid', gap: 4 }}>
            <span className="td-plabel">
              {t('autoSplit.hoursToSpread')}{' '}
              <span className="td-empty" style={{ fontWeight: 400 }}>
                {t('autoSplit.estimateAlreadyPlanned', { estimate: task.estimate ?? 0, planned: alreadyPlanned.toFixed(1) })}
              </span>
            </span>
            <div className="row" style={{ gap: 6, alignItems: 'center' }}>
              <input
                type="number"
                min={0}
                step={0.25}
                className="td-in td-in-h"
                value={totalHours}
                onChange={(e) => setTotalHours(e.target.value)}
                style={{ width: 80 }}
              />
              <span className="td-in-unit">h</span>
              {defaultRemaining > 0 &&
                parseFloat(totalHours) !== defaultRemaining && (
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() => setTotalHours(String(defaultRemaining))}
                  >
                    {t('autoSplit.resetToRemaining', { hours: defaultRemaining.toFixed(1) })}
                  </button>
                )}
            </div>
          </label>

          {/* Replace existing toggle + over-plan warning (mono uniquement) */}
          {!multiMode && (() => {
            const userExisting = existingAllocs.filter((a) => a.userId === userId);
            const userExistingHours = userExisting.reduce(
              (s, a) =>
                s +
                (a.effectiveHours ??
                  workdaysBetweenIso(a.startDate, a.endDate) * a.hoursPerDay),
              0,
            );
            const asked = parseFloat(totalHours) || 0;
            // Si replace : on déduit ce qu'on va supprimer pour ce user.
            const effectiveAfter = replaceExisting
              ? alreadyPlanned - userExistingHours + asked
              : alreadyPlanned + asked;
            const est = task.estimate ?? 0;
            const overplanned = est > 0 && effectiveAfter > est + 0.01;
            const nothingToDo = asked <= 0.01;
            return (
              <div style={{ display: 'grid', gap: 6 }}>
                {userExisting.length > 0 && (
                  <label
                    className="row"
                    style={{ gap: 8, fontSize: 12, alignItems: 'center' }}
                  >
                    <input
                      type="checkbox"
                      checked={replaceExisting}
                      onChange={(e) => setReplaceExisting(e.target.checked)}
                    />
                    <span>
                      {t('autoSplit.replaceExisting', {
                        count: userExisting.length,
                        name: userName(userId),
                        hours: userExistingHours.toFixed(1),
                      })}
                    </span>
                  </label>
                )}
                {nothingToDo && (
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: 'oklch(0.75 0.18 85 / 0.18)',
                      color: 'oklch(0.85 0.18 85)',
                      fontSize: 12,
                    }}
                  >
                    {t('autoSplit.nothingToPlan', { hours: asked })}
                  </div>
                )}
                {!nothingToDo && overplanned && (
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: 'oklch(0.65 0.18 25 / 0.18)',
                      color: 'oklch(0.78 0.18 25)',
                      fontSize: 12,
                    }}
                  >
                    {t('autoSplit.overplanned', {
                      after: effectiveAfter.toFixed(1),
                      estimate: est,
                      over: (effectiveAfter - est).toFixed(1),
                    })}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Pace — mono uniquement. En multi, chacun est rempli à sa
              propre capacité par jour (calcul côté serveur). */}
          {!multiMode && (
          <div style={{ display: 'grid', gap: 4 }}>
            <span className="td-plabel">
              {t('autoSplit.pace')}{' '}
              {userSchedule && (
                <span className="td-empty" style={{ fontWeight: 400 }}>
                  {t('autoSplit.typicallyWorks', { name: userName(userId), hours: userDailyCap })}
                </span>
              )}
            </span>
            <div
              className="row"
              style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}
            >
              {(
                [
                  {
                    k: 'full',
                    label: t('autoSplit.fullDay', { hours: userDailyCap }),
                  },
                  { k: 'half', label: t('autoSplit.halfDay') },
                  { k: 'quarter', label: t('autoSplit.quarterDay') },
                  { k: 'custom', label: t('autoSplit.custom') },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.k}
                  className="row"
                  style={{ gap: 4, cursor: 'pointer' }}
                >
                  <input
                    type="radio"
                    checked={pace === opt.k}
                    onChange={() => setPace(opt.k)}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
              {pace === 'custom' && (
                <div className="row" style={{ gap: 6 }}>
                  <input
                    type="number"
                    min={0.25}
                    max={24}
                    step={0.25}
                    className="td-in td-in-h"
                    value={customHpd}
                    onChange={(e) => setCustomHpd(e.target.value)}
                    style={{ width: 70 }}
                  />
                  <span className="td-in-unit">h/d</span>
                </div>
              )}
            </div>
            {/* Warnings cadence vs capacité réelle du user. Half/Quarter sont
                des valeurs fixes (4h/2h) qui peuvent dépasser la capacité d'un
                mi-temps ; Custom est libre. Si le user veut vraiment dépasser
                la capacité (overtime), il a un bouton inline pour l'activer
                directement, sans attendre un éventuel shortfall. */}
            {userSchedule &&
              (() => {
                const askedHpd = hoursPerDay;
                const over = askedHpd > userDailyCap + 0.001 && !allowOvertime;
                if (!over) return null;
                const label =
                  pace === 'half'
                    ? t('autoSplit.halfDayLabel')
                    : pace === 'quarter'
                      ? t('autoSplit.quarterDayLabel')
                      : t('autoSplit.perDay', { hours: askedHpd });
                return (
                  <div
                    className="td-over-note"
                    style={{
                      fontSize: 12,
                      marginTop: 4,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <Icon name="warn" size={12} />
                    <span>
                      {t('autoSplit.exceedsCapacity', { label, name: userName(userId), cap: userDailyCap })}
                    </span>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => setAllowOvertime(true)}
                      title={t('autoSplit.allowOvertimeTitle')}
                    >
                      {t('autoSplit.allowOvertime')}
                    </button>
                  </div>
                );
              })()}
          </div>
          )}

          {/* Start date */}
          <label style={{ display: 'grid', gap: 4 }}>
            <span className="td-plabel">
              {t('autoSplit.startDate')}{' '}
              {taskStartIso && (
                <span className="td-empty" style={{ fontWeight: 400 }}>
                  {t('autoSplit.taskStarts', { date: taskStartIso })}
                </span>
              )}
            </span>
            <input
              type="date"
              className="td-in"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              style={{ width: 'fit-content' }}
            />
            {startBeforeTaskStart && (
              <span
                className="td-over-note"
                style={{ fontSize: 12, marginTop: 4 }}
              >
                <Icon name="warn" size={12} /> {t('autoSplit.startBeforeTask', { date: taskStartIso })}
              </span>
            )}
          </label>

          {/* Must finish by */}
          {taskDueIso && (
            <label
              className="row"
              style={{ gap: 6, cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={constrainByDue}
                onChange={(e) => setConstrainByDue(e.target.checked)}
              />
              <span>
                {t('autoSplit.mustFinishBy')}{' '}
                <span className="td-empty" style={{ fontSize: 12 }}>
                  ({taskDueIso})
                </span>
              </span>
            </label>
          )}

          {/* Live preview */}
          <div
            style={{
              border: '1px solid var(--border)',
              borderRadius: 'var(--r-sm)',
              padding: 12,
              background: 'var(--surface-2)',
            }}
          >
            <div
              className="td-plabel"
              style={{ marginBottom: 6, textTransform: 'uppercase' }}
            >
              {t('autoSplit.proposal')}
            </div>
            {multiMode ? (
              busy && !multiPreview ? (
                <div className="td-empty">{t('autoSplit.computing')}</div>
              ) : multiPreview ? (
                <>
                  <div style={{ fontSize: 13, marginBottom: 6 }}>
                    {t('autoSplit.multiSummary', {
                      scheduled: multiPreview.effectiveHours.toFixed(1),
                      requested: multiPreview.requestedHours.toFixed(1),
                      people: multiPreview.peopleUsed,
                      end: multiPreview.endDate,
                    })}
                  </div>
                  <div style={{ display: 'grid', gap: 4 }}>
                    {multiPreview.perUser.map((p) => {
                      const used = p.effectiveHours > 0.01;
                      return (
                        <div
                          key={p.userId}
                          className="row"
                          style={{
                            gap: 8,
                            fontSize: 12,
                            opacity: used ? 1 : 0.5,
                            justifyContent: 'space-between',
                          }}
                        >
                          <span className="truncate">
                            <b>{userName(p.userId)}</b>
                            {used ? (
                              <span className="td-empty">
                                {' '}· {p.startDate} → {p.endDate} ·{' '}
                                {p.workdays} {p.workdays > 1 ? t('autoSplit.dayMany') : t('autoSplit.dayOne')}
                              </span>
                            ) : (
                              <span className="td-empty">{t('autoSplit.notMobilized')}</span>
                            )}
                          </span>
                          <span className="mono" style={{ flexShrink: 0 }}>
                            {p.effectiveHours.toFixed(1)}h
                            {p.shortfallHours > 0.01 && (
                              <span style={{ color: 'var(--c-over, #d33)' }}>
                                {' '}(−{p.shortfallHours.toFixed(1)}h)
                              </span>
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  {multiPreview.shortfallHours > 0.01 && (
                    <div
                      style={{
                        marginTop: 8,
                        padding: 8,
                        border: '1px solid var(--c-over, #d33)',
                        borderRadius: 'var(--r-sm)',
                        background: 'rgba(220, 50, 50, 0.06)',
                        fontSize: 12,
                      }}
                    >
                      <div
                        style={{
                          color: 'var(--c-over, #d33)',
                          fontWeight: 600,
                          marginBottom: 6,
                        }}
                      >
                        <Icon name="warn" size={12} />{' '}
                        {t('autoSplit.multiShortfall', {
                          hours: multiPreview.shortfallHours.toFixed(1),
                          deadline: multiPreview.hitDeadline ? t('autoSplit.deadlineSuffix') : '',
                          people: multiPreview.peopleUsed,
                        })}
                        {multiPreview.peopleShort > 0 &&
                          t('autoSplit.needMorePeople', { count: multiPreview.peopleShort })}
                      </div>
                      <div
                        className="row"
                        style={{ gap: 6, flexWrap: 'wrap' }}
                      >
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => setAllowOvertime(true)}
                          disabled={allowOvertime}
                        >
                          {t('autoSplit.allowOvertime')}
                        </button>
                        {taskDueIso && constrainByDue && (
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => setConstrainByDue(false)}
                          >
                            {t('autoSplit.liftDeadline')}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="td-empty">
                  {t('autoSplit.pickPersonAndStart')}
                </div>
              )
            ) : busy && !preview ? (
              <div className="td-empty">{t('autoSplit.computing')}</div>
            ) : preview ? (
              <>
                <div style={{ fontSize: 13 }}>
                  {t('autoSplit.monoFromTo', { name: userName(userId), start: startDate, end: preview.endDate })}
                  <br />
                  {t('autoSplit.monoPerDay', {
                    hours: hoursPerDay,
                    days: preview.workdays,
                    scheduled: preview.effectiveHours.toFixed(1),
                    requested: preview.requestedHours.toFixed(1),
                  })}
                  {preview.blockedDays > 0 && (
                    <>
                      <br />
                      <span className="td-empty">
                        {t('autoSplit.monoSkipped', { count: preview.blockedDays })}
                      </span>
                    </>
                  )}
                </div>
                {preview.chunks && preview.chunks.length > 1 && (
                  <div
                    style={{
                      marginTop: 8,
                      fontSize: 12,
                      color: 'var(--text-2)',
                    }}
                  >
                    {t('autoSplit.willCreateChunks', { count: preview.chunks.length })}
                    <ul
                      style={{
                        margin: '4px 0 0 18px',
                        padding: 0,
                        listStyle: 'disc',
                      }}
                    >
                      {preview.chunks.map((c, i) => (
                        <li key={i} className="mono">
                          {t('autoSplit.chunkLine', {
                            range: c.startDate !== c.endDate ? `${c.startDate} → ${c.endDate}` : c.startDate,
                            hours: c.hoursPerDay,
                          })}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {endAfterTaskDue && (
                  <div
                    className="td-over-note"
                    style={{
                      marginTop: 8,
                      fontSize: 12,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <Icon name="warn" size={12} />
                    <span>
                      {t('autoSplit.endPastDue', { end: preview.endDate, due: taskDueIso })}
                    </span>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() =>
                        onTaskPatch({
                          due: isoToDueOffset(preview.endDate, monday),
                        })
                      }
                    >
                      {t('autoSplit.moveTaskDueTo', { date: preview.endDate })}
                    </button>
                  </div>
                )}

                {preview.shortfallHours > 0.01 && (
                  <div
                    style={{
                      marginTop: 8,
                      padding: 8,
                      border: '1px solid var(--c-over, #d33)',
                      borderRadius: 'var(--r-sm)',
                      background: 'rgba(220, 50, 50, 0.06)',
                      fontSize: 12,
                    }}
                  >
                    <div
                      style={{
                        color: 'var(--c-over, #d33)',
                        fontWeight: 600,
                        marginBottom: 6,
                      }}
                    >
                      <Icon name="warn" size={12} /> {t('autoSplit.cannotFit', { hours: preview.shortfallHours.toFixed(1) })}
                    </div>
                    <div
                      style={{
                        marginBottom: 6,
                        color: 'var(--text-2)',
                      }}
                    >
                      {t('autoSplit.pickResolution')}
                    </div>
                    <div
                      className="row"
                      style={{ gap: 6, flexWrap: 'wrap' }}
                    >
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => setAllowOvertime(true)}
                        disabled={allowOvertime}
                        title={t('autoSplit.allowOvertimeTitleMono')}
                      >
                        {t('autoSplit.allowOvertime')}
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={extendDueDate}
                      >
                        {t('autoSplit.extendDueTo', { date: preview.endDate })}
                      </button>
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={onClose}
                        title={t('autoSplit.addAnotherTitle')}
                      >
                        {t('autoSplit.addAnotherAssignee')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="td-empty">
                {t('autoSplit.fillAssigneeStart')}
              </div>
            )}
          </div>

          {allowOvertime && (
            <div
              style={{
                fontSize: 12,
                color: 'var(--text-2)',
                padding: '6px 8px',
                background: 'var(--surface-2)',
                borderRadius: 'var(--r-sm)',
              }}
            >
              <Icon name="warn" size={12} /> {t('autoSplit.overtimeMode')}{' '}
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => setAllowOvertime(false)}
              >
                {t('autoSplit.turnOff')}
              </button>
            </div>
          )}

          {error && (
            <div className="td-over-note" style={{ fontSize: 12 }}>
              <Icon name="warn" size={12} /> {error}
            </div>
          )}
        </div>

        <div
          style={{
            padding: 12,
            borderTop: '1px solid var(--border)',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 6,
          }}
        >
          <button
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            disabled={busy}
          >
            {t('common:cancel')}
          </button>
          {multiMode ? (
            <button
              className="btn btn-primary btn-sm"
              onClick={createMultiIt}
              disabled={
                busy ||
                !multiPreview ||
                multiPreview.effectiveHours <= 0.01 ||
                multiUserIds.length === 0 ||
                (parseFloat(totalHours) || 0) <= 0.01
              }
              title={
                multiPreview && multiPreview.shortfallHours > 0.01
                  ? t('autoSplit.createAllocationsTitle')
                  : undefined
              }
            >
              {busy ? t('common:saving') : t('autoSplit.createAllocations')}
            </button>
          ) : (
            <button
              className="btn btn-primary btn-sm"
              onClick={createIt}
              disabled={
                busy ||
                !preview ||
                preview.shortfallHours > 0.01 ||
                !userId ||
                (parseFloat(totalHours) || 0) <= 0.01
              }
            >
              {busy
                ? t('common:saving')
                : replaceExisting
                  ? t('autoSplit.replaceAllocations')
                  : t('autoSplit.createAllocation')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
