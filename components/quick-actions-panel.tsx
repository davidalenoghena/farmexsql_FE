'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Contact,
  Copy,
  Download,
  ExternalLink,
  Hash,
  Loader2,
  MessageSquare,
  Play,
  RotateCcw,
  Users,
  Zap,
  type LucideIcon,
} from 'lucide-react';

import {
  exportQuickActionCsv,
  fetchQuickActions,
  runQuickAction,
  type QuickActionDefinition,
  type QuickActionInput,
  type QuickActionRunResponse,
  type UserDatabaseSettings,
} from '@/lib/api';
import { saveQueryResultsSession } from '@/lib/query-results-storage';

const STORAGE_KEY = 'quick-actions-session';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ICONS: Record<string, LucideIcon> = {
  hash: Hash,
  users: Users,
  contact: Contact,
};

type FormValues = Record<string, unknown>;

interface StoredSession {
  selectedKey: string | null;
  values: Record<string, FormValues>;
}

interface RunResult {
  action: QuickActionDefinition;
  params: Record<string, unknown>;
  response: QuickActionRunResponse;
}

interface QuickActionsPanelProps {
  schemaVersion: number;
  databaseSettings: UserDatabaseSettings | null;
  onOpenDatabaseSettings: () => void;
  /** Hand the generated SQL to Natural Language mode for AI refinement. */
  onRefineSql: (sql: string, label: string) => void;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function loadSession(): StoredSession {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as StoredSession;
  } catch {
    // ignore corrupt session data
  }
  return { selectedKey: null, values: {} };
}

function parseEmails(text: string): { valid: string[]; invalid: string[] } {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];

  for (const token of text.split(/[\s,;]+/)) {
    const email = token.trim().replace(/^<|>$/g, '');
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (EMAIL_PATTERN.test(email) ? valid : invalid).push(email);
  }

  return { valid, invalid };
}

function columnOptions(input: Extract<QuickActionInput, { type: 'columns' }>, values: FormValues): string[] {
  if (input.options_by) {
    const map = input.options as Record<string, string[]>;
    return map[String(values[input.options_by] ?? '')] ?? [];
  }
  return input.options as string[];
}

function columnDefaults(input: Extract<QuickActionInput, { type: 'columns' }>, values: FormValues): string[] {
  if (input.options_by) {
    const map = (input.default ?? {}) as Record<string, string[]>;
    return map[String(values[input.options_by] ?? '')] ?? [];
  }
  return (input.default as string[] | undefined) ?? [];
}

function initialValues(action: QuickActionDefinition): FormValues {
  const values: FormValues = {};

  // Selects first, so keyed column defaults can depend on them.
  for (const input of action.inputs) {
    if (input.type === 'select') values[input.name] = input.default ?? input.options[0]?.value ?? '';
  }
  for (const input of action.inputs) {
    switch (input.type) {
      case 'emails':
      case 'date':
        values[input.name] = '';
        break;
      case 'checkbox':
        values[input.name] = input.default ?? false;
        break;
      case 'multiselect':
        values[input.name] = input.default ?? [];
        break;
      case 'columns':
        values[input.name] = columnDefaults(input, values);
        break;
    }
  }

  return values;
}

function isVisible(input: QuickActionInput, values: FormValues): boolean {
  if (!input.visible_when) return true;
  return Object.entries(input.visible_when).every(([name, allowed]) =>
    allowed.includes(String(values[name] ?? '')),
  );
}

