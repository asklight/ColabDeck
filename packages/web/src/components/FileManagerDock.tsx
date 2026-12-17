import type { DriveChannel, DriveEntry, TransferTask } from '@colab-deck/shared';
import {
  ArrowUp,
  Copy,
  Download,
  Edit3,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  HardDrive,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiClientError, type FilePreviewResponse } from '../api/client';
import { useColabDeck } from '../api/ColabDeckContext';

interface UploadItem {
  file: File;
  relativePath: string;
}

type RootMode = 'workspace' | 'ssd' | 'drive';

const ROOT_PATHS: Record<RootMode, string> = {
  workspace: '/content/workspace',
  ssd: '/content',
  drive: '/content/drive/MyDrive',
};

const DELETE_TOMBSTONE_TTL_MS = 10_000;
const DIR_CACHE_MAX_ENTRIES = 80;
const PRELOAD_FRESH_MS = 5_000;

function channelForRoot(mode: RootMode): DriveChannel {
  return mode === 'drive' ? 'runtime_drive' : 'runtime_ssd';
}

function normalizeEntryPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed.length > 1) {
    return trimmed.replace(/\/+$/, '');
  }
  return trimmed || '/';
}

function makeDirCacheKey(runtimeId: string, channel: DriveChannel, dirPath: string): string {
  return `${runtimeId}:${channel}:${normalizeEntryPath(dirPath)}`;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

interface DirCacheEntry {
  entries: DriveEntry[];
  updatedAt: number;
}

interface DeleteTombstone {
  runtimeId: string;
  dirPath: string;
  path: string;
  expiresAt: number;
}

interface ConfirmDeleteState {
  entries: DriveEntry[];
  top: number;
  left: number;
  placement: 'top' | 'bottom';
}

interface ContextMenuState {
  kind: 'item' | 'blank';
  x: number;
  y: number;
  targetEntry?: DriveEntry;
}

function triggerDownload(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function getUniqueNewFolderName(entries: DriveEntry[]): string {
  const existing = new Set(entries.map((entry) => entry.name));
  if (!existing.has('新建文件夹')) {
    return '新建文件夹';
  }
  let idx = 2;
  while (existing.has(`新建文件夹 (${idx})`)) {
    idx += 1;
  }
  return `新建文件夹 (${idx})`;
}

interface WebkitFileEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: DOMException) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: WebkitFileEntryLike[]) => void,
      error?: (err: DOMException) => void,
    ) => void;
  };
}

function formatBytes(bytes: number, zeroLabel = '--'): string {
  if (bytes === 0) return zeroLabel;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '';
  return `${formatBytes(bytesPerSec, '0 B')}/s`;
}

function isTransferActive(status: TransferTask['status']): boolean {
  return (
    status === 'queued' ||
    status === 'packing' ||
    status === 'uploading' ||
    status === 'extracting'
  );
}

async function readAllDirectoryEntries(
  reader: NonNullable<WebkitFileEntryLike['createReader']> extends () => infer R ? R : never,
): Promise<WebkitFileEntryLike[]> {
  const all: WebkitFileEntryLike[] = [];
  while (true) {
    const batch = await new Promise<WebkitFileEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) {
      break;
    }
    all.push(...batch);
  }
  return all;
}

async function collectEntryFiles(
  entry: WebkitFileEntryLike,
  prefix: string,
  out: UploadItem[],
): Promise<void> {
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    out.push({ file, relativePath: relPath });
    return;
  }
  if (entry.isDirectory && entry.createReader) {
    const children = await readAllDirectoryEntries(entry.createReader());
    for (const child of children) {
      await collectEntryFiles(child, relPath, out);
    }
  }
}

async function extractDroppedItems(
  dataTransfer: DataTransfer,
): Promise<{ items: UploadItem[]; bundleName?: string }> {
  const fallbackFiles = Array.from(dataTransfer.files ?? []);
  const rawItems = Array.from(dataTransfer.items ?? []);
  const entries: WebkitFileEntryLike[] = [];

  for (const item of rawItems) {
    const maybeGetEntry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => WebkitFileEntryLike | null }
    ).webkitGetAsEntry;
    if (typeof maybeGetEntry === 'function') {
      const entry = maybeGetEntry.call(item);
      if (entry) {
        entries.push(entry);
      }
    }
  }

  if (entries.length === 0) {
    return {
      items: fallbackFiles.map((file) => ({ file, relativePath: file.name })),
    };
  }

  const collected: UploadItem[] = [];
  for (const entry of entries) {
    await collectEntryFiles(entry, '', collected);
  }

  const singleTopDir = entries.length === 1 && entries[0].isDirectory ? entries[0].name : undefined;
  const bundleName = singleTopDir
    ? `${singleTopDir} (${collected.length} 个文件)`
    : undefined;

  return { items: collected, bundleName };
}

function phaseLabel(task: TransferTask): string {
  switch (task.status) {
    case 'queued':
      return '排队中';
    case 'packing':
      return '打包中';
    case 'uploading':
      return `上传中 ${task.chunksCompleted}/${Math.max(1, task.chunksTotal)}`;
    case 'extracting':
      return '解压中';
    case 'completed':
      return '已完成';
    case 'cancelled':
      return '已取消';
    case 'failed':
      return '失败';
  }
}

