'use client';

import { useState, useEffect, useCallback } from 'react';
import { Navbar } from '@/components/navbar';
import { Sidebar } from '@/components/sidebar';
import { InputArea } from '@/components/input-area';
import { OutputArea } from '@/components/output-area';
import { QuickActionsPanel } from '@/components/quick-actions-panel';
import { AuthView } from '@/components/auth-view';
import { DatabaseSettingsModal } from '@/components/database-settings-modal';
import { generateSql, fetchCurrentUser, logout, UserResponse, fetchDatabaseSettings, UserDatabaseSettings } from '@/lib/api';
import { clearQueryResultsSession } from '@/lib/query-results-storage';
import {
  clearWorkspaceSession,
  loadWorkspaceSession,
  saveWorkspaceSession,
} from '@/lib/workspace-storage';
import { Database, Loader2, MessageSquare, Zap } from 'lucide-react';

type WorkspaceMode = 'quick' | 'natural';
const MODE_STORAGE_KEY = 'workspace-mode';

export default function Page() {
  const [isDark, setIsDark] = useState(true);
  const [user, setUser] = useState<UserResponse | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  
  const [isLoading, setIsLoading] = useState(false);
  const [generatedSQL, setGeneratedSQL] = useState<string | null>(null);
  const [currentPrompt, setCurrentPrompt] = useState<string | null>(null);
  const [queryHistory, setQueryHistory] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [schemaVersion, setSchemaVersion] = useState(0);
  const [sqlQueriesVersion, setSqlQueriesVersion] = useState(0);
  const [databaseSettings, setDatabaseSettings] = useState<UserDatabaseSettings | null>(null);
  const [dbSettingsVersion, setDbSettingsVersion] = useState(0);
  const [workspaceRestored, setWorkspaceRestored] = useState(false);
  const [selectedTables, setSelectedTables] = useState<string[]>([]);
  const [availableTables, setAvailableTables] = useState<string[]>([]);
  const [mode, setMode] = useState<WorkspaceMode>('quick');

  // Restore the last-used tab for this browser session.
  useEffect(() => {
    const saved = sessionStorage.getItem(MODE_STORAGE_KEY);
    if (saved === 'quick' || saved === 'natural') {
      setMode(saved);
    }
  }, []);

  const changeMode = (next: WorkspaceMode) => {
    setMode(next);
    sessionStorage.setItem(MODE_STORAGE_KEY, next);
  };

  // Check auth status on load
  useEffect(() => {
    async function checkAuth() {
      const token = localStorage.getItem('token');
      if (token) {
        try {
          const response = await fetchCurrentUser();
          setUser(response.user);
        } catch (err) {
          console.error('Failed to verify token:', err);
          localStorage.removeItem('token');
        }
      }
      setCheckingAuth(false);
    }
    checkAuth();
  }, []);

  // Fetch database settings
  useEffect(() => {
    async function fetchSettings() {
      if (!user) {
        setDatabaseSettings(null);
        return;
      }
      try {
        const response = await fetchDatabaseSettings();
        setDatabaseSettings(response.settings);
      } catch (err) {
        console.error('Failed to fetch DB settings:', err);
        setDatabaseSettings(null);
      }
    }
    fetchSettings();
  }, [user, dbSettingsVersion]);

  useEffect(() => {
    if (!user || workspaceRestored) {
      return;
    }

    const savedWorkspace = loadWorkspaceSession();
    if (savedWorkspace) {
      setGeneratedSQL(savedWorkspace.generatedSQL);
      setCurrentPrompt(savedWorkspace.currentPrompt);
      setQueryHistory(savedWorkspace.queryHistory);
      setError(savedWorkspace.error);
      // NOTE: selectedTables is intentionally NOT restored here.
      // It is restored inside handleAvailableTablesChange once the
      // sidebar has finished loading the schema, to avoid a race
      // condition where the schema fetch completes after this effect
      // and overwrites the restored selection with an empty array.
    }

    setWorkspaceRestored(true);
  }, [user, workspaceRestored]);

  useEffect(() => {
    if (!user || !workspaceRestored) {
      return;
    }

    saveWorkspaceSession({
      generatedSQL,
      currentPrompt,
      queryHistory,
      error,
      selectedTables,
    });
  }, [user, workspaceRestored, generatedSQL, currentPrompt, queryHistory, error, selectedTables]);

  const handleAuthSuccess = (authenticatedUser: UserResponse) => {
    setUser(authenticatedUser);
    clearWorkspaceSession();
    clearQueryResultsSession();
    // Reset workspace state for the new user
    setGeneratedSQL(null);
    setCurrentPrompt(null);
    setQueryHistory([]);
    setError(null);
    setSchemaVersion((v) => v + 1);
    setSqlQueriesVersion((v) => v + 1);
    setSelectedTables([]);
    setAvailableTables([]);
  };

  const handleLogout = async () => {
    try {
      await logout();
    } catch (err) {
      console.error('Logout error:', err);
    } finally {
      setUser(null);
      localStorage.removeItem('token');
      clearWorkspaceSession();
      clearQueryResultsSession();
      setSelectedTables([]);
      setAvailableTables([]);
    }
  };

  const handleAvailableTablesChange = useCallback((names: string[]) => {
    setAvailableTables(names);
    setSelectedTables((prev) => {
      // If there's a saved selection in sessionStorage, use it (filtered to
      // only tables that actually exist in the current schema). This handles
      // the Back-navigation case where the sidebar's async schema fetch
      // completes after the restore effect has already run.
      const saved = loadWorkspaceSession();
      if (saved?.selectedTables && saved.selectedTables.length > 0) {
        const restored = saved.selectedTables.filter((name) => names.includes(name));
        if (restored.length > 0) return restored;
      }
      // Otherwise keep whatever was already selected (filtered to valid tables),
      // defaulting to empty so tables start unticked.
      return prev.filter((name) => names.includes(name));
    });
  }, []);

  const handleGenerateSQL = async (prompt: string) => {
    setIsLoading(true);
    setError(null);
    setGeneratedSQL(null);
    setCurrentPrompt(prompt);

    try {
      const result = await generateSql(prompt, selectedTables);
      setGeneratedSQL(result.sql);
      setQueryHistory((prev) => [prompt, ...prev.slice(0, 2)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate SQL.');
    } finally {
      setIsLoading(false);
    }
  };

  // Hand a quick action's SQL to Natural Language mode so it can be refined with AI.
  const handleRefineQuickActionSql = (sql: string, label: string) => {
    setError(null);
    setCurrentPrompt(`Quick action: ${label}`);
    setGeneratedSQL(sql);
    changeMode('natural');
  };

  // 1. Loading Authentication Screen
  if (checkingAuth) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-slate-950 text-slate-100">
        <div className="flex flex-col items-center gap-4">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-600 p-2.5 text-white shadow-md animate-pulse">
            <Database className="h-6 w-6" />
          </div>
          <div className="flex items-center gap-2 text-sm text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-emerald-500" />
            <span>Loading workspace...</span>
          </div>
        </div>
      </div>
    );
  }

  // 2. Unauthenticated Login/Register Screen
  if (!user) {
    return <AuthView onAuthSuccess={handleAuthSuccess} />;
  }

  // 3. Authenticated Main Dashboard
  return (
    <div className={isDark ? 'dark' : ''}>
      <div className="flex h-screen flex-col overflow-hidden bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-50">
        <Navbar 
          isDark={isDark} 
          onThemeToggle={() => setIsDark(!isDark)} 
          user={user}
          onLogout={handleLogout}
          onSettingsClick={() => setIsSettingsModalOpen(true)}
        />
        <div className="flex flex-1 overflow-hidden">
          <Sidebar
            schemaVersion={schemaVersion}
            onSchemaSaved={() => setSchemaVersion((v) => v + 1)}
            sqlQueriesVersion={sqlQueriesVersion}
            selectedTables={selectedTables}
            onSelectedTablesChange={setSelectedTables}
            onAvailableTablesChange={handleAvailableTablesChange}
          />
          <main className="flex flex-1 flex-col overflow-hidden">
            <div
              role="tablist"
              aria-label="Query mode"
              className="flex items-center gap-1 border-b border-slate-200 bg-white px-6 dark:border-slate-800 dark:bg-slate-900"
            >
              {([
                { id: 'quick', label: 'Quick Actions', Icon: Zap },
                { id: 'natural', label: 'Natural Language', Icon: MessageSquare },
              ] as const).map(({ id, label, Icon }) => {
                const active = mode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => changeMode(id)}
                    className={`-mb-px flex items-center gap-2 border-b-2 px-4 py-3 text-sm font-medium transition-colors ${
                      active
                        ? 'border-primary-600 text-primary-700 dark:border-primary-400 dark:text-primary-300'
                        : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {label}
                  </button>
                );
              })}
            </div>
            {/* Both modes stay mounted so switching tabs keeps their state. */}
            <div className={mode === 'quick' ? 'flex flex-1 flex-col overflow-hidden' : 'hidden'}>
              <QuickActionsPanel
                schemaVersion={schemaVersion}
                databaseSettings={databaseSettings}
                onOpenDatabaseSettings={() => setIsSettingsModalOpen(true)}
                onRefineSql={handleRefineQuickActionSql}
              />
            </div>
            <div className={mode === 'natural' ? 'flex flex-1 flex-col overflow-hidden' : 'hidden'}>
              <InputArea
                onGenerateSQL={handleGenerateSQL}
                isLoading={isLoading}
                restoredPrompt={workspaceRestored ? currentPrompt : undefined}
                selectedTableCount={selectedTables.length}
                availableTableCount={availableTables.length}
              />
              <OutputArea
                generatedSQL={generatedSQL}
                isLoading={isLoading}
                queryHistory={queryHistory}
                error={error}
                currentPrompt={currentPrompt}
                onSqlQuerySaved={() => setSqlQueriesVersion((v) => v + 1)}
                databaseSettings={databaseSettings}
                onOpenDatabaseSettings={() => setIsSettingsModalOpen(true)}
                onSqlRefined={(newSql) => setGeneratedSQL(newSql)}
                selectedTables={selectedTables}
              />
            </div>
          </main>
        </div>
        <DatabaseSettingsModal 
          isOpen={isSettingsModalOpen} 
          onClose={() => {
            setIsSettingsModalOpen(false);
            setDbSettingsVersion((v) => v + 1);
          }}
        />
      </div>
    </div>
  );
}
