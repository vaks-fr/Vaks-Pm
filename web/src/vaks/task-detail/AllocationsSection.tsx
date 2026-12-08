/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import type { Task } from '../data';
import { useTranslation } from 'react-i18next';
import { useConfirm } from '../confirm';
import { useEffect, useMemo, useState } from 'react';
import type { AllocationDto, UpdateAllocationDto, UserDto } from '@vaks-pm/shared';
import { api } from '../../api/client';
import { workdaysBetweenIso } from './helpers';
import { Icon } from '../primitives';
import { AutoSplitDialog } from './AutoSplitDialog';

export function AllocationsSection({
  task,
  monday,
  onUpdate,
}: {
  task: Task;
  monday: Date;
  onUpdate: (patch: Partial<Task>) => void;
}) {
  const { t } = useTranslation('tasks');
  const confirm = useConfirm();
  const [allocs, setAllocs] = useState<AllocationDto[]>([]);
  const [allUsers, setAllUsers] = useState<UserDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({
    userId: '',
    startDate: '',
    endDate: '',
    hoursPerDay: '4',
  });
  const [busy, setBusy] = useState(false);
  const [splitDialogOpen, setSplitDialogOpen] = useState(false);
  const [splitInfo, setSplitInfo] = useState<{
    workdays: number;
    blockedDays: number;
    effectiveHours: number;
    requestedHours: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([
      api.listAllocations({ taskId: task.id }),
      api.listUsers(),
    ])
      .then(([a, u]) => {
        if (cancelled) return;
        setAllocs(a);
        setAllUsers(u);
      })
      .catch(() => {
        /* silent: empty state */
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.id]);

  /** Total prévu : on préfère `effectiveHours` calculé serveur (respecte
   *  schedule/TO/fériés) ; fallback Mon-Fri si l'API n'envoie pas le champ
   *  (compat ancienne version). */
  const totalHours = useMemo(
    () =>
      allocs.reduce(
        (s, a) =>
          s +
          (a.effectiveHours ??
            workdaysBetweenIso(a.startDate, a.endDate) * a.hoursPerDay),
        0,
      ),
    [allocs],
  );

  async function add() {
    if (!form.userId || !form.startDate || !form.endDate) {
      setError(t('alloc.errPickUserRange'));
      return;
    }
    const hpd = parseFloat(form.hoursPerDay);
    if (!(hpd > 0)) {
      setError(t('alloc.errHoursPositive'));
      return;
    }
    if (form.endDate < form.startDate) {
      setError(t('alloc.errEndAfterStart'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await api.createAllocation({
        userId: form.userId,
        taskId: task.id,
        startDate: form.startDate,
        endDate: form.endDate,
        hoursPerDay: hpd,
      });
      setAllocs((prev) => [...prev, created]);
      setAdding(false);
      setForm({ userId: '', startDate: '', endDate: '', hoursPerDay: '4' });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!(await confirm({ title: t('common:delete'), message: t('alloc.confirmDeleteOne'), confirmLabel: t('common:delete'), danger: true }))) return;
    try {
      await api.deleteAllocation(id);
      setAllocs((prev) => prev.filter((a) => a.id !== id));
    } catch (e) {
      window.alert((e as Error).message);
    }
  }

  async function removeAll() {
    if (allocs.length === 0) return;
    if (
      !(await confirm({ title: t('common:delete'), message: t('alloc.confirmDeleteAll', { count: allocs.length }), confirmLabel: t('common:delete'), danger: true }))
    )
      return;
    setBusy(true);
    // Suppression en parallèle, on tolère les échecs partiels : on enlève
    // d'abord les OK, puis on signale les KO. Plus prévisible côté UI qu'une
    // suppression séquentielle qui s'arrête à la première erreur.
    const ids = allocs.map((a) => a.id);
    const results = await Promise.allSettled(
      ids.map((id) => api.deleteAllocation(id)),
    );
    const failed: string[] = [];
    const deletedOk = new Set<string>();
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') deletedOk.add(ids[i]);
      else failed.push((r.reason as Error).message);
    });
    setAllocs((prev) => prev.filter((a) => !deletedOk.has(a.id)));
    setBusy(false);
    if (failed.length) {
      window.alert(
        t('alloc.couldNotDelete', { count: failed.length }) + '\n' +
          failed.join('\n'),
      );
    }
  }

  async function patchAlloc(id: string, dto: UpdateAllocationDto) {
    try {
      const upd = await api.updateAllocation(id, dto);
      setAllocs((prev) => prev.map((a) => (a.id === id ? upd : a)));
    } catch (e) {
      window.alert((e as Error).message);
    }
  }

  /** On ne propose à l'allocation QUE les users déjà assignés à la tâche :
   *  ça force à passer par l'attribution (champ Assignees) d'abord, qui
   *  porte les règles RBAC et la cohérence avec le board. */
  const sortedUsers = useMemo(() => {
    const assigned = new Set(task.assignees);
    return allUsers
      .filter((u) => assigned.has(u.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allUsers, task.assignees]);

  const est = task.estimate ?? null;
  const overEst = est != null && totalHours > est + 0.01;
  const underEst = est != null && totalHours > 0 && totalHours < est - 0.01;

  return (
    <div className="td-section">
      <div
        className="td-stitle row"
        style={{ justifyContent: 'space-between', alignItems: 'baseline' }}
      >
        <span>
          {t('alloc.title')} <span className="mono td-stcount">{allocs.length}</span>
        </span>
        {!adding && (
          <div className="row" style={{ gap: 6 }}>
            {allocs.length > 0 && (
              <button
                className="btn btn-ghost btn-sm"
                onClick={removeAll}
                disabled={busy}
                title={t('alloc.deleteAllTitle', { count: allocs.length })}
                style={{ color: 'var(--c-over, #d33)' }}
              >
                {busy ? t('alloc.deleting') : t('alloc.deleteAll')}
              </button>
            )}
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setError(null);
                setSplitDialogOpen(true);
              }}
              disabled={
                task.assignees.length === 0 ||
                task.estimate == null ||
                task.estimate <= 0
              }
              title={
                task.assignees.length === 0
                  ? t('alloc.assignFirst')
                  : task.estimate == null
                    ? t('alloc.setEstimateFirst')
                    : t('alloc.openPlanner')
              }
            >
              {t('alloc.autoSplit')}
            </button>
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setError(null);
                const firstAssignee = task.assignees[0] ?? '';
                setForm((f) => ({ ...f, userId: f.userId || firstAssignee }));
                setAdding(true);
              }}
              disabled={task.assignees.length === 0}
              title={
                task.assignees.length === 0
                  ? t('alloc.allocateDisabledHint')
                  : ''
              }
            >
              {t('alloc.allocate')}
            </button>
          </div>
        )}
      </div>

      {est != null && (
        <div className="td-prop" style={{ gridTemplateColumns: '100px 1fr' }}>
          <span className="td-plabel">{t('alloc.planned')}</span>
          <span className="td-pval mono" style={{ gap: 8, flexWrap: 'wrap' }}>
            {totalHours.toFixed(1)}h{' '}
            <span className="td-empty" style={{ fontWeight: 400 }}>
              {t('alloc.ofEstimate', { hours: est })}
            </span>
            {overEst && (
              <span className="td-over-note" style={{ marginLeft: 6 }}>
                <Icon name="warn" size={12} /> {t('alloc.overBy', { hours: (totalHours - est).toFixed(1) })}
              </span>
            )}
            {underEst && (
              <span
                className="td-empty"
                style={{ marginLeft: 6, fontSize: 12 }}
              >
                {t('alloc.stillToPlan', { hours: (est - totalHours).toFixed(1) })}
              </span>
            )}
          </span>
        </div>
      )}

      {loading ? (
        <div className="td-empty">{t('common:loading')}</div>
      ) : allocs.length === 0 && !adding ? (
        <div className="td-empty">
          {task.assignees.length === 0
            ? t('alloc.emptyNoAssignee')
            : t('alloc.empty')}
        </div>
      ) : (
        <div className="td-entries">
          {allocs.map((a) => {
            const u = allUsers.find((x) => x.id === a.userId) ?? null;
            // Préfère les chiffres serveur (schedule/TO/fériés-aware) sinon
            // fallback Mon-Fri × h/d pour compat clients anciens.
            const wd =
              a.workdays ?? workdaysBetweenIso(a.startDate, a.endDate);
            const total =
              a.effectiveHours ??
              workdaysBetweenIso(a.startDate, a.endDate) * a.hoursPerDay;
            const blocked = a.blockedDays ?? 0;
            const name = u?.name ?? a.user?.name ?? a.userId.slice(0, 8);
            return (
              <div className="td-entry" key={a.id}>
                <span className="td-entry-note grow truncate">
                  <b>{name}</b>{' '}
                  <span className="td-empty" style={{ fontWeight: 400 }}>
                    {a.startDate} → {a.endDate} · {wd} {wd > 1 ? t('alloc.workdayMany') : t('alloc.workdayOne')}
                    {blocked > 0 && (
                      <> · <span title={t('alloc.skippedTitle')}>
                        {t('alloc.skipped', { count: blocked })}
                      </span></>
                    )}
                  </span>
                </span>
                <input
                  type="number"
                  min={0.25}
                  max={24}
                  step={0.25}
                  className="td-in td-in-h"
                  defaultValue={a.hoursPerDay}
                  onBlur={(e) => {
                    const v = parseFloat(e.target.value);
                    if (v > 0 && v !== a.hoursPerDay) {
                      patchAlloc(a.id, { hoursPerDay: v });
                    } else if (!(v > 0)) {
                      e.target.value = String(a.hoursPerDay);
                    }
                  }}
                  title={t('alloc.hoursPerWorkday')}
                />
                <span className="td-in-unit">h/d</span>
                <span className="mono td-entry-h">= {total.toFixed(1)}h</span>
                <button
                  className="btn btn-ghost btn-sm"
                  title={t('alloc.removeAllocation')}
                  onClick={() => remove(a.id)}
                  style={{
                    padding: '4px 8px',
                    color: 'var(--c-over, #d33)',
                  }}
                >
                  <Icon name="x" size={13} /> {t('common:delete')}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {adding && (
        <div className="td-manual-form" style={{ marginTop: 12 }}>
          {/* Ligne 1 : assignee (pleine largeur). */}
          <select
            className="td-in"
            value={form.userId}
            onChange={(e) =>
              setForm((f) => ({ ...f, userId: e.target.value }))
            }
            style={{ width: '100%' }}
          >
            <option value="">{t('alloc.pickAssignee')}</option>
            {sortedUsers.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>

          {/* Ligne 2 : plage de dates. */}
          <div className="td-manual-row">
            <input
              type="date"
              className="td-in td-in-grow"
              value={form.startDate}
              onChange={(e) =>
                setForm((f) => ({ ...f, startDate: e.target.value }))
              }
            />
            <span className="td-empty">→</span>
            <input
              type="date"
              className="td-in td-in-grow"
              value={form.endDate}
              onChange={(e) =>
                setForm((f) => ({ ...f, endDate: e.target.value }))
              }
            />
          </div>

          {/* Ligne 3 : heures/jour + total prévu + actions. */}
          <div className="td-manual-row">
            <input
              type="number"
              min={0.25}
              max={24}
              step={0.25}
              className="td-in td-in-h"
              value={form.hoursPerDay}
              onChange={(e) =>
                setForm((f) => ({ ...f, hoursPerDay: e.target.value }))
              }
            />
            <span className="td-in-unit">h/d</span>
            {form.startDate && form.endDate && (
              <span className="mono td-empty" style={{ fontSize: 12 }}>
                ={' '}
                {(
                  workdaysBetweenIso(form.startDate, form.endDate) *
                  (parseFloat(form.hoursPerDay) || 0)
                ).toFixed(1)}
                h
              </span>
            )}
            <span className="grow" />
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setAdding(false);
                setError(null);
                setSplitInfo(null);
              }}
              disabled={busy}
            >
              {t('common:cancel')}
            </button>
            <button
              className="btn btn-primary btn-sm"
              onClick={add}
              disabled={busy}
            >
              {busy ? t('common:saving') : t('common:add')}
            </button>
          </div>

          {error && (
            <div className="td-over-note">
              <Icon name="warn" size={12} /> {error}
            </div>
          )}
        </div>
      )}

      {/* Confirmation post-création de l'auto-split — persiste tant que
          l'user ne clique pas sur la croix. Avant elle disparaissait au
          bout de 6s, c'était trop court pour lire. */}
      {splitInfo && !adding && (
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            fontSize: 12,
            color: 'var(--text-2)',
            background: 'var(--surface-2)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--r-sm)',
            padding: '8px 10px',
            marginTop: 8,
          }}
        >
          <Icon name="check" size={14} style={{ marginTop: 1, flexShrink: 0 }} />
          <div className="grow">
            <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: 2 }}>
              {t('alloc.created')}
            </div>
            <div>
              {t('alloc.createdDetail', {
                requested: splitInfo.requestedHours.toFixed(1),
                scheduled: splitInfo.effectiveHours.toFixed(1),
                days: splitInfo.workdays,
              })}
              {splitInfo.blockedDays > 0 &&
                t('alloc.createdSkipped', { count: splitInfo.blockedDays })}
              .
            </div>
            {splitInfo.effectiveHours + 0.01 < splitInfo.requestedHours && (
              <div
                style={{
                  marginTop: 4,
                  color: 'var(--c-over, #d33)',
                  fontWeight: 600,
                }}
              >
                {t('alloc.couldNotPlace', {
                  hours: (splitInfo.requestedHours - splitInfo.effectiveHours).toFixed(1),
                })}
              </div>
            )}
          </div>
          <button
            className="icon-btn"
            onClick={() => setSplitInfo(null)}
            title={t('alloc.dismiss')}
            style={{ width: 22, height: 22 }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      )}

      {splitDialogOpen && (
        <AutoSplitDialog
          task={task}
          monday={monday}
          allUsers={allUsers}
          assignees={sortedUsers}
          alreadyPlanned={totalHours}
          existingAllocs={allocs}
          onClose={() => setSplitDialogOpen(false)}
          onCreated={(createdList, info, removedIds) => {
            setAllocs((prev) => [
              ...prev.filter((a) => !removedIds?.includes(a.id)),
              ...createdList,
            ]);
            setSplitInfo(info);
            setSplitDialogOpen(false);
          }}
          onTaskPatch={onUpdate}
        />
      )}
    </div>
  );
}