function buildParams(
  action: QuickActionDefinition,
  values: FormValues,
): { params: Record<string, unknown>; error: string | null } {
  const params: Record<string, unknown> = {};

  for (const input of action.inputs) {
    if (!isVisible(input, values)) continue;
    const value = values[input.name];

    switch (input.type) {
      case 'emails': {
        const { valid, invalid } = parseEmails(String(value ?? ''));
        if (invalid.length > 0) {
          return { params, error: `${input.label}: ${invalid.length} invalid email(s) — ${invalid.slice(0, 3).join(', ')}${invalid.length > 3 ? '…' : ''}` };
        }
        if (input.required && valid.length === 0) {
          return { params, error: `${input.label}: enter at least one email.` };
        }
        if (valid.length > 0) params[input.name] = valid;
        break;
      }
      case 'date':
        if (value) params[input.name] = value;
        break;
      case 'checkbox':
        params[input.name] = Boolean(value);
        break;
      case 'select':
        params[input.name] = value;
        break;
      case 'multiselect': {
        const picked = new Set((value as string[] | undefined) ?? []);
        const ordered = input.options.map((o) => o.value).filter((v) => picked.has(v));
        if (input.required && ordered.length === 0) {
          return { params, error: `${input.label}: select at least one option.` };
        }
        if (ordered.length > 0) params[input.name] = ordered;
        break;
      }
      case 'columns': {
        const selected = new Set((value as string[] | undefined) ?? []);
        const ordered = columnOptions(input, values).filter((c) => selected.has(c));
        if (input.required && ordered.length === 0) {
          return { params, error: `${input.label}: select at least one field.` };
        }
        params[input.name] = ordered;
        break;
      }
    }
  }

  const from = params.date_from as string | undefined;
  const to = params.date_to as string | undefined;
  if (from && to && to < from) {
    return { params, error: 'The "to" date must be on or after the "from" date.' };
  }

  return { params, error: null };
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.URL.revokeObjectURL(url);
}

const inputClass =
  'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder-slate-400 transition-colors focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-50 dark:placeholder-slate-600';

const secondaryButton =
  'flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition-all hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700';

const primaryButton =
  'flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-semibold text-white transition-all hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50';

// ── component ────────────────────────────────────────────────────────────────