export const FileManagerDock: React.FC<{
  onOpenDriveSetup?: (accountId?: string | null) => void;
}> = ({ onOpenDriveSetup }) => {
  const {
    selectedRuntime,
    setPendingDriveAuth,
    pushToast,
    transfers,
    dismissTransfer,
    clearCompletedTransfers,
  } = useColabDeck();

  const [rootMode, setRootMode] = useState<RootMode>('ssd');
  const [currentPath, setCurrentPath] = useState('/content');
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<DriveEntry[]>([]);
  const [preview, setPreview] = useState<FilePreviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [selectionAnchorPath, setSelectionAnchorPath] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [renamingEntry, setRenamingEntry] = useState<DriveEntry | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingSubmitting, setRenamingSubmitting] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderDraft, setNewFolderDraft] = useState('');
  const [creatingFolderSubmitting, setCreatingFolderSubmitting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ConfirmDeleteState | null>(null);
  const [deleting, setDeleting] = useState(false);

  const selectedRuntimeId = selectedRuntime?.id ?? null;
  const driveMounted = Boolean(selectedRuntime?.driveMounted);
  const channel: DriveChannel = channelForRoot(rootMode);
  const driveUnmounted =
    (rootMode === 'drive' || rootMode === 'workspace') && (!selectedRuntimeId || !driveMounted);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const seenCompletedRef = useRef<Set<string>>(new Set());
  const manualNavRef = useRef(false);
  const prevRuntimeIdRef = useRef<string | null>(null);
  const prevMountedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const foregroundLoadSeqRef = useRef(0);
  const recentlyDeletedRef = useRef<Map<string, DeleteTombstone>>(new Map());
  const dirCacheRef = useRef<Map<string, DirCacheEntry>>(new Map());
  const tabPathsRef = useRef<Record<RootMode, string>>({ ...ROOT_PATHS });
  const listAbortRef = useRef<AbortController | null>(null);
  const activeViewRef = useRef({
    runtimeId: selectedRuntimeId,
    channel,
    path: normalizeEntryPath(currentPath),
  });
  activeViewRef.current = {
    runtimeId: selectedRuntimeId,
    channel,
    path: normalizeEntryPath(currentPath),
  };
  const reconcileTimersRef = useRef<Set<number>>(new Set());
  const confirmPopoverRef = useRef<HTMLDivElement | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameHandledRef = useRef(false);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const newFolderHandledRef = useRef(false);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const deletingRef = useRef(false);
  const loadFilesRef = useRef<(options?: { silent?: boolean; forceLoading?: boolean }) => Promise<void>>(
    async () => undefined,
  );

  const clearReconcileTimers = useCallback(() => {
    for (const timerId of reconcileTimersRef.current) {
      window.clearTimeout(timerId);
    }
    reconcileTimersRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      clearReconcileTimers();
      listAbortRef.current?.abort();
    };
  }, [clearReconcileTimers]);

  const reconcileTombstones = useCallback(
    (runtimeId: string, dirPath: string, fetchedEntries: DriveEntry[], now = Date.now()) => {
      const normalizedDir = normalizeEntryPath(dirPath);
      const returnedPaths = new Set(fetchedEntries.map((item) => normalizeEntryPath(item.path)));

      for (const [key, tomb] of recentlyDeletedRef.current.entries()) {
        if (tomb.expiresAt <= now) {
          recentlyDeletedRef.current.delete(key);
          continue;
        }
        if (
          tomb.runtimeId === runtimeId &&
          tomb.dirPath === normalizedDir &&
          !returnedPaths.has(tomb.path)
        ) {
          recentlyDeletedRef.current.delete(key);
        }
      }
    },
    [],
  );

  const filterTombstonedEntries = useCallback(
    (runtimeId: string, list: DriveEntry[], now = Date.now()): DriveEntry[] => {
      const activeTombs: DeleteTombstone[] = [];
      for (const [key, tomb] of recentlyDeletedRef.current.entries()) {
        if (tomb.expiresAt <= now) {
          recentlyDeletedRef.current.delete(key);
        } else if (tomb.runtimeId === runtimeId) {
          activeTombs.push(tomb);
        }
      }
      if (activeTombs.length === 0) return list;
      return list.filter((item) => {
        const itemPath = normalizeEntryPath(item.path);
        return !activeTombs.some(
          (tomb) => itemPath === tomb.path || itemPath.startsWith(`${tomb.path}/`),
        );
      });
    },
    [],
  );

  const writeDirCache = useCallback((key: string, nextEntries: DriveEntry[]) => {
    const cache = dirCacheRef.current;
    if (cache.has(key)) {
      cache.delete(key);
    }
    cache.set(key, { entries: nextEntries, updatedAt: Date.now() });
    while (cache.size > DIR_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }, []);

  useEffect(() => {
    if (selectedRuntimeId !== prevRuntimeIdRef.current) {
      prevRuntimeIdRef.current = selectedRuntimeId;
      prevMountedRef.current = driveMounted;
      manualNavRef.current = false;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      dirCacheRef.current.clear();
      tabPathsRef.current = { ...ROOT_PATHS };
      setLoadingInitial(false);
      setQuery('');
      if (driveMounted) {
        setRootMode('workspace');
        setCurrentPath(ROOT_PATHS.workspace);
      } else {
        setRootMode('ssd');
        setCurrentPath(ROOT_PATHS.ssd);
      }
      return;
    }

    if (!prevMountedRef.current && driveMounted) {
      prevMountedRef.current = true;
      if (!manualNavRef.current || rootMode === 'workspace') {
        setRootMode('workspace');
        setCurrentPath(tabPathsRef.current.workspace || ROOT_PATHS.workspace);
        setQuery('');
      }
    } else if (!driveMounted) {
      prevMountedRef.current = false;
    }
  }, [selectedRuntimeId, driveMounted, rootMode]);

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, [selectedRuntimeId, driveUnmounted]);

  const switchRootMode = (next: RootMode) => {
    manualNavRef.current = true;
    setQuery('');
    if (next === rootMode) {
      const resetPath = ROOT_PATHS[next];
      tabPathsRef.current[next] = resetPath;
      setCurrentPath(resetPath);
      return;
    }
    tabPathsRef.current[rootMode] = currentPath;
    const restoredPath = tabPathsRef.current[next] || ROOT_PATHS[next];
    setRootMode(next);
    setCurrentPath(restoredPath);
  };

  const loadFiles = useCallback(
    async (options?: { silent?: boolean; forceLoading?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const isForeground = !options?.silent;
      const fgSeq = isForeground ? ++foregroundLoadSeqRef.current : 0;

      let signal: AbortSignal | undefined;
      if (isForeground) {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        signal = controller.signal;
      }

      if (!selectedRuntimeId || ((rootMode === 'drive' || rootMode === 'workspace') && !driveMounted)) {
        setEntries([]);
        setLoadingInitial(false);
        if (isForeground) setRefreshing(false);
        return;
      }

      const cacheKey = makeDirCacheKey(selectedRuntimeId, channel, currentPath);
      const cached = dirCacheRef.current.get(cacheKey);

      if (isForeground) {
        setRefreshing(true);
        if (cached && !options?.forceLoading) {
          setEntries(filterTombstonedEntries(selectedRuntimeId, cached.entries));
          setLoadingInitial(false);
        } else {
          setEntries([]);
          setLoadingInitial(true);
        }
      }

      try {
        const res = await api.listFiles({
          channel,
          runtimeId: selectedRuntimeId,
          path: currentPath,
          signal,
        });

        reconcileTombstones(selectedRuntimeId, currentPath, res.entries);
        const filtered = filterTombstonedEntries(selectedRuntimeId, res.entries);
        writeDirCache(cacheKey, filtered);

        if (seq !== loadSeqRef.current) {
          return;
        }

        setEntries(filtered);
        setLoadingInitial(false);
      } catch (err) {
        if (isAbortError(err) || seq !== loadSeqRef.current) {
          return;
        }
        if (isForeground) {
          if (!cached) {
            setEntries([]);
          }
          setLoadingInitial(false);
        }
      } finally {
        if (isForeground && fgSeq === foregroundLoadSeqRef.current) {
          setRefreshing(false);
          setLoadingInitial(false);
        }
      }
    },
    [
      selectedRuntimeId,
      driveMounted,
      rootMode,
      channel,
      currentPath,
      filterTombstonedEntries,
      reconcileTombstones,
      writeDirCache,
    ],
  );

  loadFilesRef.current = loadFiles;

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    tableScrollRef.current?.scrollTo({ top: 0 });
  }, [rootMode, currentPath]);

  useEffect(() => {
    if (!selectedRuntimeId) return;

    const targets: Array<{ mode: RootMode; channel: DriveChannel; path: string }> = [
      { mode: 'ssd', channel: 'runtime_ssd', path: ROOT_PATHS.ssd },
    ];
    if (driveMounted) {
      targets.push(
        { mode: 'workspace', channel: 'runtime_ssd', path: ROOT_PATHS.workspace },
        { mode: 'drive', channel: 'runtime_drive', path: ROOT_PATHS.drive },
      );
    }

    const controller = new AbortController();
    const now = Date.now();
    const toFetch = targets.filter((target) => {
      const normalizedTargetPath = normalizeEntryPath(target.path);
      const active = activeViewRef.current;
      if (
        active.runtimeId === selectedRuntimeId &&
        active.channel === target.channel &&
        active.path === normalizedTargetPath
      ) {
        return false;
      }
      const cached = dirCacheRef.current.get(
        makeDirCacheKey(selectedRuntimeId, target.channel, target.path),
      );
      return !cached || now - cached.updatedAt > PRELOAD_FRESH_MS;
    });

    if (toFetch.length === 0) {
      return () => controller.abort();
    }

    void Promise.allSettled(
      toFetch.map(async (target) => {
        const res = await api.listFiles({
          channel: target.channel,
          runtimeId: selectedRuntimeId,
          path: target.path,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        const key = makeDirCacheKey(selectedRuntimeId, target.channel, target.path);
        reconcileTombstones(selectedRuntimeId, target.path, res.entries);
        const filtered = filterTombstonedEntries(selectedRuntimeId, res.entries);
        writeDirCache(key, filtered);

        const active = activeViewRef.current;
        if (
          active.runtimeId === selectedRuntimeId &&
          active.channel === target.channel &&
          active.path === normalizeEntryPath(target.path)
        ) {
          setEntries(filtered);
          setLoadingInitial(false);
        }
      }),
    );

    return () => {
      controller.abort();
    };
  }, [
    selectedRuntimeId,
    driveMounted,
    filterTombstonedEntries,
    reconcileTombstones,
    writeDirCache,
  ]);

  useEffect(() => {
    setSelectedPaths(new Set());
    setSelectionAnchorPath(null);
    setContextMenu(null);
    setRenamingEntry(null);
    setRenameDraft('');
    setCreatingFolder(false);
    setNewFolderDraft('');
    if (!deletingRef.current) {
      setConfirmDelete(null);
    }
    clearReconcileTimers();
  }, [selectedRuntimeId, rootMode, currentPath, clearReconcileTimers]);

  useEffect(() => {
    setSelectedPaths((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(entries.map((entry) => entry.path));
      let changed = false;
      const next = new Set<string>();
      for (const p of prev) {
        if (present.has(p)) {
          next.add(p);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [entries]);

  useLayoutEffect(() => {
    if (!contextMenu) return;
    const menuEl = contextMenuRef.current;
    const rect = menuEl?.getBoundingClientRect();
    const width = rect?.width || 192;
    const height = rect?.height || 220;
    const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(contextMenu.y, window.innerHeight - height - 8));
    setMenuPos({ top, left });
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (contextMenuRef.current && contextMenuRef.current.contains(target)) {
        return;
      }
      setContextMenu(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
      }
    };
    const handleDismiss = () => setContextMenu(null);
    const scrollEl = tableScrollRef.current;
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleDismiss);
    scrollEl?.addEventListener('scroll', handleDismiss, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleDismiss);
      scrollEl?.removeEventListener('scroll', handleDismiss);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!confirmDelete) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (deleting) return;
      const target = e.target as Node | null;
      if (confirmPopoverRef.current && confirmPopoverRef.current.contains(target)) {
        return;
      }
      setConfirmDelete(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) {
        setConfirmDelete(null);
      }
    };
    const handleDismissScroll = () => {
      if (!deleting) {
        setConfirmDelete(null);
      }
    };
    const scrollEl = tableScrollRef.current;
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleDismissScroll);
    scrollEl?.addEventListener('scroll', handleDismissScroll, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleDismissScroll);
      scrollEl?.removeEventListener('scroll', handleDismissScroll);
    };
  }, [confirmDelete, deleting]);

  useEffect(() => {
    if (!renamingEntry) return;
    const rafId = window.requestAnimationFrame(() => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      if (renamingEntry.type === 'directory') {
        input.select();
        return;
      }
      const lastDot = renamingEntry.name.lastIndexOf('.');
      if (lastDot > 0) {
        input.setSelectionRange(0, lastDot);
      } else {
        input.select();
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [renamingEntry]);

  useEffect(() => {
    if (!creatingFolder) return;
    tableScrollRef.current?.scrollTo({ top: 0 });
    const rafId = window.requestAnimationFrame(() => {
      const input = newFolderInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [creatingFolder]);

  useEffect(() => {
    if (!selectedRuntimeId) return;
    let newlyCompleted = false;
    for (const task of transfers) {
      if (
        task.runtimeId === selectedRuntimeId &&
        task.status === 'completed' &&
        !seenCompletedRef.current.has(task.id)
      ) {
        seenCompletedRef.current.add(task.id);
        newlyCompleted = true;
      }
    }
    if (newlyCompleted) {
      void loadFiles();
    }
  }, [transfers, selectedRuntimeId, loadFiles]);

  const handleMountDrive = async () => {
    if (!selectedRuntimeId) return;
    setBusy(true);
    try {
      const res = await api.mountDrive(selectedRuntimeId);
      if (res.status === 'mounted') {
        pushToast(
          'success',
          res.method === 'rclone'
            ? 'Google Drive 已通过 rclone 自动挂载到 /content/drive'
            : 'Google Drive 已挂载到 /content/drive',
        );
        await loadFiles();
      } else if (res.status === 'auth_required' && res.consentUrl) {
        setPendingDriveAuth({
          runtimeId: selectedRuntimeId,
          consentUrl: res.consentUrl,
          fallbackFromRclone: res.fallbackFromRclone,
          fallbackReason: res.fallbackReason,
        });
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '挂载请求失败');
    } finally {
      setBusy(false);
    }
  };

  const startUpload = useCallback(
    async (items: UploadItem[], explicitBundleName?: string) => {
      if (!selectedRuntimeId || driveUnmounted || items.length === 0) return;

      const transferId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      const controller = new AbortController();
      abortControllersRef.current.set(transferId, controller);

      const targetChannel = channel;
      const targetRuntimeId = selectedRuntimeId;
      const targetDir = currentPath;

      try {
        if (items.length === 1 && !items[0].relativePath.includes('/')) {
          await api.uploadFile({
            transferId,
            channel: targetChannel,
            runtimeId: targetRuntimeId,
            dirPath: targetDir,
            file: items[0].file,
            signal: controller.signal,
          });
          seenCompletedRef.current.add(transferId);
          pushToast('success', `已上传 ${items[0].file.name}`);
        } else {
          const firstRoots = new Set(
            items.map((item) => item.relativePath.split('/')[0]).filter(Boolean),
          );
          const inferredRoot =
            firstRoots.size === 1 && items.every((item) => item.relativePath.includes('/'))
              ? Array.from(firstRoots)[0]
              : null;
          const bundleName =
            explicitBundleName ??
            (inferredRoot
              ? `${inferredRoot} (${items.length} 个文件)`
              : `${items.length} 个文件`);

          const res = await api.uploadBundle({
            transferId,
            channel: targetChannel,
            runtimeId: targetRuntimeId,
            dirPath: targetDir,
            bundleName,
            items,
            signal: controller.signal,
          });
          seenCompletedRef.current.add(transferId);
          pushToast('success', `已上传并解压 ${res.fileCount} 个文件`);
        }
        const normalizedTargetDir = normalizeEntryPath(targetDir);
        for (const [key, tomb] of recentlyDeletedRef.current.entries()) {
          if (tomb.runtimeId === targetRuntimeId && tomb.dirPath === normalizedTargetDir) {
            recentlyDeletedRef.current.delete(key);
          }
        }
        dirCacheRef.current.delete(makeDirCacheKey(targetRuntimeId, targetChannel, targetDir));
        await loadFiles();
      } catch (err) {
        const aborted =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof ApiClientError && err.status === 499);
        if (aborted) {
          pushToast('info', '已取消上传');
        } else {
          pushToast('error', err instanceof Error ? err.message : '上传失败');
        }
      } finally {
        abortControllersRef.current.delete(transferId);
      }
    },
    [selectedRuntimeId, driveUnmounted, channel, currentPath, pushToast, loadFiles],
  );

  const handleFileInput = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const items: UploadItem[] = Array.from(fileList).map((file) => ({
      file,
      relativePath: file.name,
    }));
    void startUpload(items);
  };

  const handleFolderInput = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const items: UploadItem[] = Array.from(fileList).map((file) => {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      return {
        file,
        relativePath: rel && rel.trim() ? rel : file.name,
      };
    });
    void startUpload(items);
  };

  const handleCancelTransfer = async (transferId: string) => {
    abortControllersRef.current.get(transferId)?.abort();
    await api.cancelTransfer(transferId).catch(() => undefined);
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!selectedRuntime || driveUnmounted) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!selectedRuntime || driveUnmounted) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!selectedRuntime || driveUnmounted) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (!selectedRuntime || driveUnmounted) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    try {
      const { items, bundleName } = await extractDroppedItems(e.dataTransfer);
      if (items.length > 0) {
        void startUpload(items, bundleName);
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '读取拖拽文件失败');
    }
  };

  const handlePreview = async (filePath: string) => {
    if (!selectedRuntimeId) return;
    try {
      const res = await api.previewFile({
        channel,
        runtimeId: selectedRuntimeId,
        path: filePath,
      });
      setPreview(res);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '无法预览文件');
    }
  };

  const invalidateSubtreeCache = useCallback(
    (runtimeId: string, targetPath: string) => {
      const normalizedTarget = normalizeEntryPath(targetPath);
      const runtimePrefix = `${runtimeId}:`;
      for (const key of Array.from(dirCacheRef.current.keys())) {
        if (!key.startsWith(runtimePrefix)) continue;
        const rest = key.slice(runtimePrefix.length);
        const sepIdx = rest.indexOf(':');
        if (sepIdx === -1) continue;
        const cachedPath = rest.slice(sepIdx + 1);
        if (cachedPath === normalizedTarget || cachedPath.startsWith(`${normalizedTarget}/`)) {
          dirCacheRef.current.delete(key);
        }
      }
    },
    [],
  );

  const openEntry = (entry: DriveEntry) => {
    if (entry.type === 'directory') {
      manualNavRef.current = true;
      tabPathsRef.current[rootMode] = entry.path;
      setCurrentPath(entry.path);
    } else {
      void handlePreview(entry.path);
    }
  };

  const handleDownloadEntry = (entry: DriveEntry) => {
    if (!selectedRuntimeId) return;
    setContextMenu(null);
    if (entry.type === 'file') {
      triggerDownload(
        api.getDownloadUrl({
          channel,
          runtimeId: selectedRuntimeId,
          path: entry.path,
        }),
      );
      return;
    }
    pushToast('info', `正在打包下载 ${entry.name}.tar.gz...`);
    triggerDownload(
      api.getDownloadDirUrl({
        channel,
        runtimeId: selectedRuntimeId,
        path: entry.path,
      }),
    );
  };

  const handleCopyPaths = async (targets: DriveEntry[]) => {
    setContextMenu(null);
    if (targets.length === 0) return;
    const text = targets.map((item) => item.path).join('\n');
    const copied = await copyTextToClipboard(text);
    if (copied) {
      pushToast(
        'success',
        targets.length === 1 ? `已复制路径 ${targets[0].path}` : `已复制 ${targets.length} 条路径`,
      );
    } else {
      pushToast('error', '复制路径失败，请检查剪贴板权限');
    }
  };

  const startRename = (entry: DriveEntry) => {
    setContextMenu(null);
    setConfirmDelete(null);
    setCreatingFolder(false);
    setNewFolderDraft('');
    renameHandledRef.current = false;
    setRenamingEntry(entry);
    setRenameDraft(entry.name);
  };

  const cancelRename = () => {
    renameHandledRef.current = true;
    setRenamingEntry(null);
    setRenameDraft('');
  };

  const commitRename = async () => {
    if (!selectedRuntimeId || !renamingEntry || renameHandledRef.current || renamingSubmitting) {
      return;
    }
    renameHandledRef.current = true;
    const entry = renamingEntry;
    const trimmed = renameDraft.trim();

    if (!trimmed || trimmed === entry.name) {
      setRenamingEntry(null);
      setRenameDraft('');
      return;
    }
    if (trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
      pushToast('error', '名称不能为空且不能包含斜杠或 ..');
      setRenamingEntry(null);
      setRenameDraft('');
      return;
    }

    const slashIdx = entry.path.lastIndexOf('/');
    const dir = slashIdx > 0 ? entry.path.slice(0, slashIdx) : '';
    const newPath = `${dir}/${trimmed}`;

    setRenamingSubmitting(true);
    try {
      await api.renameFile({
        channel,
        runtimeId: selectedRuntimeId,
        path: entry.path,
        newPath,
      });
      recentlyDeletedRef.current.delete(`${selectedRuntimeId}:${normalizeEntryPath(newPath)}`);
      dirCacheRef.current.delete(makeDirCacheKey(selectedRuntimeId, channel, currentPath));
      invalidateSubtreeCache(selectedRuntimeId, entry.path);

      setEntries((prev) =>
        prev.map((item) =>
          item.path === entry.path
            ? { ...item, name: trimmed, path: newPath, modifiedAt: new Date().toISOString() }
            : item,
        ),
      );
      setSelectedPaths((prev) => {
        if (!prev.has(entry.path)) return prev;
        const next = new Set(prev);
        next.delete(entry.path);
        next.add(newPath);
        return next;
      });
      setSelectionAnchorPath((prev) => (prev === entry.path ? newPath : prev));
      setRenamingEntry(null);
      setRenameDraft('');
      void loadFiles({ silent: true });
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '重命名失败');
      setRenamingEntry(null);
      setRenameDraft('');
    } finally {
      setRenamingSubmitting(false);
    }
  };

  const startCreateFolder = () => {
    setContextMenu(null);
    setConfirmDelete(null);
    setRenamingEntry(null);
    setRenameDraft('');
    newFolderHandledRef.current = false;
    setNewFolderDraft(getUniqueNewFolderName(entries));
    setCreatingFolder(true);
  };

  const cancelCreateFolder = () => {
    newFolderHandledRef.current = true;
    setCreatingFolder(false);
    setNewFolderDraft('');
  };

  const commitCreateFolder = async () => {
    if (!selectedRuntimeId || !creatingFolder || newFolderHandledRef.current || creatingFolderSubmitting) {
      return;
    }
    newFolderHandledRef.current = true;
    const trimmed = newFolderDraft.trim();
    if (!trimmed) {
      setCreatingFolder(false);
      setNewFolderDraft('');
      return;
    }
    if (trimmed === '.' || trimmed === '..' || /[/\\]/.test(trimmed)) {
      pushToast('error', '文件夹名称不能为空且不能包含斜杠或 ..');
      setCreatingFolder(false);
      setNewFolderDraft('');
      return;
    }

    const baseDir = normalizeEntryPath(currentPath);
    const targetPath = baseDir === '/' ? `/${trimmed}` : `${baseDir}/${trimmed}`;

    setCreatingFolderSubmitting(true);
    try {
      await api.createDirectory({
        channel,
        runtimeId: selectedRuntimeId,
        path: targetPath,
      });
      recentlyDeletedRef.current.delete(`${selectedRuntimeId}:${normalizeEntryPath(targetPath)}`);
      dirCacheRef.current.delete(makeDirCacheKey(selectedRuntimeId, channel, currentPath));
      setCreatingFolder(false);
      setNewFolderDraft('');
      await loadFiles({ silent: true });
      setSelectedPaths(new Set([targetPath]));
      setSelectionAnchorPath(targetPath);
      pushToast('success', `已创建文件夹 ${trimmed}`);
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : '新建文件夹失败');
      setCreatingFolder(false);
      setNewFolderDraft('');
    } finally {
      setCreatingFolderSubmitting(false);
    }
  };

  const openDeleteConfirmAtPoint = (targetEntries: DriveEntry[], x: number, y: number) => {
    if (deleting || targetEntries.length === 0) return;
    setContextMenu(null);
    const popoverWidth = 224;
    const left = Math.max(8, Math.min(x, window.innerWidth - popoverWidth - 8));
    const showAbove = window.innerHeight - y < 120 && y > 120;
    setConfirmDelete({
      entries: targetEntries,
      left,
      top: showAbove ? Math.max(8, y - 6) : Math.min(y + 6, window.innerHeight - 110),
      placement: showAbove ? 'top' : 'bottom',
    });
  };

  const handleConfirmDelete = async () => {
    if (!selectedRuntimeId || !confirmDelete || deleting) return;
    const targets = confirmDelete.entries;
    const targetRuntimeId = selectedRuntimeId;
    const targetChannel = channel;
    const targetDir = normalizeEntryPath(currentPath);

    setDeleting(true);
    deletingRef.current = true;

    const succeeded: DriveEntry[] = [];
    const errors: string[] = [];

    try {
      for (const entry of targets) {
        try {
          await api.deleteFile({
            channel: targetChannel,
            runtimeId: targetRuntimeId,
            path: entry.path,
          });
          succeeded.push(entry);
        } catch (err) {
          errors.push(
            `${entry.name}: ${err instanceof Error ? err.message : '删除失败'}`,
          );
        }
      }

      if (succeeded.length > 0) {
        const deletedSet = new Set(succeeded.map((item) => normalizeEntryPath(item.path)));
        const expiresAt = Date.now() + DELETE_TOMBSTONE_TTL_MS;
        const tombstoneKeys: string[] = [];

        for (const entry of succeeded) {
          const targetPath = normalizeEntryPath(entry.path);
          const tombstoneKey = `${targetRuntimeId}:${targetPath}`;
          tombstoneKeys.push(tombstoneKey);
          recentlyDeletedRef.current.set(tombstoneKey, {
            runtimeId: targetRuntimeId,
            dirPath: targetDir,
            path: targetPath,
            expiresAt,
          });
          invalidateSubtreeCache(targetRuntimeId, targetPath);
        }

        const dirCacheKey = makeDirCacheKey(targetRuntimeId, targetChannel, targetDir);
        const existingCache = dirCacheRef.current.get(dirCacheKey);
        if (existingCache) {
          writeDirCache(
            dirCacheKey,
            existingCache.entries.filter((item) => !deletedSet.has(normalizeEntryPath(item.path))),
          );
        }

        setEntries((prev) => prev.filter((item) => !deletedSet.has(normalizeEntryPath(item.path))));
        setSelectedPaths((prev) => {
          const next = new Set(prev);
          for (const entry of succeeded) {
            next.delete(entry.path);
          }
          return next;
        });

        const scheduleReconcile = (delayMs: number) => {
          const timerId = window.setTimeout(() => {
            reconcileTimersRef.current.delete(timerId);
            if (!tombstoneKeys.some((key) => recentlyDeletedRef.current.has(key))) {
              return;
            }
            void loadFilesRef.current({ silent: true });
          }, delayMs);
          reconcileTimersRef.current.add(timerId);
        };

        scheduleReconcile(1500);
        scheduleReconcile(4500);

        const finalTimerId = window.setTimeout(() => {
          reconcileTimersRef.current.delete(finalTimerId);
          let hadAny = false;
          for (const key of tombstoneKeys) {
            if (recentlyDeletedRef.current.delete(key)) {
              hadAny = true;
            }
          }
          if (hadAny) {
            void loadFilesRef.current({ silent: true });
          }
        }, DELETE_TOMBSTONE_TTL_MS + 300);
        reconcileTimersRef.current.add(finalTimerId);

        if (errors.length === 0) {
          pushToast(
            'info',
            succeeded.length === 1 ? `已删除 ${succeeded[0].name}` : `已删除 ${succeeded.length} 项`,
          );
        }
      }

      if (errors.length > 0) {
        pushToast('error', errors.join('；'));
      }
      setConfirmDelete(null);
    } finally {
      setDeleting(false);
      deletingRef.current = false;
    }
  };

  const navigateUp = () => {
    manualNavRef.current = true;
    const minRoot = ROOT_PATHS[rootMode];
    if (currentPath === minRoot || currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    const next = `/${parts.join('/')}`;
    const resolved = next.length < minRoot.length ? minRoot : next;
    tabPathsRef.current[rootMode] = resolved;
    setCurrentPath(resolved);
  };

  const visibleEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(q));
  }, [entries, query]);

  const selectedEntries = useMemo(
    () => entries.filter((entry) => selectedPaths.has(entry.path)),
    [entries, selectedPaths],
  );

  const handleRowClick = (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => {
    if (renamingEntry?.path === entry.path) return;
    if ((e.target as HTMLElement).closest('input')) return;

    if (e.shiftKey && selectionAnchorPath) {
      const anchorIdx = visibleEntries.findIndex((item) => item.path === selectionAnchorPath);
      const targetIdx = visibleEntries.findIndex((item) => item.path === entry.path);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const [start, end] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const rangePaths = visibleEntries.slice(start, end + 1).map((item) => item.path);
        if (e.ctrlKey || e.metaKey) {
          setSelectedPaths((prev) => {
            const next = new Set(prev);
            for (const p of rangePaths) next.add(p);
            return next;
          });
        } else {
          setSelectedPaths(new Set(rangePaths));
        }
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(entry.path)) {
          next.delete(entry.path);
        } else {
          next.add(entry.path);
        }
        return next;
      });
      setSelectionAnchorPath(entry.path);
      return;
    }

    setSelectedPaths(new Set([entry.path]));
    setSelectionAnchorPath(entry.path);
  };

  const handleRowDoubleClick = (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => {
    if (renamingEntry?.path === entry.path) return;
    if ((e.target as HTMLElement).closest('input')) return;
    openEntry(entry);
  };

  const handleRowContextMenu = (e: React.MouseEvent<HTMLTableRowElement>, entry: DriveEntry) => {
    if ((e.target as HTMLElement).closest('input')) return;
    e.preventDefault();
    e.stopPropagation();
    setConfirmDelete(null);
    if (!selectedPaths.has(entry.path)) {
      setSelectedPaths(new Set([entry.path]));
      setSelectionAnchorPath(entry.path);
    }
    setContextMenu({
      kind: 'item',
      x: e.clientX,
      y: e.clientY,
      targetEntry: entry,
    });
  };

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('tbody tr, thead, input, button')) {
      return;
    }
    setSelectedPaths(new Set());
    setSelectionAnchorPath(null);
  };

  const handleContainerContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!selectedRuntime || driveUnmounted) return;
    if ((e.target as HTMLElement).closest('tbody tr, thead, input')) {
      return;
    }
    e.preventDefault();
    setConfirmDelete(null);
    setSelectedPaths(new Set());
    setSelectionAnchorPath(null);
    setContextMenu({
      kind: 'blank',
      x: e.clientX,
      y: e.clientY,
    });
  };

  const runtimeTransfers = useMemo(() => {
    if (!selectedRuntimeId) return [];
    return transfers.filter((t) => t.runtimeId === selectedRuntimeId);
  }, [transfers, selectedRuntimeId]);

  const hasFinishedTransfers = runtimeTransfers.some((t) => !isTransferActive(t.status));

  return (
    <section className="fs-panel flex h-full w-full flex-col overflow-hidden text-sm">
      {/* FinalShell File Toolbar */}
      <div className="fs-header flex h-11 shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {/* Root Switcher */}
          <div className="flex shrink-0 overflow-hidden rounded border border-slate-300 bg-white">
            <button
              type="button"
              title={rootMode === 'workspace' ? '再次点击返回根目录' : undefined}
              onClick={() => switchRootMode('workspace')}
              className={`px-2.5 py-1 text-[13px] font-medium transition-colors duration-150 ${
                rootMode === 'workspace'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              /content/workspace 持久工作区
            </button>
            <button
              type="button"
              title={rootMode === 'ssd' ? '再次点击返回根目录' : undefined}
              onClick={() => switchRootMode('ssd')}
              className={`border-l border-slate-300 px-2.5 py-1 text-[13px] font-medium transition-colors duration-150 ${
                rootMode === 'ssd'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              /content 本地盘
            </button>
            <button
              type="button"
              title={rootMode === 'drive' ? '再次点击返回根目录' : undefined}
              onClick={() => switchRootMode('drive')}
              className={`border-l border-slate-300 px-2.5 py-1 text-[13px] font-medium transition-colors duration-150 ${
                rootMode === 'drive'
                  ? 'bg-emerald-600 text-white'
                  : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              /content/drive 云盘
            </button>
          </div>

          <button
            type="button"
            onClick={navigateUp}
            title="上级目录"
            className="rounded border border-slate-300 bg-white p-1.5 text-slate-700 hover:border-blue-500 hover:text-slate-900"
          >
            <ArrowUp className="h-4 w-4" />
          </button>

          <input
            type="text"
            value={currentPath}
            onChange={(e) => {
              manualNavRef.current = true;
              tabPathsRef.current[rootMode] = e.target.value;
              setCurrentPath(e.target.value);
            }}
            className="min-w-[160px] flex-1 rounded border border-slate-300 bg-white px-2.5 py-1 font-mono text-[13px] text-slate-900 focus:border-blue-500 focus:outline-none"
          />

          <div className="relative hidden sm:block">
            <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="过滤文件名..."
              className="w-40 rounded border border-slate-300 bg-white pl-8 pr-2.5 py-1 text-[13px] text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {selectedRuntime && !selectedRuntime.driveMounted && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMountDrive()}
              className="inline-flex items-center gap-1.5 rounded bg-emerald-50 px-2.5 py-1 text-[13px] font-medium text-emerald-700 ring-1 ring-emerald-300 hover:bg-emerald-100"
            >
              <HardDrive className="h-3.5 w-3.5" />
              挂载 Drive
            </button>
          )}

          {selectedRuntime && !driveUnmounted && (
            <>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-[13px] font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50">
                <Upload className="h-3.5 w-3.5" />
                上传文件
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    handleFileInput(e.target.files);
                    e.target.value = '';
                  }}
                />
              </label>

              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-slate-300 bg-white px-2.5 py-1 text-[13px] font-medium text-slate-800 hover:border-blue-500 hover:bg-blue-50">
                <FolderUp className="h-3.5 w-3.5" />
                上传文件夹
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    handleFolderInput(e.target.files);
                    e.target.value = '';
                  }}
                />
              </label>
            </>
          )}

          <button
            type="button"
            onClick={() => void loadFiles()}
            title="刷新目录"
            className="rounded border border-slate-300 bg-white p-1.5 text-slate-700 hover:border-blue-500 hover:text-slate-900"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* File Table + Drag-Drop Zone */}
      <div
        ref={tableScrollRef}
        className="relative min-h-0 flex-1 overflow-y-auto bg-white"
        onClick={handleContainerClick}
        onContextMenu={handleContainerContextMenu}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={(e) => void handleDrop(e)}
      >
        {isDragging && selectedRuntime && !driveUnmounted && (
          <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-blue-500 bg-blue-50/95 p-4 text-center backdrop-blur-xs">
            <Upload className="mb-1.5 h-7 w-7 text-blue-600" />
            <p className="text-sm font-semibold text-slate-900">
              释放以传输到 <span className="font-mono text-blue-700">{currentPath}</span>
            </p>
            <p className="mt-1 text-xs text-slate-600">
              单文件自动分片流式直传 · 多文件或文件夹自动打包压缩并在实例端解压
            </p>
          </div>
        )}

        {!selectedRuntime ? (
          <div className="py-10 text-center text-sm text-slate-500">
            连接运行实例后即可浏览与管理远端文件
          </div>
        ) : driveUnmounted ? (
          <div className="flex h-full flex-col items-center justify-center p-4 text-center text-sm text-slate-600">
            <p className="max-w-lg">
              {rootMode === 'workspace'
                ? '当前正在等待挂载 Google Drive，/content/workspace 将直接软链至 Google Drive/ColabDeck/workspace，训练模型与脚本重启/断线均不会丢失。'
                : '当前实例尚未挂载 Google Drive（/content/drive）'}
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleMountDrive()}
                className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-emerald-700"
              >
                <HardDrive className="h-4 w-4" />
                一键挂载 Drive &amp; 初始化持久工作区
              </button>
              {onOpenDriveSetup && (
                <button
                  type="button"
                  onClick={() => onOpenDriveSetup(selectedRuntime?.accountId ?? null)}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-2 text-[13px] font-medium text-slate-700 hover:border-blue-500 hover:bg-blue-50"
                >
                  配置云盘自动挂载（免每次授权）
                </button>
              )}
            </div>
          </div>
        ) : (
          <table className="w-full select-none text-left text-[13px]">
            <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-100 text-slate-700">
              <tr>
                <th className="py-2 pl-3 pr-2 font-semibold">名称</th>
                <th className="w-28 px-2 py-2 font-semibold">大小</th>
                <th className="hidden w-48 px-2 py-2 pr-3 font-semibold md:table-cell">修改时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {loadingInitial && entries.length === 0 ? (
                Array.from({ length: 5 }).map((_, idx) => (
                  <tr key={`skeleton-${idx}`} className="animate-pulse">
                    <td className="py-2.5 pl-3 pr-2">
                      <div className="flex items-center gap-2">
                        <div className="h-4 w-4 shrink-0 rounded bg-slate-200" />
                        <div
                          className="h-3.5 rounded bg-slate-200"
                          style={{ width: `${[42, 56, 35, 64, 48][idx]}%` }}
                        />
                      </div>
                    </td>
                    <td className="px-2 py-2.5">
                      <div className="h-3.5 w-14 rounded bg-slate-200" />
                    </td>
                    <td className="hidden px-2 py-2.5 pr-3 md:table-cell">
                      <div className="h-3.5 w-28 rounded bg-slate-200" />
                    </td>
                  </tr>
                ))
              ) : (
                <>
                  {creatingFolder && (
                    <tr className="bg-blue-50/70">
                      <td className="py-1.5 pl-3 pr-2">
                        <div className="flex items-center gap-2">
                          <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                          <input
                            ref={newFolderInputRef}
                            type="text"
                            value={newFolderDraft}
                            disabled={creatingFolderSubmitting}
                            onChange={(e) => setNewFolderDraft(e.target.value)}
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void commitCreateFolder();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelCreateFolder();
                              }
                            }}
                            onBlur={() => void commitCreateFolder()}
                            className="w-full max-w-sm select-text rounded border border-blue-500 bg-white px-1.5 py-0.5 font-mono text-[13px] text-slate-900 focus:outline-none"
                          />
                        </div>
                      </td>
                      <td className="px-2 py-2 font-mono text-slate-700">--</td>
                      <td className="hidden px-2 py-2 pr-3 font-mono text-slate-500 md:table-cell">
                        新建中...
                      </td>
                    </tr>
                  )}
                  {visibleEntries.map((entry) => {
                    const isConfirming = Boolean(
                      confirmDelete?.entries.some((item) => item.path === entry.path),
                    );
                    const isSelected = selectedPaths.has(entry.path);
                    const isRenaming = renamingEntry?.path === entry.path;
                    const rowClass = isConfirming
                      ? 'bg-rose-50/80'
                      : isSelected
                        ? 'bg-blue-100/80'
                        : 'hover:bg-blue-50/50';

                    return (
                      <tr
                        key={entry.path}
                        onClick={(e) => handleRowClick(e, entry)}
                        onDoubleClick={(e) => handleRowDoubleClick(e, entry)}
                        onContextMenu={(e) => handleRowContextMenu(e, entry)}
                        className={`cursor-default transition-colors duration-75 ${rowClass}`}
                      >
                        <td className="py-2 pl-3 pr-2">
                          {isRenaming ? (
                            <div className="flex items-center gap-2">
                              {entry.type === 'directory' ? (
                                <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                              ) : (
                                <FileText className="h-4 w-4 shrink-0 text-blue-600" />
                              )}
                              <input
                                ref={renameInputRef}
                                type="text"
                                value={renameDraft}
                                disabled={renamingSubmitting}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void commitRename();
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    cancelRename();
                                  }
                                }}
                                onBlur={() => void commitRename()}
                                className="w-full max-w-sm select-text rounded border border-blue-500 bg-white px-1.5 py-0.5 font-mono text-[13px] text-slate-900 focus:outline-none"
                              />
                            </div>
                          ) : (
                            <div className="flex items-center gap-2 font-medium text-slate-900">
                              {entry.type === 'directory' ? (
                                <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                              ) : (
                                <FileText className="h-4 w-4 shrink-0 text-blue-600" />
                              )}
                              <span className="truncate font-mono">{entry.name}</span>
                            </div>
                          )}
                        </td>
                        <td className="px-2 py-2 font-mono text-slate-700">
                          {entry.type === 'file' ? formatBytes(entry.size) : '--'}
                        </td>
                        <td className="hidden px-2 py-2 pr-3 font-mono text-slate-600 md:table-cell">
                          {new Date(entry.modifiedAt).toLocaleString('zh-CN')}
                        </td>
                      </tr>
                    );
                  })}
                  {visibleEntries.length === 0 && !creatingFolder && (
                    <tr>
                      <td colSpan={3} className="py-8 text-center text-sm text-slate-500">
                        {entries.length > 0 && query.trim()
                          ? `没有匹配“${query.trim()}”的文件或目录`
                          : '当前目录为空（右键新建文件夹或拖拽文件/文件夹到此处上传）'}
                      </td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Transfer Queue Bar */}
      {runtimeTransfers.length > 0 && (
        <div className="shrink-0 border-t border-slate-200 bg-slate-50">
          <div className="flex items-center justify-between border-b border-slate-200 px-3.5 py-1.5 text-xs text-slate-600">
            <span className="font-semibold text-slate-800">
              传输队列 ({runtimeTransfers.length})
            </span>
            {hasFinishedTransfers && (
              <button
                type="button"
                onClick={clearCompletedTransfers}
                className="text-slate-600 hover:text-slate-900"
              >
                清除已完成
              </button>
            )}
          </div>
          <div className="max-h-36 divide-y divide-slate-200 overflow-y-auto">
            {runtimeTransfers.map((task) => {
              const active = isTransferActive(task.status);
              const pct =
                task.status === 'completed' || task.status === 'extracting'
                  ? 100
                  : task.bytesTotal > 0
                    ? Math.min(100, Math.round((task.bytesTransferred / task.bytesTotal) * 100))
                    : task.chunksTotal > 0
                      ? Math.min(100, Math.round((task.chunksCompleted / task.chunksTotal) * 100))
                      : 0;
              const speedStr = formatSpeed(task.speedBytesPerSec);
              const barColor =
                task.status === 'completed'
                  ? 'bg-emerald-600'
                  : task.status === 'failed'
                    ? 'bg-rose-600'
                    : task.status === 'cancelled'
                      ? 'bg-slate-500'
                      : task.status === 'extracting' || task.status === 'packing'
                        ? 'bg-amber-500 animate-pulse'
                        : 'bg-blue-600';
              const badgeColor =
                task.status === 'completed'
                  ? 'text-emerald-700'
                  : task.status === 'failed'
                    ? 'text-rose-700'
                    : task.status === 'cancelled'
                      ? 'text-slate-600'
                      : 'text-blue-700';

              return (
                <div key={task.id} className="flex items-center gap-2.5 px-3.5 py-2 text-[13px]">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono font-medium text-slate-900">{task.name}</span>
                      <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0.5 text-xs text-slate-700">
                        {task.mode === 'archive_bundle' ? '打包解压' : '分片'}
                      </span>
                      <span className={`shrink-0 text-xs font-semibold ${badgeColor}`}>
                        {phaseLabel(task)}
                      </span>
                      {task.message && (
                        <span
                          title={task.message}
                          className={`truncate text-xs ${
                            task.status === 'failed' ? 'text-rose-700' : 'text-slate-600'
                          }`}
                        >
                          · {task.message}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded bg-slate-200">
                        <div
                          className={`h-full transition-all duration-150 ${barColor}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="shrink-0 font-mono text-xs text-slate-600">
                        {formatBytes(task.bytesTransferred, '0 B')} /{' '}
                        {formatBytes(task.bytesTotal, '0 B')} ({pct}%)
                        {speedStr ? ` · ${speedStr}` : ''}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    title={active ? '取消传输' : '移除记录'}
                    onClick={() =>
                      active ? void handleCancelTransfer(task.id) : dismissTransfer(task.id)
                    }
                    className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Windows-Style Context Menu */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          role="menu"
          style={{ top: menuPos.top, left: menuPos.left }}
          className="fixed z-50 min-w-[188px] rounded-lg border border-slate-200 bg-white py-1 text-[13px] text-slate-800 shadow-xl ring-1 ring-slate-900/5"
        >
          {contextMenu.kind === 'blank' ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={startCreateFolder}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
              >
                <FolderPlus className="h-4 w-4 text-amber-500" />
                <span>新建文件夹</span>
              </button>
              <div className="my-1 border-t border-slate-200" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  fileInputRef.current?.click();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
              >
                <Upload className="h-4 w-4 text-slate-600" />
                <span>上传文件</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  folderInputRef.current?.click();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
              >
                <FolderUp className="h-4 w-4 text-slate-600" />
                <span>上传文件夹</span>
              </button>
              <div className="my-1 border-t border-slate-200" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextMenu(null);
                  void loadFiles();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
              >
                <RefreshCw className="h-4 w-4 text-slate-600" />
                <span>刷新</span>
              </button>
            </>
          ) : selectedPaths.size > 1 &&
            contextMenu.targetEntry &&
            selectedPaths.has(contextMenu.targetEntry.path) ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleCopyPaths(selectedEntries)}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
              >
                <Copy className="h-4 w-4 text-slate-600" />
                <span>复制路径 ({selectedEntries.length} 项)</span>
              </button>
              <div className="my-1 border-t border-slate-200" />
              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  openDeleteConfirmAtPoint(selectedEntries, contextMenu.x, contextMenu.y)
                }
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-rose-600 hover:bg-rose-50"
              >
                <Trash2 className="h-4 w-4" />
                <span>删除所选 ({selectedEntries.length} 项)</span>
              </button>
            </>
          ) : contextMenu.targetEntry ? (
            (() => {
              const target = contextMenu.targetEntry;
              const isDir = target.type === 'directory';
              return (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setContextMenu(null);
                      openEntry(target);
                    }}
                    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left font-medium hover:bg-blue-50 hover:text-blue-700"
                  >
                    {isDir ? (
                      <FolderOpen className="h-4 w-4 text-amber-500" />
                    ) : (
                      <Eye className="h-4 w-4 text-blue-600" />
                    )}
                    <span>{isDir ? '打开' : '预览'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => handleDownloadEntry(target)}
                    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Download className="h-4 w-4 text-slate-600" />
                    <span>{isDir ? '打包下载 (.tar.gz)' : '下载'}</span>
                  </button>
                  <div className="my-1 border-t border-slate-200" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => startRename(target)}
                    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Edit3 className="h-4 w-4 text-slate-600" />
                    <span>重命名</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleCopyPaths([target])}
                    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Copy className="h-4 w-4 text-slate-600" />
                    <span>复制路径</span>
                  </button>
                  <div className="my-1 border-t border-slate-200" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => openDeleteConfirmAtPoint([target], contextMenu.x, contextMenu.y)}
                    className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-rose-600 hover:bg-rose-50"
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>删除</span>
                  </button>
                </>
              );
            })()
          ) : null}
        </div>
      )}

      {/* Delete Confirmation Popover */}
      {confirmDelete && (
        <div
          ref={confirmPopoverRef}
          role="dialog"
          aria-label="确认删除"
          style={{
            top: confirmDelete.top,
            left: confirmDelete.left,
            transform: confirmDelete.placement === 'top' ? 'translateY(-100%)' : undefined,
          }}
          className="fixed z-50 w-[224px] rounded-lg border border-slate-200 bg-white p-2.5 shadow-xl ring-1 ring-slate-900/5"
        >
          <p className="truncate text-xs font-medium text-slate-800">
            {confirmDelete.entries.length === 1
              ? `确认删除“${confirmDelete.entries[0].name}”？`
              : `确认删除所选 ${confirmDelete.entries.length} 项？`}
          </p>
          {confirmDelete.entries.some((item) => item.type === 'directory') && (
            <p className="mt-0.5 text-[11px] text-slate-500">文件夹将递归删除其全部内容</p>
          )}
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={deleting}
              onClick={() => setConfirmDelete(null)}
              className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              className="rounded bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {deleting ? '删除中...' : '确认'}
            </button>
          </div>
        </div>
      )}

      {/* Inline File Preview Modal */}
      {preview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
          <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl">
            <div className="fs-header flex items-center justify-between px-4 py-3 text-sm">
              <span className="truncate font-mono font-semibold text-slate-900">
                {preview.path} ({formatBytes(preview.size)})
              </span>
              <button
                type="button"
                onClick={() => setPreview(null)}
                className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto bg-slate-50 p-4">
              {preview.isImage && preview.base64 ? (
                <img
                  src={`data:${preview.mimeType};base64,${preview.base64}`}
                  alt={preview.path}
                  className="max-h-[70vh] rounded border border-slate-200"
                />
              ) : preview.isText ? (
                <pre className="whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-slate-900">
                  {preview.textContent}
                </pre>
              ) : (
                <div className="py-8 text-center text-sm text-slate-600">
                  二进制文件 ({preview.mimeType}) 不支持文本预览，请直接点击下载查看。
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
