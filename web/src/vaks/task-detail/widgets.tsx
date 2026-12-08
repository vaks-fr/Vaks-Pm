/* Extrait de TaskDetail.tsx (découpage 2026-12-07) — code inchangé. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { computeSuggestedDueOffset, dueOffsetToIso, HOURS_PER_DAY, pickableUsers, useOutside } from './helpers';
import type { SkillDto } from '@vaks-pm/shared';
import { useTranslation } from 'react-i18next';
import { Avatar, GROUP_COLORS, Icon, NumberStepper } from '../primitives';
import SkillPicker from '../SkillPicker';
import { currentUser, type Task, type User, userById } from '../data';
import { useFormat } from '../../lib/format';
import type { HolidayHit } from '../holidays';
import { useAuth } from '../../auth/AuthContext';

/* ---- small dropdown ---- */
export function Dropdown({
  trigger,
  children,
  align = 'left',
  width = 200,
}: {
  trigger: React.ReactNode;
  children: React.ReactNode;
  align?: 'left' | 'right';
  width?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setOpen(false), open);
  return (
    <div className="dd" ref={ref}>
      <div onClick={() => setOpen((o) => !o)}>{trigger}</div>
      {open && (
        <div className="dd-menu" style={{ [align]: 0, width }} onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

/* ---- skill picker with search (replaces the legacy dropdown for `Required skill`) ---- */
/** Chip + dropdown pour choisir le skill requis d'une tâche. Single-select.
 *  Délègue la liste/recherche/dossiers au composant partagé `SkillPicker`. */
export function RequiredSkillChip({
  selected,
  catalog,
  onPick,
  onClear,
  canRequestMissing,
  onRequestMissing,
}: {
  selected: SkillDto | null;
  catalog: SkillDto[];
  onPick: (s: SkillDto) => void;
  onClear: () => void;
  /** Vrai si l'utilisateur peut émettre une demande de compétence (PM only). */
  canRequestMissing?: boolean;
  /** Appelé avec le texte de recherche courant (prefill du popup de demande). */
  onRequestMissing?: (initialName: string) => void;
}) {
  const { t } = useTranslation('tasks');
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setOpen(false), open);

  return (
    <div className="dd" ref={ref} style={{ display: 'inline-block' }}>
      {selected ? (
        <button
          type="button"
          title={t('skillChip.change')}
          onClick={() => setOpen((o) => !o)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '3px 10px',
            borderRadius: 999,
            border: '1px solid var(--border)',
            background: 'var(--surface-2)',
            color: 'var(--text)',
            fontSize: 12,
            fontWeight: 500,
            fontFamily: 'inherit',
            cursor: 'pointer',
            maxWidth: 180,
          }}
        >
          <span
            style={{
              width: 10,
              height: 10,
              borderRadius: 3,
              background: selected.color ?? '#6d5efc',
              flexShrink: 0,
            }}
          />
          <span
            style={{
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {selected.name}
          </span>
          <Icon name="chevDown" size={12} style={{ color: 'var(--text-3)', flexShrink: 0 }} />
        </button>
      ) : (
        <button
          type="button"
          className="td-add-btn"
          title={t('skillChip.set')}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="plus" size={15} /> <span style={{ fontSize: 12 }}>{t('skillChip.skill')}</span>
        </button>
      )}
      {open && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 'calc(100% + 4px)',
            width: 320,
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            padding: 8,
            boxShadow: '0 10px 30px rgba(0,0,0,0.25)',
            zIndex: 50,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              onClear();
              setOpen(false);
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              width: '100%',
              padding: '6px 10px',
              border: 'none',
              background: 'transparent',
              borderRadius: 8,
              cursor: 'pointer',
              fontSize: 13,
              color: 'var(--text-3)',
              marginBottom: 4,
            }}
          >
            <span style={{ flex: 1, textAlign: 'left' }}>{t('skillChip.none')}</span>
            {!selected && (
              <Icon name="check" size={15} style={{ color: 'var(--accent)' }} />
            )}
          </button>
          <SkillPicker
            skills={catalog}
            selected={selected ? [selected.id] : []}
            onChange={(ids) => {
              const next = ids[ids.length - 1];
              if (!next) return;
              const s = catalog.find((x) => x.id === next);
              if (s) {
                onPick(s);
                setOpen(false);
              }
            }}
            multiple={false}
            placeholder={t('skillChip.searchPlaceholder')}
            emptyHint={
              catalog.length === 0
                ? t('skillChip.emptyCatalog')
                : t('skillChip.noMatch')
            }
            maxHeight={260}
            footer={(q) =>
              canRequestMissing && onRequestMissing ? (
                <div
                  style={{
                    borderTop: '1px solid var(--border)',
                    marginTop: 4,
                    paddingTop: 4,
                  }}
                >
                  <button
                    type="button"
                    className="dd-item"
                    onClick={() => {
                      onRequestMissing(q.trim());
                      setOpen(false);
                    }}
                style={{ color: 'var(--accent)', fontWeight: 600 }}
              >
                <Icon name="plus" size={14} style={{ color: 'var(--accent)' }} />
                <span className="grow truncate" style={{ textAlign: 'left' }}>
                  {t('skillChip.requestMissing')}
                </span>
              </button>
            </div>
              ) : null
            }
          />
        </div>
      )}
    </div>
  );
}

/* ---- mention input ---- */
export function MentionInput({ onSubmit }: { onSubmit: (body: string) => void }) {
  const { t } = useTranslation('tasks');
  const [val, setVal] = useState('');
  const [sug, setSug] = useState<{ query: string; items: User[]; start: number } | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  function recompute(value: string, caret: number) {
    const before = value.slice(0, caret);
    const m = before.match(/@(\w*)$/);
    if (!m) {
      setSug(null);
      return;
    }
    const q = m[1].toLowerCase();
    const items = pickableUsers()
      .filter((u) => u.short.toLowerCase().startsWith(q) || u.name.toLowerCase().includes(q))
      .slice(0, 5);
    setSug(items.length ? { query: m[1], items, start: caret - m[0].length } : null);
  }
  function onChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setVal(e.target.value);
    recompute(e.target.value, e.target.selectionStart);
  }
  function pick(u: User) {
    const ta = taRef.current!;
    const caret = ta.selectionStart;
    const before = val.slice(0, sug!.start);
    const after = val.slice(caret);
    const next = before + '@' + u.short + ' ' + after;
    setVal(next);
    setSug(null);
    requestAnimationFrame(() => {
      ta.focus();
      const p = (before + '@' + u.short + ' ').length;
      ta.setSelectionRange(p, p);
    });
  }
  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (sug && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault();
      pick(sug.items[0]);
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      submit();
    }
    if (e.key === 'Escape') setSug(null);
  }
  function submit() {
    const t = val.trim();
    if (!t) return;
    onSubmit(t);
    setVal('');
    setSug(null);
  }
  return (
    <div className="mi">
      <div className="mi-box">
        <Avatar user={userById[currentUser]} size={28} />
        <div className="grow" style={{ position: 'relative' }}>
          <textarea
            ref={taRef}
            value={val}
            onChange={onChange}
            onKeyDown={onKeyDown}
            placeholder={t('comment.placeholder')}
            rows={2}
          />
          {sug && (
            <div className="mi-sug">
              {sug.items.map((u, i) => (
                <button key={u.id} className={'mi-sug-item' + (i === 0 ? ' mi-sug-on' : '')} onClick={() => pick(u)}>
                  <Avatar user={u} size={22} title={false} />
                  <span className="mi-sug-name">{u.name}</span>
                  <span className="mi-sug-role">{u.role}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="row" style={{ justifyContent: 'space-between', marginTop: 8 }}>
        <span className="mi-hint">{t('comment.sendHint')}</span>
        <button className="btn btn-accent btn-sm" onClick={submit} disabled={!val.trim()}>
          {t('comment.submit')}
        </button>
      </div>
    </div>
  );
}

/** Petit warning sous un champ date quand celui-ci tombe sur un férié. */
export function DependencyWarning({
  conflicts,
  monday,
}: {
  conflicts: { predTitle: string; predDue: number; minStart: number; lagDays: number; anchorIsStart?: boolean }[];
  monday: Date;
}) {
  if (conflicts.length === 0) return null;
  const f = useFormat();
  const { t } = useTranslation('tasks');
  const fmtOffset = (off: number) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + off);
    return f.dayMonth(d);
  };
  return (
    <div
      style={{
        marginTop: 4,
        padding: '6px 10px',
        borderRadius: 6,
        border: '1px solid oklch(from oklch(0.65 0.18 25) l c h / 0.40)',
        background: 'oklch(from oklch(0.65 0.18 25) l c h / 0.10)',
        fontSize: 11.5,
        lineHeight: 1.4,
        color: 'oklch(0.78 0.18 25)',
      }}
      title={t('dep.conflictTooltip')}
    >
      <div className="row gap1" style={{ alignItems: 'center', fontWeight: 600 }}>
        <Icon name="warn" size={12} /> {t('dep.conflictTitle')}
      </div>
      {conflicts.map((c, i) => (
        <div key={i} style={{ marginTop: 2, color: 'var(--text-1)' }}>
          <strong>{c.predTitle}</strong> {t(c.anchorIsStart ? 'dep.startsOn' : 'dep.endsOn')}{' '}
          <span className="mono">{fmtOffset(c.predDue)}</span>
          {c.lagDays !== 0 && (
            <span className="mono" style={{ color: 'var(--text-3)' }}>
              {' '}{t('dep.lag', { lag: `${c.lagDays > 0 ? '+' : ''}${c.lagDays}` })}
            </span>
          )}
          {' '}{t('dep.expectedStart', { date: fmtOffset(c.minStart) })}
        </div>
      ))}
    </div>
  );
}

export function DependencyGapWarning({
  gaps,
  monday,
}: {
  gaps: { predTitle: string; predDue: number; minStart: number; lagDays: number; gapDays: number; anchorIsStart?: boolean }[];
  monday: Date;
}) {
  if (gaps.length === 0) return null;
  const f = useFormat();
  const { t } = useTranslation('tasks');
  const fmtOffset = (off: number) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + off);
    return f.dayMonth(d);
  };
  return (
    <div
      style={{
        marginTop: 4,
        padding: '6px 10px',
        borderRadius: 6,
        border: '1px solid oklch(from oklch(0.75 0.18 85) l c h / 0.45)',
        background: 'oklch(from oklch(0.75 0.18 85) l c h / 0.10)',
        fontSize: 11.5,
        lineHeight: 1.4,
        color: 'oklch(0.85 0.18 85)',
      }}
      title={t('dep.lateStartTooltip')}
    >
      <div className="row gap1" style={{ alignItems: 'center', fontWeight: 600 }}>
        <Icon name="warn" size={12} /> {t('dep.lateStartTitle')}
      </div>
      {gaps.map((g, i) => (
        <div key={i} style={{ marginTop: 2, color: 'var(--text-1)' }}>
          {t(g.anchorIsStart ? 'dep.startsAfterStart' : 'dep.startsAfter', { days: g.gapDays, title: g.predTitle })}
          {' '}<span className="mono" style={{ color: 'var(--text-3)' }}>({fmtOffset(g.predDue)})</span>.
        </div>
      ))}
    </div>
  );
}

