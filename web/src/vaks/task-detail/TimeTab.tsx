/* Onglet Temps du détail de tâche (suivi + saisie manuelle), extrait de
   TaskDetail.tsx. Le brouillon de saisie reste porté par le panneau via
   `useManualTime` : il survit à un changement d'onglet, comme avant. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentUser, userById, type Task, type TimeEntry } from '../data';
import { Avatar, fmt, Icon, NumberStepper } from '../primitives';
import { ScheduleOverrunNote } from './widgets';

export function useManualTime(monday: Date, onAddTime: (entry: TimeEntry) => void) {
  const { t } = useTranslation('tasks');
  const [manual, setManual] = useState<{ hours: string; note: string; date: string }>({
    hours: '',
    note: '',
    // Jour travaillé = aujourd'hui par défaut (UTC, cohérent avec la grille
    // timesheet qui mappe les jours en offsets UTC depuis le lundi).
    date: new Date().toISOString().slice(0, 10),
  });

  function addManual() {
    const h = parseFloat(manual.hours);
    if (!h || h <= 0) return;
    // Offset jours depuis le lundi en UTC — même convention que daysFromMonday /
    // la reconstruction de date dans Workspace.addTime. (Surtout PAS isoToDueOffset
    // qui travaille en local et décalerait d'un jour dans certains fuseaux.)
    const [y, m, d] = manual.date.split('-').map(Number);
    const day = Math.round((Date.UTC(y, m - 1, d) - monday.getTime()) / 86_400_000);
    onAddTime({ id: 'e' + Date.now(), user: currentUser, day, hours: h, note: manual.note || t('detail.timeLoggedDefault') });
    setManual((prev) => ({ ...prev, hours: '', note: '' }));
  }

  return { manual, setManual, addManual };
}

export function TimeTab({
  task,
  monday,
  entries,
  state,
}: {
  task: Task;
  monday: Date;
  entries: TimeEntry[];
  state: ReturnType<typeof useManualTime>;
}) {
  const { manual, setManual, addManual } = state;
  const { t } = useTranslation('tasks');
  const logged = entries.reduce((s, e) => s + e.hours, 0);
  const estPct = task.estimate ? Math.min(logged / task.estimate, 1) * 100 : 0;
  const overEst = !!task.estimate && logged > task.estimate;
  return (
    <div className="td-section">
      <div className="td-stitle">{t('detail.timeTracking')}</div>
      <div className="td-time-summary">
        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6, alignItems: 'center' }}>
          <span className="mono td-time-num">
            {logged.toFixed(2)}h <span className="td-empty">{t('detail.logged')}</span>
          </span>
          <span className="mono td-time-est td-empty" style={{ fontSize: 12 }}>
            {task.estimate != null && task.estimate > 0
              ? t('detail.estimated', { hours: task.estimate })
              : t('detail.noEstimate')}
          </span>
        </div>
        {task.estimate && task.estimate > 0 ? (
          <div className="td-time-bar">
            <div className={'td-time-fill' + (overEst ? ' over' : '')} style={{ width: Math.min(estPct, 100) + '%' }} />
          </div>
        ) : null}
        {overEst && (
          <div
            className="td-over-note"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '8px 10px',
              marginTop: 6,
              borderRadius: 6,
              background: 'oklch(0.65 0.18 25 / 0.14)',
              border: '1px solid oklch(0.65 0.18 25 / 0.4)',
              color: 'oklch(0.78 0.18 25)',
              fontSize: 12,
              lineHeight: 1.4,
            }}
          >
            <Icon name="warn" size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              <strong>{t('detail.overEstimateTitle', { hours: (logged - task.estimate!).toFixed(1) })}</strong>{' '}
              {t('detail.overEstimateDetail', { logged: logged.toFixed(1), estimate: task.estimate })}
              {' '}
              <span style={{ opacity: 0.85 }}>
                {t('detail.overEstimateNote')}
              </span>
            </span>
          </div>
        )}
        <ScheduleOverrunNote task={task} monday={monday} />
      </div>

      {/* Timer en temps réel retiré — la saisie se fait manuellement
          via le NumberStepper ci-dessous (cf. décision UX : pas de
          tracking automatique, le user saisit ses heures). */}

      <div className="td-manual">
        <NumberStepper
          value={manual.hours === '' ? null : parseFloat(manual.hours)}
          onChange={(v) =>
            setManual((m) => ({ ...m, hours: v == null ? '' : String(v) }))
          }
          step={0.25}
          min={0}
          placeholder="0.0"
          ariaLabel={t('detail.hoursToLog')}
        />
        <span className="td-in-unit">h</span>
        <input
          type="date"
          className="td-in"
          value={manual.date}
          max={new Date().toISOString().slice(0, 10)}
          onChange={(e) => setManual((m) => ({ ...m, date: e.target.value || m.date }))}
          aria-label={t('detail.dayWorked')}
          title={t('detail.dayWorked')}
        />
        <input
          className="td-in grow"
          placeholder={t('detail.workedOnPlaceholder')}
          value={manual.note}
          onChange={(e) => setManual((m) => ({ ...m, note: e.target.value }))}
          onKeyDown={(e) => e.key === 'Enter' && addManual()}
        />
        <button className="btn btn-ghost btn-sm" onClick={addManual}>
          {t('common:add')}
        </button>
      </div>

      {entries.length > 0 && (
        <div className="td-entries">
          {entries.map((e) => {
            const d = fmt.due(e.day, monday);
            return (
              <div className="td-entry" key={e.id}>
                <Avatar user={userById[e.user]} size={22} />
                <span className="td-entry-note grow truncate">{e.note}</span>
                <span className="mono td-entry-date">{d ? d.label : ''}</span>
                <span className="mono td-entry-h">{e.hours}h</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
