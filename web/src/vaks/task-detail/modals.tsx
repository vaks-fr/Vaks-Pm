/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import { useTranslation } from 'react-i18next';
import React, { useEffect, useMemo, useState } from 'react';
import { Icon } from '../primitives';
import { dueOffsetToIso } from './helpers';
import type { SkillDto, TeamDto } from '@vaks-pm/shared';
import { api } from '../../api/client';
import type { Task } from '../data';

/* ---- popup : décaler les tâches dépendantes après un changement de due ---- */
export function DependentShiftModal({
  successors,
  monday,
  onApply,
  onClose,
}: {
  successors: {
    id: string;
    title: string;
    oldStart: number | null;
    newStart: number;
    oldDue: number | null;
    newDue: number | null;
  }[];
  monday: Date;
  onApply: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('tasks');
  useEffect(() => {
    // Capture + stopPropagation : le listener Échap du drawer (phase bubble) ne
    // voit pas la touche ; preventDefault sur Entrée évite le double déclenchement
    // via le bouton autoFocus.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        onApply();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onApply, onClose]);

  const n = successors.length;
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.55)',
        zIndex: 70,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        style={{
          background: 'var(--surface)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          width: 'min(460px, 96vw)',
          maxHeight: '80vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 60px rgba(0,0,0,0.45)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '16px 20px',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <Icon name="branch" size={18} style={{ color: 'var(--accent)' }} />
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
            {n > 1 ? t('shift.titleMany') : t('shift.titleOne')}
          </h2>
        </div>

        <div style={{ padding: '14px 20px', fontSize: 14, lineHeight: 1.5, overflowY: 'auto' }}>
          <p style={{ margin: '0 0 10px' }}>
            {n === 1 ? t('shift.bodyOne') : t('shift.bodyMany', { count: n })}
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {successors.map((s) => {
              const dueMoves = s.newDue != null && s.newDue !== s.oldDue;
              return (
                <div
                  key={s.id}
                  style={{
                    fontSize: 13,
                    padding: '6px 8px',
                    background: 'var(--surface-2)',
                    borderRadius: 6,
                  }}
                >
                  <div className="row gap2" style={{ alignItems: 'center' }}>
                    <span className="grow truncate">{s.title}</span>
                    <span className="td-empty" style={{ fontSize: 11 }}>{t('shift.start')}</span>
                    <span className="mono td-empty">
                      {s.oldStart != null ? dueOffsetToIso(s.oldStart, monday) : '—'}
                    </span>
                    <span style={{ opacity: 0.6 }}>→</span>
                    <span className="mono" style={{ color: 'var(--accent)' }}>
                      {dueOffsetToIso(s.newStart, monday)}
                    </span>
                  </div>
                  {dueMoves && (
                    <div
                      className="row gap2"
                      style={{ alignItems: 'center', marginTop: 3, opacity: 0.75 }}
                    >
                      <span className="grow" />
                      <span className="td-empty" style={{ fontSize: 11 }}>{t('shift.due')}</span>
                      <span className="mono td-empty">
                        {s.oldDue != null ? dueOffsetToIso(s.oldDue, monday) : '—'}
                      </span>
                      <span style={{ opacity: 0.6 }}>→</span>
                      <span className="mono" style={{ color: 'var(--accent)' }}>
                        {dueOffsetToIso(s.newDue, monday)}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '12px 20px',
            borderTop: '1px solid var(--border)',
          }}
        >
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            {t('shift.notNow')}
          </button>
          <button className="btn btn-primary btn-sm" onClick={onApply} autoFocus>
            {n > 1 ? t('shift.applyMany', { count: n }) : t('shift.applyOne')}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---- popup : clôture bloquée par des prédécesseurs non terminés ----
   Affiché quand on tente de passer une tâche à « Done » alors que des tâches
   précédentes ne sont pas terminées. Propose de toutes les clôturer en cascade.
   Exporté pour être réutilisé par le Kanban (Workspace). */
export function PredecessorBlockModal({
  predecessors,
  onCancel,
  onConfirm,
}: {
  predecessors: { id: string; title: string }[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation('tasks');
  useEffect(() => {
    // Capture + stopPropagation : Échap ferme la modale, pas aussi le drawer.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  const n = predecessors.length;
  return (
    <div
      onClick={onCancel}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.55)',
        zIndex: 80,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        style={{
          background: 'var(--surface)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          width: 'min(460px, 96vw)',
          maxHeight: '80vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 60px rgba(0,0,0,0.45)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '16px 20px',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <Icon name="alert" size={18} style={{ color: 'var(--warn, #d97706)' }} />
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
            {t('predBlock.title')}
          </h2>
        </div>

        <div style={{ padding: '14px 20px', fontSize: 14, lineHeight: 1.5, overflowY: 'auto' }}>
          <p style={{ margin: '0 0 10px' }}>
            {n > 1 ? t('predBlock.bodyMany', { count: n }) : t('predBlock.bodyOne')}
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {predecessors.map((p) => (
              <div
                key={p.id}
                className="row gap2"
                style={{
                  alignItems: 'center',
                  fontSize: 13,
                  padding: '6px 8px',
                  background: 'var(--surface-2)',
                  borderRadius: 6,
                }}
              >
                <span className="col-dot" data-status="todo" />
                <span className="grow truncate">{p.title}</span>
              </div>
            ))}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '12px 20px',
            borderTop: '1px solid var(--border)',
          }}
        >
          <button className="btn btn-ghost btn-sm" onClick={onCancel}>
            {t('common:cancel')}
          </button>
          <button className="btn btn-primary btn-sm" onClick={onConfirm} autoFocus>
            {n > 1 ? t('predBlock.confirmMany', { count: n }) : t('predBlock.confirmOne')}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---- popup : raison (facultative) de mise en pause d'une tâche ----
   Affiché après un passage en colonne On Hold (drag Kanban ou dropdown détail),
   ou pour éditer la raison courante. La raison est facultative : « Passer » ferme
   sans rien enregistrer. */
export function HoldReasonModal({
  initial = '',
  onSubmit,
  onClose,
}: {
  initial?: string;
  onSubmit: (reason: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('tasks');
  const [reason, setReason] = useState(initial);
  useEffect(() => {
    // Capture + stopPropagation : Échap ferme la modale, pas aussi le drawer.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.55)',
        zIndex: 80,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        style={{
          background: 'var(--surface)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          width: 'min(460px, 96vw)',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 24px 60px rgba(0,0,0,0.45)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '16px 20px',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <span className="col-dot" data-status="hold" />
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{t('hold.title')}</h2>
        </div>

        <div style={{ padding: '14px 20px', fontSize: 14, lineHeight: 1.5 }}>
          <p style={{ margin: '0 0 10px', color: 'var(--text-2)' }}>{t('hold.body')}</p>
          <textarea
            autoFocus
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('hold.placeholder')}
            rows={3}
            style={{
              width: '100%',
              resize: 'vertical',
              background: 'var(--surface-2)',
              color: 'var(--text)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: '8px 10px',
              fontSize: 14,
              fontFamily: 'inherit',
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSubmit(reason.trim());
            }}
          />
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '12px 20px',
            borderTop: '1px solid var(--border)',
          }}
        >
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            {t('hold.skip')}
          </button>
          <button className="btn btn-primary btn-sm" onClick={() => onSubmit(reason.trim())}>
            {t('hold.save')}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---- popup : émettre une demande de compétence depuis une tâche (PM only) ----
   Exporté pour être réutilisé par le Skill Gap (Reports). */
export function SkillRequestModal({
  taskId,
  projectId,
  initialName,
  onClose,
}: {
  taskId: string;
  projectId: string | null;
  initialName: string;
  onClose: () => void;
}) {
  const { t } = useTranslation('tasks');
  const [teams, setTeams] = useState<TeamDto[]>([]);
  const [skills, setSkills] = useState<SkillDto[]>([]);
  const [teamId, setTeamId] = useState('');
  const [type, setType] = useState<'ASSIGN_SKILL' | 'TRAINING' | 'EXTERNAL'>('TRAINING');
  const [existingSkillId, setExistingSkillId] = useState('');
  const [proposedName, setProposedName] = useState(initialName);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    Promise.all([
      api.listTeams().catch(() => [] as TeamDto[]),
      api.listSkills().catch(() => [] as SkillDto[]),
    ]).then(([ts, ss]) => {
      setTeams(ts);
      setSkills(ss);
      // Préselectionne un skill existant si le texte tapé matche
      const lower = initialName.trim().toLowerCase();
      if (lower) {
        const match = ss.find((s) => s.name.toLowerCase() === lower);
        if (match) {
          setExistingSkillId(match.id);
          setProposedName('');
        }
      }
    });
  }, [initialName]);

  const submit = async () => {
    if (!teamId) {
      setError(t('skillRequest.errorTeam'));
      return;
    }
    if (!existingSkillId && !proposedName.trim()) {
      setError(t('skillRequest.errorSkill'));
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await api.createSkillRequest({
        teamId,
        type,
        skillId: existingSkillId || undefined,
        proposedName: existingSkillId ? undefined : proposedName.trim() || undefined,
        projectId: projectId ?? undefined,
        taskId,
        note: note.trim() || undefined,
      });
      setDone(true);
      setTimeout(onClose, 1400);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 1000,
        background: 'rgba(15,16,28,0.5)',
        display: 'grid', placeItems: 'center',
      }}
    >
      <div
        style={{
          width: 'min(560px, 92vw)',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          padding: 18,
          display: 'grid',
          gap: 12,
          color: 'var(--text)',
          boxShadow: '0 20px 60px rgba(0,0,0,0.35)',
        }}
      >
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>{t('skillRequest.title')}</h3>
          <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 4 }}>
            {t('skillRequest.subtitle')}
          </div>
        </div>

        {done ? (
          <div style={{ padding: 16, color: 'var(--accent)', fontWeight: 600 }}>
            {t('skillRequest.sent')}
          </div>
        ) : (
          <>
            <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--text-3)' }}>
              {t('skillRequest.targetTeam')}
              <select
                className="atext"
                value={teamId}
                onChange={(e) => setTeamId(e.target.value)}
                style={{ color: 'var(--text)', background: 'var(--surface-2)', border: '1px solid var(--border)', padding: '6px 8px', borderRadius: 8 }}
              >
                <option value="">{t('skillRequest.chooseTeam')}</option>
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </label>

            <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--text-3)' }}>
              {t('skillRequest.requestType')}
              <select
                className="atext"
                value={type}
                onChange={(e) => setType(e.target.value as typeof type)}
                style={{ color: 'var(--text)', background: 'var(--surface-2)', border: '1px solid var(--border)', padding: '6px 8px', borderRadius: 8 }}
              >
                <option value="ASSIGN_SKILL">{t('skillRequest.typeAssign')}</option>
                <option value="TRAINING">{t('skillRequest.typeTraining')}</option>
                <option value="EXTERNAL">{t('skillRequest.typeExternal')}</option>
              </select>
            </label>

            <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--text-3)' }}>
              {t('skillRequest.existingSkill')}
              <select
                className="atext"
                value={existingSkillId}
                onChange={(e) => {
                  setExistingSkillId(e.target.value);
                  if (e.target.value) setProposedName('');
                }}
                style={{ color: 'var(--text)', background: 'var(--surface-2)', border: '1px solid var(--border)', padding: '6px 8px', borderRadius: 8 }}
              >
                <option value="">{t('skillRequest.noneProposeNew')}</option>
                {skills.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.category ? `${s.category} · ` : ''}{s.name}
                  </option>
                ))}
              </select>
            </label>

            {!existingSkillId && (
              <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--text-3)' }}>
                {t('skillRequest.newSkillName')}
                <input
                  className="atext"
                  value={proposedName}
                  onChange={(e) => setProposedName(e.target.value)}
                  placeholder={t('skillRequest.newSkillPlaceholder')}
                  style={{ color: 'var(--text)', background: 'var(--surface-2)', border: '1px solid var(--border)', padding: '6px 8px', borderRadius: 8 }}
                />
              </label>
            )}

            <label style={{ display: 'grid', gap: 4, fontSize: 12, color: 'var(--text-3)' }}>
              {t('skillRequest.note')}
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={3}
                placeholder={t('skillRequest.notePlaceholder')}
                style={{ color: 'var(--text)', background: 'var(--surface-2)', border: '1px solid var(--border)', padding: '6px 8px', borderRadius: 8, fontFamily: 'inherit', resize: 'vertical' }}
              />
            </label>

            {error && (
              <div style={{ fontSize: 12, color: '#dc2626', fontWeight: 600 }}>
                {error}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="btn" onClick={onClose} disabled={submitting}>
                {t('common:cancel')}
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={submit}
                disabled={submitting || !teamId}
              >
                {submitting ? t('skillRequest.sending') : t('skillRequest.send')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ---- Modal: choose which child tasks adopt the group's start date ---- */
export function StartCascadeModal({
  startOffset,
  monday,
  group,
  descendants,
  onClose,
  onApply,
}: {
  startOffset: number;
  monday: Date;
  group: Task;
  descendants: Task[];
  onClose: () => void;
  onApply: (ids: string[]) => void;
}) {
  const { t } = useTranslation('tasks');
  // Par défaut : on coche les tâches qui n'ont PAS encore de start, et
  // celles dont le start serait postérieur à la nouvelle date (ça raccourcit
  // probablement la planif). Les groupes intermédiaires ne sont pas cochés
  // par défaut — l'utilisateur peut les cocher manuellement.
  const initial = useMemo(() => {
    const s = new Set<string>();
    for (const t of descendants) {
      if (t.isGroup) continue;
      if (t.start == null || t.start > startOffset) s.add(t.id);
    }
    return s;
  }, [descendants, startOffset]);
  const [selected, setSelected] = useState<Set<string>>(initial);

  function toggle(id: string) {
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  const isoLabel = dueOffsetToIso(startOffset, monday);

  // Group descendants by their parent so the user sees the structure.
  const byParent = new Map<string, Task[]>();
  for (const t of descendants) {
    const p = t.parentTaskId ?? group.id;
    const arr = byParent.get(p) ?? [];
    arr.push(t);
    byParent.set(p, arr);
  }
  function renderChildren(parentId: string, depth: number): React.ReactNode {
    const kids = byParent.get(parentId) ?? [];
    if (kids.length === 0) return null;
    return kids.map((ct) => (
      <React.Fragment key={ct.id}>
        <label
          className="row gap2"
          style={{
            padding: '6px 8px 6px ' + (8 + depth * 16) + 'px',
            borderRadius: 6,
            cursor: 'pointer',
            background: selected.has(ct.id)
              ? 'oklch(from var(--accent) l c h / 0.12)'
              : 'transparent',
            fontSize: 13,
            border: '1px solid transparent',
          }}
        >
          <input
            type="checkbox"
            checked={selected.has(ct.id)}
            onChange={() => toggle(ct.id)}
          />
          <Icon
            name={ct.isGroup ? 'branch' : 'board'}
            size={13}
            style={{ color: ct.isGroup ? 'var(--accent)' : 'var(--text-3)' }}
          />
          <span className="grow truncate" style={{ textAlign: 'left' }}>
            {ct.title}
          </span>
          <span className="mono" style={{ fontSize: 11, color: 'var(--text-3)' }}>
            {ct.start != null
              ? dueOffsetToIso(ct.start, monday)
              : t('cascade.noStart')}
          </span>
        </label>
        {ct.isGroup && renderChildren(ct.id, depth + 1)}
      </React.Fragment>
    ));
  }

  const leafCount = descendants.filter((t) => !t.isGroup).length;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        display: 'grid',
        placeItems: 'center',
        background: 'rgba(0,0,0,0.55)',
        backdropFilter: 'blur(2px)',
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label={t('cascade.dialogLabel')}
        onClick={(e) => e.stopPropagation()}
        style={{
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 10,
          width: 'min(520px, 92vw)',
          maxHeight: '80vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 18px 48px oklch(0 0 0 / 0.45)',
        }}
      >
        <div
          style={{
            padding: '14px 16px',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <div style={{ fontSize: 14, fontWeight: 600 }}>
            {t('cascade.title')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-3)', marginTop: 4 }}>
            {t('cascade.intro', { date: isoLabel, group: group.title })}
          </div>
        </div>
        <div
          style={{
            padding: '8px 8px',
            overflowY: 'auto',
            flex: 1,
            minHeight: 60,
          }}
        >
          {leafCount === 0 ? (
            <div
              style={{
                padding: 20,
                textAlign: 'center',
                color: 'var(--text-3)',
                fontSize: 13,
              }}
            >
              {t('cascade.noChildren')}
            </div>
          ) : (
            renderChildren(group.id, 0)
          )}
        </div>
        <div
          className="row gap2"
          style={{
            padding: '10px 16px',
            borderTop: '1px solid var(--border)',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
            {t('cascade.selectedOf', { selected: selected.size, total: descendants.length })}
          </div>
          <div className="row gap1">
            <button className="btn btn-ghost btn-sm" onClick={onClose}>
              {t('cascade.skip')}
            </button>
            <button
              className="btn btn-accent btn-sm"
              onClick={() => onApply([...selected])}
              disabled={selected.size === 0}
            >
              {selected.size > 1 ? t('cascade.applyMany', { count: selected.size }) : t('cascade.applyOne', { count: selected.size })}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