export function HolidayWarning({ hits }: { hits: HolidayHit[] }) {
  const { t } = useTranslation('tasks');
  if (hits.length === 0) return null;
  // Groupe par nom (souvent identique entre pays voisins) → liste des pays par nom.
  const byName = new Map<string, string[]>();
  for (const h of hits) {
    const arr = byName.get(h.name) ?? [];
    arr.push(h.country);
    byName.set(h.name, arr);
  }
  const parts: string[] = [];
  for (const [name, ccs] of byName) parts.push(`${name} (${ccs.join(', ')})`);
  return (
    <div
      className="row gap1"
      style={{
        marginTop: 4,
        fontSize: 11.5,
        color: 'oklch(0.72 0.16 60)',
        alignItems: 'center',
        lineHeight: 1.35,
      }}
      title={t('dep.holidayTooltip')}
    >
      <Icon name="warn" size={12} />
      <span>{t('dep.holiday', { holidays: parts.join(' · ') })}</span>
    </div>
  );
}

export function EstimateField({
  task,
  allTasks,
  onUpdate,
}: {
  task: Task;
  allTasks: Task[];
  onUpdate: (patch: Partial<Task>) => void;
}) {
  const { t } = useTranslation('tasks');
  const { orgSettings } = useAuth();
  const hoursPerDay = orgSettings.hoursPerDay;
  // Unité d'affichage (heures ou jours). Mémorisée par utilisateur via localStorage
  // pour que le choix persiste entre les ouvertures du panneau.
  const [unit, setUnit] = useState<'h' | 'd'>(() => {
    try {
      return (localStorage.getItem('vaks.estimate.unit') as 'h' | 'd') ?? 'h';
    } catch {
      return 'h';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('vaks.estimate.unit', unit);
    } catch {
      /* ignore */
    }
  }, [unit]);

  const rollup = useMemo(() => {
    if (!task.isGroup) return null;
    let total = 0;
    let leafCount = 0;
    const stack = [task.id];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const t of allTasks) {
        if (t.parentTaskId !== cur) continue;
        if (t.isGroup) {
          stack.push(t.id);
        } else if (typeof t.estimate === 'number') {
          total += t.estimate;
          leafCount++;
        }
      }
    }
    return { total: Math.round(total * 100) / 100, leafCount };
  }, [task, allTasks]);

  const unitToggle = (
    <UnitToggle unit={unit} onChange={setUnit} hoursPerDay={hoursPerDay} />
  );

  if (task.isGroup) {
    const totalH = rollup?.total ?? 0;
    const display =
      unit === 'd'
        ? `${(Math.round((totalH / hoursPerDay) * 2) / 2).toFixed(1)}d`
        : `${totalH}h`;
    return (
      <span
        className="mono td-time-est"
        title={t('estimate.rolledUpTitle')}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
      >
        {rollup && rollup.leafCount > 0 ? (
          <>
            {display} {t('estimate.estimated')}{' '}
            <span className="td-empty" style={{ fontSize: 11 }}>
              {rollup.leafCount > 1
                ? t('estimate.rolledUpFromMany', { count: rollup.leafCount })
                : t('estimate.rolledUpFromOne', { count: rollup.leafCount })}
            </span>
          </>
        ) : (
          <span className="td-empty">{t('estimate.noEstimateNoChild')}</span>
        )}
        {unitToggle}
      </span>
    );
  }

  // Conversion : l'entité stockée est `estimate` en HEURES. En mode jours on
  // affiche la valeur divisée, et on snap à 0.5 jour. En mode heures, step=0.25.
  const stepperValue =
    task.estimate == null
      ? null
      : unit === 'd'
        ? Math.round((task.estimate / hoursPerDay) * 2) / 2
        : task.estimate;
  const stepperStep = unit === 'd' ? 0.5 : 0.25;

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <NumberStepper
        value={stepperValue}
        onChange={(v) => {
          if (v == null) return onUpdate({ estimate: null });
          // En mode jours on a déjà snap (snap=true) -> v est multiple de 0.5.
          // On reconvertit en heures pour la persistance.
          const hours = unit === 'd' ? v * hoursPerDay : v;
          onUpdate({ estimate: hours });
        }}
        step={stepperStep}
        min={0}
        snap={unit === 'd'}
        ariaLabel={unit === 'd' ? t('estimate.estimatedDays') : t('estimate.estimatedHours')}
      />
      <span className="td-empty mono" style={{ fontSize: 12 }}>
        {t('estimate.estimated')}
      </span>
      {unitToggle}
    </span>
  );
}

