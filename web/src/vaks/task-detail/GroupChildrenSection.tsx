/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import { columns as COLUMNS, type Task } from '../data';
import { useTranslation } from 'react-i18next';
import React, { useMemo } from 'react';
import { AvatarStack, Icon } from '../primitives';
import { localizeColName } from '../colLabel';

export function GroupChildrenSection({ task, allTasks }: { task: Task; allTasks: Task[] }) {
  const { t } = useTranslation('tasks');
  // Flatten the group's descendant tree (depth-first) so nested subgroups show their items too.
  const rows = React.useMemo(() => {
    const out: { task: Task; depth: number }[] = [];
    const seen = new Set<string>();
    const walk = (parentId: string, depth: number) => {
      const kids = allTasks
        .filter((t) => t.parentTaskId === parentId)
        .sort((a, b) => a.title.localeCompare(b.title));
      for (const k of kids) {
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        out.push({ task: k, depth });
        if (k.isGroup) walk(k.id, depth + 1);
      }
    };
    walk(task.id, 0);
    return out;
  }, [task.id, allTasks]);

  return (
    <div className="td-section">
      <div className="td-stitle row" style={{ justifyContent: 'space-between' }}>
        <span>{t('detail.tasksInGroup')}</span>
        <span className="mono" style={{ fontSize: 11, color: 'var(--text-3)' }}>
          {rows.length}
        </span>
      </div>
      {rows.length === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--text-3)', padding: '6px 2px' }}>
          {t('detail.noTaskInGroup')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 6 }}>
          {rows.map(({ task: rowTask, depth }) => {
            const col = COLUMNS.find((c) => c.id === rowTask.col);
            const done = col?.status === 'done';
            return (
              <div
                key={rowTask.id}
                className="row gap2"
                style={{
                  padding: '6px 8px 6px ' + (8 + depth * 16) + 'px',
                  borderRadius: 6,
                  fontSize: 13,
                  background: 'var(--bg-2)',
                  border: '1px solid transparent',
                }}
              >
                <Icon
                  name={rowTask.isGroup ? 'branch' : done ? 'check' : 'board'}
                  size={13}
                  style={{
                    color: rowTask.isGroup
                      ? 'var(--accent)'
                      : done
                        ? 'var(--c-ok)'
                        : 'var(--text-3)',
                    flexShrink: 0,
                  }}
                />
                <span
                  className="grow truncate"
                  style={{
                    textAlign: 'left',
                    textDecoration: done ? 'line-through' : 'none',
                    opacity: done ? 0.65 : 1,
                  }}
                  title={rowTask.title}
                >
                  {rowTask.title}
                </span>
                {col && (
                  <span
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: 'var(--text-3)',
                      padding: '2px 6px',
                      borderRadius: 4,
                      background: 'var(--bg-1)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {localizeColName(col.name, t)}
                  </span>
                )}
                {rowTask.assignees.length > 0 && (
                  <AvatarStack ids={rowTask.assignees} size={20} />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
