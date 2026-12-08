/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import type { Task, User } from '../data';
import { fmtBytes, type ToastInput } from './helpers';
import { useTranslation } from 'react-i18next';
import { useFormat } from '../../lib/format';
import { useCallback, useEffect, useState } from 'react';
import { apiDownloadDeliverable, apiFetchAttachmentBlob, apiListDeliverables, apiReviewDeliverable, apiSetAcceptanceCriteria, apiSetTaskAgentBudget, apiSubmitForReview, type DeliverableDto } from '../api';
import type { AcceptanceCriterion } from '@vaks-pm/shared';
import { api } from '../../api/client';
import { Icon } from '../primitives';
import { safeUrl } from '../../lib/url';
import { DocumentViewerModal, isViewableDoc } from '../projects/DocumentViewerModal';

/**
 * Livrables (chantier 2c) — l'artefact produit pour la tâche + la revue humaine.
 * Un agent soumet ses livrables via MCP ; ici le reviewer (`task:review`)
 * approuve ou demande des changements quand la tâche est en revue (IN_REVIEW).
 * Le statut brut de la tâche est relu via l'API (le type UI collapse IN_REVIEW /
 * APPROVED sur « review »).
 */
export function DeliverablesSection({
  task,
  can,
  me,
  pushToast,
}: {
  task: Task;
  can: (p: string) => boolean;
  me: User;
  pushToast: (t: ToastInput) => void;
}) {
  const { t } = useTranslation('tasks');
  const fmtDate = useFormat();
  const [rows, setRows] = useState<DeliverableDto[]>([]);
  const [view, setView] = useState<{ id: string; filename: string; sizeBytes: number } | null>(null);
  const [rawStatus, setRawStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [criteria, setCriteria] = useState<AcceptanceCriterion[]>([]);
  const [newCrit, setNewCrit] = useState('');
  const [taskBudget, setTaskBudget] = useState('');

  const load = useCallback(async () => {
    try {
      const [ds, fresh] = await Promise.all([apiListDeliverables(task.id), api.getTask(task.id)]);
      setRows(ds);
      setRawStatus(fresh.status as string);
      setCriteria(fresh.acceptanceCriteria ?? []);
      setTaskBudget(fresh.agentCostBudget != null ? String(fresh.agentCostBudget) : '');
    } catch {
      /* best-effort : section muette si l'appel échoue */
    }
  }, [task.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const canReview = can('task:review');
  const canEdit = can('task:update');
  const inReview = rawStatus === 'IN_REVIEW';
  const inProgress = rawStatus === 'IN_PROGRESS';
  const inLifecycle =
    inReview || inProgress || rawStatus === 'CLAIMED' || rawStatus === 'CHANGES_REQUESTED';
  const pending = rows.filter((d) => d.reviewStatus === 'PENDING').length;

  const saveCriteria = async (next: AcceptanceCriterion[]) => {
    setCriteria(next);
    try {
      await apiSetAcceptanceCriteria(task.id, next);
    } catch (e) {
      pushToast({ actor: me, text: (e as Error).message, warn: true });
      await load();
    }
  };
  const addCriterion = () => {
    const text = newCrit.trim();
    if (!text) return;
    void saveCriteria([...criteria, { text, done: false }]);
    setNewCrit('');
  };
  const saveTaskBudget = async () => {
    const v = taskBudget.trim() === '' ? null : Number(taskBudget);
    if (v != null && (Number.isNaN(v) || v < 0)) return;
    try {
      await apiSetTaskAgentBudget(task.id, v);
    } catch (e) {
      pushToast({ actor: me, text: (e as Error).message, warn: true });
      await load();
    }
  };

  // Rien à afficher : aucun livrable, aucun critère, et pas dans le cycle agent.
  if (rows.length === 0 && criteria.length === 0 && !inLifecycle) return null;

  const showCriteria = criteria.length > 0 || inLifecycle;

  const review = async (d: DeliverableDto, decision: 'approve' | 'request_changes') => {
    setBusy(d.id);
    try {
      await apiReviewDeliverable(task.id, d.id, { decision, note: notes[d.id]?.trim() || undefined });
      pushToast({
        actor: me,
        text: t(decision === 'approve' ? 'deliverables.approved' : 'deliverables.changesRequested'),
      });
      setNotes((n) => ({ ...n, [d.id]: '' }));
      await load();
    } catch (e) {
      pushToast({ actor: me, text: (e as Error).message, warn: true });
    } finally {
      setBusy(null);
    }
  };

  const submitForReview = async () => {
    setBusy('__submit__');
    try {
      await apiSubmitForReview(task.id);
      pushToast({ actor: me, text: t('deliverables.submittedForReview') });
      await load();
    } catch (e) {
      pushToast({ actor: me, text: (e as Error).message, warn: true });
    } finally {
      setBusy(null);
    }
  };

  const statusPill = (s: DeliverableDto['reviewStatus']) => {
    const map: Record<string, { bg: string; fg: string }> = {
      PENDING: { bg: 'color-mix(in oklch, var(--warn, #d29922) 18%, var(--surface))', fg: 'var(--warn, #d29922)' },
      APPROVED: { bg: 'color-mix(in oklch, var(--ok, #3fb950) 18%, var(--surface))', fg: 'var(--ok, #3fb950)' },
      CHANGES_REQUESTED: { bg: 'color-mix(in oklch, var(--danger, #f85149) 18%, var(--surface))', fg: 'var(--danger, #f85149)' },
    };
    const c = map[s] ?? map.PENDING;
    return (
      <span className="pill" style={{ background: c.bg, color: c.fg, fontSize: 10 }}>
        {t(`deliverables.status.${s}`)}
      </span>
    );
  };

  return (
    <>
      {showCriteria && (
        <div className="td-section">
          <div className="td-stitle" style={{ marginBottom: 8 }}>
            {t('deliverables.criteriaTitle')} <span className="td-stcount">{criteria.length}</span>
          </div>
          {criteria.length === 0 && !canEdit && (
            <div style={{ fontSize: 12, color: 'var(--text-3)' }}>{t('deliverables.noCriteria')}</div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {criteria.map((c, i) => (
              <label key={i} className="row gap2" style={{ alignItems: 'flex-start', fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={c.done}
                  disabled={!canReview && !canEdit}
                  onChange={(e) =>
                    saveCriteria(criteria.map((x, j) => (j === i ? { ...x, done: e.target.checked } : x)))
                  }
                  style={{ marginTop: 3 }}
                />
                <span
                  className="grow"
                  style={{
                    textDecoration: c.done ? 'line-through' : 'none',
                    color: c.done ? 'var(--text-3)' : 'inherit',
                  }}
                >
                  {c.text}
                </span>
                {canEdit && (
                  <button
                    className="icon-btn"
                    title={t('deliverables.removeCriterion')}
                    onClick={() => saveCriteria(criteria.filter((_, j) => j !== i))}
                  >
                    <Icon name="x" size={13} />
                  </button>
                )}
              </label>
            ))}
          </div>
          {canEdit && (
            <div className="row gap2" style={{ marginTop: 8 }}>
              <input
                className="atext"
                value={newCrit}
                onChange={(e) => setNewCrit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addCriterion();
                  }
                }}
                placeholder={t('deliverables.addCriterionPlaceholder')}
                style={{ flex: 1 }}
              />
              <button className="btn btn-line" onClick={addCriterion} disabled={!newCrit.trim()}>
                {t('deliverables.addCriterion')}
              </button>
            </div>
          )}
          {canEdit && (
            <div className="row gap2" style={{ marginTop: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, color: 'var(--text-3)' }}>{t('deliverables.taskBudget')}</span>
              <input
                className="atext"
                type="number"
                min={0}
                step="0.01"
                placeholder="€"
                value={taskBudget}
                onChange={(e) => setTaskBudget(e.target.value)}
                onBlur={saveTaskBudget}
                style={{ width: 120 }}
              />
            </div>
          )}
        </div>
      )}

      <div className="td-section">
      <div className="row gap2" style={{ alignItems: 'baseline', marginBottom: 10 }}>
        <div className="td-stitle">
          {t('deliverables.title')} <span className="td-stcount">{rows.length}</span>
        </div>
        <span className="grow" />
        {inProgress && pending > 0 && (
          <button className="btn btn-ghost" disabled={busy === '__submit__'} onClick={submitForReview}>
            {t('deliverables.submitForReview')}
          </button>
        )}
      </div>

      {rows.length === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--text-3)', padding: '6px 2px' }}>
          {t('deliverables.empty')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rows.map((d) => (
            <div
              key={d.id}
              style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}
            >
              <div className="row gap2" style={{ alignItems: 'center' }}>
                <Icon name="paperclip" size={15} />
                <span className="grow truncate" style={{ fontWeight: 600 }}>
                  {safeUrl(d.url) ? (
                    <a href={safeUrl(d.url)} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>
                      {d.title}
                    </a>
                  ) : (
                    d.title
                  )}
                </span>
                {d.version > 1 && (
                  <span className="mono" style={{ fontSize: 10, color: 'var(--text-3)' }}>v{d.version}</span>
                )}
                {statusPill(d.reviewStatus)}
              </div>
              <div className="row gap2" style={{ fontSize: 11, color: 'var(--text-3)' }}>
                <span>{d.author.name}</span>
                {d.author.isAgent && (
                  <span
                    className="pill"
                    style={{ background: 'color-mix(in oklch, var(--accent) 16%, var(--surface))', color: 'var(--accent)', fontSize: 9 }}
                  >
                    Agent
                  </span>
                )}
                <span>· {fmtDate.dateShort(d.createdAt)}</span>
              </div>
              {d.attachment && (
                <button
                  className="btn btn-line"
                  style={{ alignSelf: 'flex-start', fontSize: 12, maxWidth: '100%', minWidth: 0 }}
                  onClick={() =>
                    isViewableDoc(d.attachment!)
                      ? setView(d.attachment!)
                      : apiDownloadDeliverable(d.attachment!.id, d.attachment!.filename)
                  }
                  title={
                    (isViewableDoc(d.attachment) ? t('deliverables.preview') : t('deliverables.download')) +
                    ' — ' +
                    d.attachment.filename
                  }
                >
                  <Icon name={isViewableDoc(d.attachment) ? 'eye' : 'download'} size={13} style={{ flexShrink: 0 }} />
                  <span className="truncate" style={{ minWidth: 0 }}>{d.attachment.filename}</span>
                  <span className="mono" style={{ color: 'var(--text-3)', flexShrink: 0 }}>
                    {fmtBytes(d.attachment.sizeBytes)}
                  </span>
                </button>
              )}
              {d.justification && <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{d.justification}</div>}
              {d.reviewNote && (
                <div style={{ fontSize: 12, borderLeft: '3px solid var(--border)', paddingLeft: 8, color: 'var(--text-2)' }}>
                  <b>{t('deliverables.reviewNote')}</b> {d.reviewNote}
                  {d.reviewedBy ? ` — ${d.reviewedBy.name}` : ''}
                </div>
              )}
              {inReview && canReview && d.reviewStatus === 'PENDING' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                  <textarea
                    className="atext"
                    rows={2}
                    placeholder={t('deliverables.notePlaceholder')}
                    value={notes[d.id] ?? ''}
                    onChange={(e) => setNotes((n) => ({ ...n, [d.id]: e.target.value }))}
                    style={{ width: '100%', resize: 'vertical', fontFamily: 'inherit' }}
                  />
                  <div className="row gap2">
                    <button className="btn btn-primary" disabled={busy === d.id} onClick={() => review(d, 'approve')}>
                      {t('deliverables.approve')}
                    </button>
                    <button className="btn btn-line" disabled={busy === d.id} onClick={() => review(d, 'request_changes')}>
                      {t('deliverables.requestChanges')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      </div>
      {view && (
        <DocumentViewerModal
          target={view}
          fetchBlob={() => apiFetchAttachmentBlob(view.id, view.filename)}
          onClose={() => setView(null)}
          onDownload={() => apiDownloadDeliverable(view.id, view.filename)}
        />
      )}
    </>
  );
}