/** Petit toggle h / d à droite du stepper d'estimation. */
export function UnitToggle({
  unit,
  onChange,
  hoursPerDay = HOURS_PER_DAY,
}: {
  unit: 'h' | 'd';
  onChange: (u: 'h' | 'd') => void;
  hoursPerDay?: number;
}) {
  const { t } = useTranslation('tasks');
  return (
    <span
      role="group"
      aria-label={t('estimate.unit')}
      style={{
        display: 'inline-flex',
        border: '1px solid var(--border, var(--line))',
        borderRadius: 6,
        overflow: 'hidden',
        height: 22,
        fontSize: 11,
        fontFamily: 'inherit',
      }}
    >
      {(['h', 'd'] as const).map((u) => (
        <button
          key={u}
          type="button"
          onClick={() => onChange(u)}
          style={{
            background: unit === u ? 'var(--accent)' : 'transparent',
            color: unit === u ? '#fff' : 'var(--text-3)',
            border: 0,
            padding: '0 8px',
            cursor: 'pointer',
            fontWeight: 600,
            fontFamily: 'inherit',
            minWidth: 22,
          }}
          title={u === 'h' ? t('estimate.hours') : t('estimate.days', { hours: hoursPerDay })}
        >
          {u}
        </button>
      ))}
    </span>
  );
}

