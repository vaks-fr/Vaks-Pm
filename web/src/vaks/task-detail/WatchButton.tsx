/* Bouton « Suivre » de l'en-tête du détail de tâche (extrait de TaskDetail.tsx).
   Watchers = abonnement passif (suivre sans être assigné). État 100 % local :
   le bouton est toujours monté avec l'en-tête, comportement inchangé. */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WatcherDto } from '@vaks-pm/shared';
import { useAuth } from '../../auth/AuthContext';
import { apiListTaskWatchers, apiUnwatchTask, apiWatchTask } from '../api';
import { currentUser, userById } from '../data';
import { Icon } from '../primitives';
import type { ToastInput } from './helpers';

export function WatchButton({ taskId, pushToast }: { taskId: string; pushToast: (t: ToastInput) => void }) {
  const { t } = useTranslation('tasks');
  const [watchers, setWatchers] = useState<WatcherDto[]>([]);
  const [watching, setWatching] = useState(false);
  const [watchBusy, setWatchBusy] = useState(false);
  const { user: authUser } = useAuth();
  const watcherCount = watchers.length;
  useEffect(() => {
    let alive = true;
    // La liste sert au compteur, à l'état du bouton ET à l'infobulle « qui suit »
    // — un seul appel pour les trois.
    apiListTaskWatchers(taskId)
      .then((ws) => {
        if (!alive) return;
        setWatchers(ws);
        setWatching(ws.some((w) => w.userId === authUser?.id));
      })
      .catch(() => {
        /* best-effort : le suivi ne doit jamais casser l'ouverture du détail */
      });
    return () => {
      alive = false;
    };
  }, [taskId, authUser?.id]);

  const toggleWatch = async () => {
    if (watchBusy) return;
    setWatchBusy(true);
    const next = !watching;
    const before = watchers;
    // Optimiste : le bouton répond tout de suite, on rollback si l'API refuse.
    setWatching(next);
    setWatchers((ws) =>
      next
        ? [...ws, { id: 'tmp', userId: authUser?.id ?? '', name: authUser?.name ?? '', email: authUser?.email ?? '' }]
        : ws.filter((w) => w.userId !== authUser?.id),
    );
    try {
      await (next ? apiWatchTask(taskId) : apiUnwatchTask(taskId));
      // Resynchronise (récupère l'id réel de la ligne créée côté serveur).
      apiListTaskWatchers(taskId).then(setWatchers).catch(() => undefined);
    } catch {
      setWatching(!next);
      setWatchers(before);
      pushToast({ actor: userById[currentUser], text: t('detail.watchFailed'), warn: true });
    } finally {
      setWatchBusy(false);
    }
  };

  return (
    <button
      className="btn btn-sm btn-ghost"
      onClick={toggleWatch}
      disabled={watchBusy}
      // L'infobulle liste les abonnés : le compteur seul ne dit pas QUI
      // suit, et c'est la question qu'on se pose en le voyant.
      title={
        (watching ? t('detail.unwatch') : t('detail.watch')) +
        (watcherCount > 0
          ? `\n${t('detail.watchers')} : ${watchers.map((w) => w.name).join(', ')}`
          : '')
      }
      aria-label={watching ? t('detail.unwatch') : t('detail.watch')}
      aria-pressed={watching}
      style={
        watching
          ? { color: 'var(--accent)', background: 'var(--accent-soft)' }
          : undefined
      }
    >
      <Icon name="eye" size={16} />
      {watching ? t('detail.watchingBtn') : t('detail.watchBtn')}
      {watcherCount > 0 && (
        <span className="mono" style={{ fontSize: 11, marginLeft: 1 }}>
          {watcherCount}
        </span>
      )}
    </button>
  );
}
