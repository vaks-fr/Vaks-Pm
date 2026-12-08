/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../auth/AuthContext';
import { useEffect, useState } from 'react';
import type { RecurrenceFrequency, RecurringTaskDto, UpsertRecurrenceDto } from '@vaks-pm/shared';
import { apiDeleteRecurrence, apiGetRecurrence, apiUpsertRecurrence } from '../api';
import { Icon } from '../primitives';

/* ============================================================ RÉCURRENCE
   Section autonome : charge et écrit sa propre récurrence. Poser une
   récurrence crée des copies de CETTE tâche (le modèle) au rythme choisi. */
export function RecurrenceSection({ taskId }: { taskId: string }) {
  const { t } = useTranslation('tasks');
  const { can } = useAuth();
  // Poser une récurrence = fabriquer des tâches → gaté `task:update` (le back
  // renvoie 403 sinon). Un lecteur voit l'état, contrôles désactivés.
  const canEdit = can('task:update');
  const [rec, setRec] = useState<RecurringTaskDto | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    apiGetRecurrence(taskId)
      .then((r) => alive && setRec(r))
      .catch(() => alive && setRec(null));
    return () => {
      alive = false;
    };
  }, [taskId]);

  const apply = async (patch: Partial<UpsertRecurrenceDto> & { frequency: RecurrenceFrequency }) => {
    setBusy(true);
    try {
      // Défauts sensés selon la fréquence choisie (lundi / 1er du mois).
      const dto: UpsertRecurrenceDto = {
        frequency: patch.frequency,
        weekday: patch.frequency === 'weekly' ? (patch.weekday ?? rec?.weekday ?? 1) : null,
        monthDay: patch.frequency === 'monthly' ? (patch.monthDay ?? rec?.monthDay ?? 1) : null,
      };
      setRec(await apiUpsertRecurrence(taskId, dto));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await apiDeleteRecurrence(taskId);
      setRec(null);
    } finally {
      setBusy(false);
    }
  };

  if (rec === undefined) return null; // pas encore chargé : on ne clignote pas

  const freq = rec?.frequency ?? 'none';
  return (
    <div className="td-section">
      <div className="td-stitle row gap1">
        <Icon name="refresh" size={11} style={{ color: 'var(--text-3)', opacity: 0.7 }} />
        <span>{t('detail.recurrence')}</span>
      </div>
      <div className="row gap2" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
        <select
          className="td-in"
          value={freq}
          disabled={busy || !canEdit}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'none') void stop();
            else void apply({ frequency: v as RecurrenceFrequency });
          }}
        >
          <option value="none">{t('detail.recurrenceNone')}</option>
          <option value="daily">{t('detail.recurrenceDaily')}</option>
          <option value="weekly">{t('detail.recurrenceWeekly')}</option>
          <option value="monthly">{t('detail.recurrenceMonthly')}</option>
        </select>

        {rec?.frequency === 'weekly' && (
          <select
            className="td-in"
            value={rec.weekday ?? 1}
            disabled={busy || !canEdit}
            onChange={(e) => void apply({ frequency: 'weekly', weekday: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 5, 6, 7].map((d) => (
              <option key={d} value={d}>
                {t('detail.weekday.' + d)}
              </option>
            ))}
          </select>
        )}

        {rec?.frequency === 'monthly' && (
          <select
            className="td-in"
            value={rec.monthDay ?? 1}
            disabled={busy || !canEdit}
            onChange={(e) => void apply({ frequency: 'monthly', monthDay: Number(e.target.value) })}
          >
            {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
      </div>
      {rec && (
        <div style={{ marginTop: 6, display: 'grid', gap: 3 }}>
          {/* Sémantique « tâche-modèle » : le back clone CETTE tâche à chaque
              occurrence, donc l'éditer change les copies futures. Contre-intuitif
              → on l'explicite (cf. décision v1, pas de prompt calendrier). */}
          <div className="td-hint" style={{ color: 'var(--text-3)', fontSize: 12 }}>
            {t('detail.recurrenceHint')}
          </div>
          <div className="td-hint" style={{ color: 'var(--text-3)', fontSize: 12 }}>
            {t('detail.recurrenceNext', { date: new Date(rec.nextRunAt).toLocaleDateString() })}
            {rec.lastRunAt &&
              ' · ' + t('detail.recurrenceLast', { date: new Date(rec.lastRunAt).toLocaleDateString() })}
          </div>
        </div>
      )}
    </div>
  );
}