/* ============================================================
   Schedule overrun note.
   Computes the projected end date from `start + estimate / HOURS_PER_DAY`
   and warns if it falls after the due date. Shown only when both `start`
   and `due` are set and `estimate > 0`.
   ============================================================ */
/* ============================================================
   Group color picker. Shows the 10 preset swatches + a "clear" slot.
   The currently selected swatch is outlined with the accent and a
   check mark inside.
   ============================================================ */
export function GroupColorPicker({
  color,
  onChange,
}: {
  color: string | null;
  onChange: (hex: string | null) => void;
}) {
  const { t } = useTranslation('tasks');
  const current = color ? color.toLowerCase() : null;
  const Swatch = ({
    hex,
    title,
    children,
  }: {
    hex: string | null;
    title: string;
    children?: React.ReactNode;
  }) => {
    const selected =
      (hex === null && current === null) ||
      (hex !== null && current === hex.toLowerCase());
    return (
      <button
        type="button"
        onClick={() => onChange(hex)}
        title={title}
        aria-label={title}
        aria-pressed={selected}
        style={{
          width: 22,
          height: 22,
          borderRadius: 6,
          border: selected
            ? '2px solid var(--accent)'
            : '1px solid var(--border, var(--line))',
          background: hex ?? 'transparent',
          padding: 0,
          cursor: 'pointer',
          display: 'inline-grid',
          placeItems: 'center',
          color: '#fff',
          boxShadow: selected
            ? '0 0 0 2px oklch(from var(--accent) l c h / 0.25)'
            : 'none',
          transition: 'transform 0.12s, box-shadow 0.12s',
        }}
        onMouseEnter={(e) => {
          (e.currentTarget as HTMLButtonElement).style.transform = 'scale(1.08)';
        }}
        onMouseLeave={(e) => {
          (e.currentTarget as HTMLButtonElement).style.transform = '';
        }}
      >
        {children}
      </button>
    );
  };
  return (
    <span
      role="group"
      aria-label={t('color.groupColor')}
      style={{
        display: 'inline-flex',
        flexWrap: 'wrap',
        gap: 6,
        alignItems: 'center',
      }}
    >
      <Swatch hex={null} title={t('color.noColor')}>
        <Icon
          name="x"
          size={11}
          style={{
            color: current ? 'var(--text-3)' : 'var(--accent)',
          }}
        />
      </Swatch>
      {GROUP_COLORS.map((c) => (
        <Swatch key={c.hex} hex={c.hex} title={c.name}>
          {current === c.hex.toLowerCase() && (
            <Icon name="check" size={12} />
          )}
        </Swatch>
      ))}
    </span>
  );
}