export function QuickActionsPanel({
  schemaVersion,
  databaseSettings,
  onOpenDatabaseSettings,
  onRefineSql,
}: QuickActionsPanelProps) {
  const router = useRouter();

  const [actions, setActions] = useState<QuickActionDefinition[]>([]);
  const [schemaImported, setSchemaImported] = useState(true);
  const [exportLimit, setExportLimit] = useState(10000);
  const [isLoadingActions, setIsLoadingActions] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [allValues, setAllValues] = useState<Record<string, FormValues>>({});
  const [sessionLoaded, setSessionLoaded] = useState(false);

  const [formError, setFormError] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [showSql, setShowSql] = useState(false);
  const [copied, setCopied] = useState(false);
  const [isNavigating, setIsNavigating] = useState(false);

  // Load action definitions (columns depend on the imported schema).
  useEffect(() => {
    let cancelled = false;
    setIsLoadingActions(true);
    setLoadError(null);

    fetchQuickActions()
      .then((data) => {
        if (cancelled) return;
        setActions(data.actions);
        setSchemaImported(data.schema_imported);
        setExportLimit(data.export_limit);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Failed to load quick actions.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingActions(false);
      });

    return () => {
      cancelled = true;
    };
  }, [schemaVersion]);

  // Restore the last selection and form values once definitions are loaded.
  useEffect(() => {
    if (actions.length === 0) return;

    const stored = sessionLoaded ? null : loadSession();
    setSessionLoaded(true);

    setAllValues((prev) => {
      const source = stored ? stored.values : prev;
      const next: Record<string, FormValues> = {};
      for (const action of actions) {
        next[action.key] = { ...initialValues(action), ...(source[action.key] ?? {}) };
      }
      return next;
    });
    setSelectedKey((prev) => {
      const wanted = stored ? stored.selectedKey : prev;
      return actions.some((a) => a.key === wanted) ? wanted : actions[0].key;
    });
  }, [actions]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!sessionLoaded) return;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ selectedKey, values: allValues }));
  }, [sessionLoaded, selectedKey, allValues]);

  const selected = useMemo(
    () => actions.find((a) => a.key === selectedKey) ?? null,
    [actions, selectedKey],
  );
  const values = selected ? allValues[selected.key] ?? {} : {};

  const setValue = useCallback(
    (name: string, value: unknown) => {
      if (!selected) return;
      setFormError(null);
      setAllValues((prev) => {
        const current = { ...(prev[selected.key] ?? {}), [name]: value };
        // Reset column pickers whose options depend on this input.
        for (const input of selected.inputs) {
          if (input.type === 'columns' && input.options_by === name) {
            current[input.name] = columnDefaults(input, current);
          }
        }
        return { ...prev, [selected.key]: current };
      });
    },
    [selected],
  );

  const resetForm = () => {
    if (!selected) return;
    setFormError(null);
    setAllValues((prev) => ({ ...prev, [selected.key]: initialValues(selected) }));
  };

  const prepare = (): Record<string, unknown> | null => {
    if (!selected) return null;
    if (!databaseSettings) {
      onOpenDatabaseSettings();
      return null;
    }
    const { params, error } = buildParams(selected, values);
    if (error) {
      setFormError(error);
      return null;
    }
    setFormError(null);
    return params;
  };

  const handleRun = async () => {
    if (!selected || isRunning) return;
    const params = prepare();
    if (!params) return;

    setIsRunning(true);
    setResult(null);
    try {
      const response = await runQuickAction(selected.key, params);
      setResult({ action: selected, params, response });
      setShowSql(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to run the quick action.');
    } finally {
      setIsRunning(false);
    }
  };

  const exportCsv = async (action: QuickActionDefinition, params: Record<string, unknown>) => {
    setIsExporting(true);
    setFormError(null);
    try {
      const blob = await exportQuickActionCsv(action.key, params);
      const stamp = new Date().toISOString().slice(0, 10);
      downloadBlob(blob, `${action.key.replace(/_/g, '-')}-${stamp}.csv`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to download the CSV.');
    } finally {
      setIsExporting(false);
    }
  };

  const handleDownload = async () => {
    if (!selected || isExporting) return;
    const params = prepare();
    if (params) await exportCsv(selected, params);
  };

  const handleOpenEditor = () => {
    if (!result) return;
    const { response } = result;
    saveQueryResultsSession({
      sql: response.sql,
      columns: response.columns,
      rows: response.rows,
      row_count: response.row_count,
      preview_limit: response.preview_limit,
      quickAction: { action: result.action.key, params: result.params },
    });
    setIsNavigating(true);
    router.push('/dashboard/query-results');
  };

  const handleCopySql = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(result.response.sql);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // ── render helpers ─────────────────────────────────────────────────────────

  const renderInput = (input: QuickActionInput) => {
    const value = values[input.name];
    const label = (
      <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-300">
        {input.label}
        {input.required && <span className="ml-0.5 text-red-500">*</span>}
      </label>
    );

    switch (input.type) {
      case 'emails': {
        const text = String(value ?? '');
        const { valid, invalid } = parseEmails(text);
        return (
          <div key={input.name} className="md:col-span-2">
            {label}
            <textarea
              value={text}
              onChange={(e) => setValue(input.name, e.target.value)}
              rows={4}
              placeholder="agent1@example.com, agent2@example.com"
              className={`${inputClass} font-mono`}
            />
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {text.trim()
                ? <>
                    {valid.length} email{valid.length === 1 ? '' : 's'}
                    {invalid.length > 0 && (
                      <span className="text-red-600 dark:text-red-400"> · {invalid.length} invalid: {invalid.slice(0, 3).join(', ')}{invalid.length > 3 ? '…' : ''}</span>
                    )}
                  </>
                : input.help}
            </p>
          </div>
        );
      }

      case 'date':
        return (
          <div key={input.name}>
            {label}
            <input
              type="date"
              value={String(value ?? '')}
              onChange={(e) => setValue(input.name, e.target.value)}
              className={`${inputClass} dark:[color-scheme:dark]`}
            />
          </div>
        );

      case 'select':
        return (
          <div key={input.name}>
            {label}
            <select
              value={String(value ?? '')}
              onChange={(e) => setValue(input.name, e.target.value)}
              className={inputClass}
            >
              {input.options.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </div>
        );

      case 'checkbox':
        return (
          <label key={input.name} className="flex cursor-pointer items-start gap-2 text-sm text-slate-700 md:col-span-2 dark:text-slate-300">
            <input
              type="checkbox"
              checked={Boolean(value)}
              onChange={(e) => setValue(input.name, e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-primary-600"
            />
            {input.label}
          </label>
        );

      case 'multiselect': {
        const picked = new Set((value as string[] | undefined) ?? []);
        const all = input.options.map((o) => o.value);
        const toggle = (option: string) => {
          const next = new Set(picked);
          if (next.has(option)) next.delete(option);
          else next.add(option);
          setValue(input.name, all.filter((v) => next.has(v)));
        };
        return (
          <div key={input.name} className="md:col-span-2">
            <div className="mb-1.5 flex items-center justify-between">
              {label}
              <div className="flex gap-3 text-xs">
                <button type="button" onClick={() => setValue(input.name, [...all])} className="text-primary-600 hover:underline dark:text-primary-400">All</button>
                <button type="button" onClick={() => setValue(input.name, [])} className="text-primary-600 hover:underline dark:text-primary-400">Clear</button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {input.options.map((option) => {
                const on = picked.has(option.value);
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => toggle(option.value)}
                    aria-pressed={on}
                    className={`rounded-full border px-3 py-1 text-xs transition-colors ${
                      on
                        ? 'border-primary-500 bg-primary-600 text-white'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800'
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {picked.size === 0 ? input.help : `${picked.size} of ${all.length} selected`}
            </p>
          </div>
        );
      }

      case 'columns': {
        const options = columnOptions(input, values);
        const picked = new Set((value as string[] | undefined) ?? []);
        const toggle = (column: string) => {
          const next = new Set(picked);
          if (next.has(column)) next.delete(column);
          else next.add(column);
          setValue(input.name, options.filter((c) => next.has(c)));
        };
        return (
          <div key={input.name} className="md:col-span-2">
            <div className="mb-1.5 flex items-center justify-between">
              {label}
              <div className="flex gap-3 text-xs">
                <button type="button" onClick={() => setValue(input.name, [...options])} className="text-primary-600 hover:underline dark:text-primary-400">All</button>
                <button type="button" onClick={() => setValue(input.name, [])} className="text-primary-600 hover:underline dark:text-primary-400">None</button>
                <button type="button" onClick={() => setValue(input.name, columnDefaults(input, values))} className="text-primary-600 hover:underline dark:text-primary-400">Default</button>
              </div>
            </div>
            {options.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">No columns available.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {options.map((column) => {
                  const on = picked.has(column);
                  return (
                    <button
                      key={column}
                      type="button"
                      onClick={() => toggle(column)}
                      aria-pressed={on}
                      className={`rounded-full border px-3 py-1 font-mono text-xs transition-colors ${
                        on
                          ? 'border-primary-500 bg-primary-600 text-white'
                          : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800'
                      }`}
                    >
                      {column}
                    </button>
                  );
                })}
              </div>
            )}
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{picked.size} of {options.length} selected</p>
          </div>
        );
      }
    }
  };

  // ── render ─────────────────────────────────────────────────────────────────

  if (isLoadingActions && actions.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 bg-slate-50 text-sm text-slate-500 dark:bg-slate-950 dark:text-slate-400">
        <Loader2 className="h-4 w-4 animate-spin text-primary-500" />
        Loading quick actions…
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex-1 bg-slate-50 p-6 dark:bg-slate-950">
        <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">{loadError}</p>
      </div>
    );
  }

  const busy = isRunning || isExporting;

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 p-6 dark:bg-slate-950">
      <div className="mx-auto flex max-w-5xl flex-col gap-5">
        {/* Action picker */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {actions.map((action) => {
            const Icon = ICONS[action.icon ?? ''] ?? Zap;
            const active = action.key === selectedKey;
            return (
              <button
                key={action.key}
                type="button"
                onClick={() => { setSelectedKey(action.key); setFormError(null); }}
                className={`flex items-start gap-3 rounded-lg border p-4 text-left transition-all ${
                  active
                    ? 'border-primary-500 bg-white ring-1 ring-primary-500 dark:bg-slate-900'
                    : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
                }`}
              >
                <span className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg ${active ? 'bg-primary-600 text-white' : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'}`}>
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-slate-900 dark:text-white">{action.label}</span>
                  <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">{action.description}</span>
                </span>
              </button>
            );
          })}
        </div>

        {/* Form */}
        {selected && (
          <div className="rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{selected.label}</h2>
              <button type="button" onClick={resetForm} className="flex items-center gap-1 text-xs text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200">
                <RotateCcw className="h-3 w-3" /> Reset
              </button>
            </div>

            <div className="flex flex-col gap-4 p-5">
              {(!schemaImported || selected.warnings.length > 0) && (
                <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                  <ul className="flex flex-col gap-1">
                    {!schemaImported && <li>No schema imported yet, so default column names are offered. Import your schema to pick from real columns.</li>}
                    {selected.warnings.map((w) => <li key={w}>{w}</li>)}
                  </ul>
                </div>
              )}

              <div className="grid gap-4 md:grid-cols-2">
                {selected.inputs.filter((input) => isVisible(input, values)).map(renderInput)}
              </div>

              {formError && (
                <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">{formError}</p>
              )}

              <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4 dark:border-slate-800">
                <button type="button" onClick={handleRun} disabled={busy} className={primaryButton}>
                  {isRunning ? <><Loader2 className="h-4 w-4 animate-spin" />Running…</> : <><Play className="h-4 w-4" />View Data</>}
                </button>
                <button type="button" onClick={handleDownload} disabled={busy} className={secondaryButton}>
                  {isExporting ? <><Loader2 className="h-4 w-4 animate-spin" />Preparing CSV…</> : <><Download className="h-4 w-4" />Download CSV</>}
                </button>
                <span className="text-xs text-slate-500 dark:text-slate-400">CSV downloads include up to {exportLimit.toLocaleString()} rows.</span>
              </div>
            </div>
          </div>
        )}

        {/* Results */}
        {result && (
          <div className="flex flex-col rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3 dark:border-slate-800">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">{result.action.label} — results</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {result.response.row_count === 0
                    ? 'No rows matched.'
                    : result.response.row_count >= result.response.preview_limit
                      ? `Showing the first ${result.response.preview_limit} rows. Download CSV or open in the editor for more.`
                      : `${result.response.row_count} row${result.response.row_count === 1 ? '' : 's'}`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={handleOpenEditor} disabled={result.response.row_count === 0} className={secondaryButton}>
                  <ExternalLink className="h-4 w-4" />Open in editor
                </button>
                <button type="button" onClick={() => exportCsv(result.action, result.params)} disabled={isExporting} className={primaryButton}>
                  {isExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}Download CSV
                </button>
              </div>
            </div>

            {result.response.row_count > 0 && (
              <div className="max-h-[28rem] overflow-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead className="sticky top-0 bg-slate-50 dark:bg-slate-950">
                    <tr>
                      {result.response.columns.map((column) => (
                        <th key={column} className="whitespace-nowrap border-b border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 dark:border-slate-800 dark:text-slate-300">{column}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.response.rows.map((row, i) => (
                      <tr key={i} className="odd:bg-white even:bg-slate-50/60 dark:odd:bg-slate-900 dark:even:bg-slate-950/40">
                        {result.response.columns.map((column) => (
                          <td key={column} className="whitespace-nowrap border-b border-slate-100 px-4 py-2 text-slate-700 dark:border-slate-800 dark:text-slate-300">
                            {formatCell(row[column]) || <span className="text-slate-300 dark:text-slate-600">—</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* SQL used */}
            <div className="border-t border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between px-5 py-2">
                <button type="button" onClick={() => setShowSql((s) => !s)} className="flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200">
                  {showSql ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  {showSql ? 'Hide SQL' : 'Show SQL'}
                </button>
                <div className="flex items-center gap-3 text-xs">
                  <button type="button" onClick={handleCopySql} className="flex items-center gap-1 text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200">
                    {copied ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? 'Copied' : 'Copy SQL'}
                  </button>
                  <button type="button" onClick={() => onRefineSql(result.response.sql, result.action.label)} className="flex items-center gap-1 text-primary-600 hover:underline dark:text-primary-400">
                    <MessageSquare className="h-3.5 w-3.5" />Refine with AI
                  </button>
                </div>
              </div>
              {showSql && (
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words bg-slate-950 px-5 py-4 font-mono text-xs leading-5 text-slate-100">{result.response.sql}</pre>
              )}
            </div>
          </div>
        )}
      </div>

      {isNavigating && (
        <div className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-4 bg-slate-950/80 backdrop-blur-sm">
          <Loader2 className="h-10 w-10 animate-spin text-primary-400" />
          <p className="text-sm font-medium text-slate-300">Loading query results…</p>
        </div>
      )}
    </div>
  );
}
