import { X } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { ColabDeckProvider, useColabDeck } from './api/ColabDeckContext';
import { AccountsModal } from './components/AccountsModal';
import { DriveConsentModal } from './components/DriveConsentModal';
import { FileManagerDock } from './components/FileManagerDock';
import { LaunchModal } from './components/LaunchModal';
import { LedgerModal } from './components/LedgerModal';
import { MonitorSidebar } from './components/MonitorSidebar';
import { TerminalWorkspace } from './components/TerminalWorkspace';
import { ProjectsPanel } from './components/ProjectsPanel';
import { TopToolbar } from './components/TopToolbar';

const Workbench: React.FC = () => {
  const { toasts, dismissToast } = useColabDeck();

  const [showSidebar, setShowSidebar] = useState(true);
  const [showFiles, setShowFiles] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(330);
  const [filesHeight, setFilesHeight] = useState(270);
  const [dragging, setDragging] = useState<'col' | 'row' | null>(null);

  const [accountsOpen, setAccountsOpen] = useState(false);
  const [driveSetupTargetAccountId, setDriveSetupTargetAccountId] = useState<
    string | null | undefined
  >(undefined);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [launchOpen, setLaunchOpen] = useState(false);

  const openDriveSetup = (accountId: string | null = null) => {
    setDriveSetupTargetAccountId(accountId);
    setAccountsOpen(true);
  };

  useEffect(() => {
    if (!dragging) return;

    const onMouseMove = (e: MouseEvent) => {
      if (dragging === 'col') {
        const next = Math.max(260, Math.min(520, e.clientX));
        setSidebarWidth(next);
      } else if (dragging === 'row') {
        const next = Math.max(160, Math.min(window.innerHeight - 180, window.innerHeight - e.clientY));
        setFilesHeight(next);
      }
    };

    const onMouseUp = () => {
      setDragging(null);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [dragging]);

  return (
    <div
      className={`flex h-screen w-screen flex-col overflow-hidden bg-[#f3f5f8] text-slate-900 ${
        dragging ? 'select-none' : ''
      }`}
    >
      <TopToolbar
        showSidebar={showSidebar}
        onToggleSidebar={() => setShowSidebar((v) => !v)}
        showFiles={showFiles}
        onToggleFiles={() => setShowFiles((v) => !v)}
        onOpenAccounts={() => setAccountsOpen(true)}
        onOpenLedger={() => setLedgerOpen(true)}
        onOpenProjects={() => setProjectsOpen(true)}
        onOpenLaunch={() => setLaunchOpen(true)}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Monitor Sidebar */}
        {showSidebar && (
          <>
            <div style={{ width: sidebarWidth }} className="h-full shrink-0 overflow-hidden">
              <MonitorSidebar />
            </div>
            <div
              onMouseDown={() => setDragging('col')}
              className="w-1 shrink-0 cursor-col-resize bg-[#d8dee9] transition-colors hover:bg-blue-500"
            />
          </>
        )}

        {/* Right Main Column: Terminal + File Manager */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-hidden">
            <TerminalWorkspace />
          </div>

          {showFiles && (
            <>
              <div
                onMouseDown={() => setDragging('row')}
                className="h-1 shrink-0 cursor-row-resize bg-[#d8dee9] transition-colors hover:bg-blue-500"
              />
              <div style={{ height: filesHeight }} className="w-full shrink-0 overflow-hidden">
                <FileManagerDock onOpenDriveSetup={openDriveSetup} />
              </div>
            </>
          )}
        </div>
      </div>

      {/* Pointer capture overlay while resizing splitters over xterm */}
      {dragging && (
        <div
          className={`fixed inset-0 z-40 ${
            dragging === 'col' ? 'cursor-col-resize' : 'cursor-row-resize'
          }`}
        />
      )}

      <AccountsModal
        open={accountsOpen}
        onClose={() => setAccountsOpen(false)}
        initialDriveTargetAccountId={driveSetupTargetAccountId}
        onConsumeDriveTarget={() => setDriveSetupTargetAccountId(undefined)}
      />
      <LedgerModal open={ledgerOpen} onClose={() => setLedgerOpen(false)} />
      <LaunchModal open={launchOpen} onClose={() => setLaunchOpen(false)} />
      <ProjectsPanel open={projectsOpen} onClose={() => setProjectsOpen(false)} />
      <DriveConsentModal onOpenDriveSetup={openDriveSetup} />

      {/* Toast Stack */}
      <div className="fixed bottom-4 right-4 z-50 space-y-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`flex items-center gap-2.5 rounded border px-3.5 py-2.5 text-sm shadow-lg ${
              t.kind === 'error'
                ? 'border-rose-300 bg-rose-50 text-rose-900'
                : t.kind === 'warning'
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : t.kind === 'success'
                    ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                    : 'border-slate-300 bg-white text-slate-900'
            }`}
          >
            <span>{t.text}</span>
            <button type="button" onClick={() => dismissToast(t.id)}>
              <X className="h-4 w-4 opacity-70 hover:opacity-100" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};

export const App: React.FC = () => (
  <ColabDeckProvider>
    <Workbench />
  </ColabDeckProvider>
);

export default App;