export function ScheduleOverrunNote({ task, monday }: { task: Task; monday: Date }) {
  const { orgSettings } = useAuth();
  const { t } = useTranslation('tasks');
  if (task.start == null || task.due == null) return null;
  if (!task.estimate || task.estimate <= 0) return null;
  // Fin projetée = même calcul que le bouton "↻ Suggest due" pour rester
  // cohérent : capacité combinée des assignees × HOURS_PER_DAY, on saute
  // les week-ends, on consomme l'estimate. Avant on faisait `start +
  // ceil(estimate/8)` en JOURS CALENDAIRES, ce qui ignorait les weekends
  // et avait un off-by-one (un 5-day task démarré Lundi finissait "Samedi
  // = +1 vs Vendredi" alors que c'est en fait Vendredi).
  const projectedEndOffset = computeSuggestedDueOffset(
    task.start,
    task.estimate,
    task.assignees?.length ?? 0,
    monday,
    orgSettings.hoursPerDay,
  );
  if (projectedEndOffset <= task.due) return null;
  const projectedIso = dueOffsetToIso(projectedEndOffset, monday);
  const dueIso = dueOffsetToIso(task.due, monday);
  const overByDays = projectedEndOffset - task.due;
  return (
    <div
      className="td-over-note"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        marginTop: 6,
        fontSize: 12,
        color: 'oklch(0.7 0.18 25)',
      }}
    >
      <Icon name="warn" size={13} />
      <span>
        {t('overrun.endsPast', { end: projectedIso, due: dueIso })}{' '}
        <span className="td-empty" style={{ fontSize: 11 }}>
          {t('overrun.overByDays', { days: overByDays })}
        </span>
      </span>
    </div>
  );
}
