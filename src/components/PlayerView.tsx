import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  RotateCcw,
  SkipBack,
  SkipForward,
  Lock,
  Maximize2,
  Minimize2,
  MonitorPlay,
  FolderOpen,
  ChevronRight,
  Wrench,
  Clock,
  ZoomIn,
  ZoomOut,
  Repeat,
} from 'lucide-react';
import type { AppSettings, DramaFolder, UserProfile } from '../types/vault';
import {
  formatCountdownKm,
  getDriveFilePreviewUrl,
  getDriveFolderEmbedUrl,
  parseDurationToSeconds,
} from '../lib/driveUtils';
import { DEFAULT_LOGO_URL } from '../lib/defaults';
import { PosterImage } from './PosterImage';

type AspectMode = '16:9' | '4:3' | 'full';

const ZOOM_STEPS = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2];
const AUTO_NEXT_COUNTDOWN_SEC = 5;
const PREFS_KEY = 'kdv_player_prefs_v1';
const WATERMARK_INTERVAL_MS = 60_000;

// Subtle lower-area safe positions (starts lower-center, never collides with top-right logo)
const BRAND_WATERMARK_POSITIONS: ReadonlyArray<{ left: string; bottom: string }> = [
  { left: '50%', bottom: '12%' },
  { left: '26%', bottom: '14%' },
  { left: '74%', bottom: '14%' },
  { left: '50%', bottom: '22%' },
  { left: '30%', bottom: '24%' },
  { left: '70%', bottom: '24%' },
  { left: '50%', bottom: '16%' },
];

function formatElapsedTime(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function readPlayerPrefs(): { autoPlay: boolean; aspectMode: AspectMode } {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { autoPlay: true, aspectMode: '4:3' };
    const parsed = JSON.parse(raw) as Partial<{ autoPlay: boolean; aspectMode: AspectMode }>;
    const aspect: AspectMode =
      parsed.aspectMode === '16:9' || parsed.aspectMode === '4:3' || parsed.aspectMode === 'full'
        ? parsed.aspectMode
        : '4:3';
    return {
      autoPlay: typeof parsed.autoPlay === 'boolean' ? parsed.autoPlay : true,
      aspectMode: aspect,
    };
  } catch {
    return { autoPlay: true, aspectMode: '4:3' };
  }
}

interface PlayerViewProps {
  folder: DramaFolder | null;
  allFolders: DramaFolder[];
  currentUser: UserProfile;
  settings: AppSettings;
  isAdmin: boolean;
  serverNowMs: number;
  deviceBlocked?: boolean;
  boundDeviceLabel?: string;
  keyBlockedReason?: string;
  onSelectFolder: (folder: DramaFolder) => void;
  onGoToPlans: () => void;
  onGoToRedeem: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function PlayerView({
  folder,
  allFolders,
  currentUser,
  settings,
  isAdmin,
  serverNowMs,
  deviceBlocked = false,
  boundDeviceLabel = '',
  keyBlockedReason = '',
  onSelectFolder,
  onGoToPlans,
  onGoToRedeem,
  onNotify,
}: PlayerViewProps) {
  const initialPrefs = useMemo(() => readPlayerPrefs(), []);
  const activeFolder = folder || allFolders[0] || null;
  const [episodeIndex, setEpisodeIndex] = useState(0);
  const [sourceMode, setSourceMode] = useState<'episode' | 'folder'>('episode');
  const [folderGridMode, setFolderGridMode] = useState<'grid' | 'list'>('grid');
  const [theaterMode, setTheaterMode] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [cssFullscreen, setCssFullscreen] = useState(false);
  const [aspectMode, setAspectMode] = useState<AspectMode>(initialPrefs.aspectMode);
  const [videoZoom, setVideoZoom] = useState(1);
  const [autoPlay, setAutoPlay] = useState(initialPrefs.autoPlay);
  const [autoNextCountdown, setAutoNextCountdown] = useState<number | null>(null);

  // Explicit playback state: starts false (waiting) so timer stays at 00:00 until user starts playback
  const [hasStarted, setHasStarted] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [isStopped, setIsStopped] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [brandWatermarkIdx, setBrandWatermarkIdx] = useState(0);

  const pendingAutoStartRef = useRef(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const appLogoUrl = settings.logoUrl?.trim() ? settings.logoUrl : DEFAULT_LOGO_URL;

  // Persist player preferences (autoPlay & aspectMode)
  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ autoPlay, aspectMode }));
    } catch {
      // Ignore storage errors
    }
  }, [autoPlay, aspectMode]);

  // Reset when changing drama folder
  useEffect(() => {
    setEpisodeIndex(0);
    setAutoNextCountdown(null);
    setHasStarted(false);
    setIsPaused(false);
    setIsStopped(false);
    setElapsedSec(0);
    setVideoZoom(1);
    pendingAutoStartRef.current = false;
    if (activeFolder?.driveViewMode) {
      setFolderGridMode(activeFolder.driveViewMode);
    }
    if (activeFolder && activeFolder.episodes.length === 0 && activeFolder.driveFolderId) {
      setSourceMode('folder');
    } else {
      setSourceMode('episode');
    }
  }, [activeFolder?.id]);

  // Reset playback timer when changing episode or source mode
  useEffect(() => {
    const shouldAutoStart = pendingAutoStartRef.current;
    pendingAutoStartRef.current = false;
    setAutoNextCountdown(null);
    setIsPaused(false);
    setIsStopped(false);
    setElapsedSec(0);
    if (sourceMode === 'episode' && shouldAutoStart) {
      setHasStarted(true);
    } else {
      setHasStarted(false);
    }
  }, [episodeIndex, sourceMode]);

  const currentEpisode = activeFolder?.episodes[episodeIndex] || activeFolder?.episodes[0];
  const episodeDurationSec = useMemo(
    () => parseDurationToSeconds(currentEpisode?.durationLabel),
    [currentEpisode?.durationLabel]
  );
  const hasPrevEpisode = episodeIndex > 0;
  const hasNextEpisode = activeFolder ? episodeIndex < activeFolder.episodes.length - 1 : false;
  const maintenanceLocked = settings.maintenanceMode && !isAdmin;
  const isActuallyPlaying =
    sourceMode === 'episode' && hasStarted && !isPaused && !isStopped && !maintenanceLocked;

  // Live mm:ss video timer — strictly ticks ONLY when playback has actually started and is not paused/stopped
  useEffect(() => {
    if (!isActuallyPlaying) return;
    const timerId = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timerId);
  }, [isActuallyPlaying]);

  // Auto-Next trigger when configured episode duration finishes while autoPlay is ON
  useEffect(() => {
    if (
      !autoPlay ||
      !isActuallyPlaying ||
      !hasNextEpisode ||
      episodeDurationSec <= 0 ||
      autoNextCountdown !== null
    ) {
      return;
    }
    if (elapsedSec >= episodeDurationSec) {
      setAutoNextCountdown(AUTO_NEXT_COUNTDOWN_SEC);
    }
  }, [
    autoPlay,
    isActuallyPlaying,
    hasNextEpisode,
    episodeDurationSec,
    elapsedSec,
    autoNextCountdown,
  ]);

  // Auto-Next countdown ticker -> advances to next episode automatically
  useEffect(() => {
    if (autoNextCountdown === null) return;
    if (!autoPlay || !hasNextEpisode || !isActuallyPlaying) {
      setAutoNextCountdown(null);
      return;
    }
    if (autoNextCountdown <= 0) {
      pendingAutoStartRef.current = true;
      setAutoNextCountdown(null);
      setEpisodeIndex((prev) => prev + 1);
      setSourceMode('episode');
      setReloadNonce((n) => n + 1);
      onNotify('កំពុងចាក់ភាគបន្ទាប់ដោយស្វ័យប្រវត្ត...', 'info');
      return;
    }
    const id = window.setTimeout(() => {
      setAutoNextCountdown((prev) => (prev === null ? null : prev - 1));
    }, 1000);
    return () => window.clearTimeout(id);
  }, [autoNextCountdown, autoPlay, hasNextEpisode, isActuallyPlaying, onNotify]);

  // Randomly reposition subtle website-name copyright mark every 1 minute while video/folder is active
  const showBrandWatermark =
    !maintenanceLocked &&
    ((sourceMode === 'episode' && isActuallyPlaying) || (sourceMode === 'folder' && Boolean(activeFolder?.driveFolderId)));

  useEffect(() => {
    if (!showBrandWatermark) return;
    const id = window.setInterval(() => {
      setBrandWatermarkIdx((prev) => {
        if (BRAND_WATERMARK_POSITIONS.length <= 1) return 0;
        let next = Math.floor(Math.random() * BRAND_WATERMARK_POSITIONS.length);
        if (next === prev) next = (prev + 1) % BRAND_WATERMARK_POSITIONS.length;
        return next;
      });
    }, WATERMARK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [showBrandWatermark]);

  // Best-effort Anti-Copy / Anti-Download keyboard protection + Escape exits CSS fullscreen
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && cssFullscreen) {
        setCssFullscreen(false);
        return;
      }
      const key = e.key.toLowerCase();
      if (
        e.key === 'F12' ||
        (e.ctrlKey && (key === 's' || key === 'u')) ||
        (e.metaKey && (key === 's' || key === 'u')) ||
        (e.ctrlKey && e.shiftKey && (key === 'i' || key === 'j' || key === 'c')) ||
        (e.metaKey && e.altKey && (key === 'i' || key === 'j' || key === 'c'))
      ) {
        e.preventDefault();
        e.stopPropagation();
        onNotify('មុខងារនេះត្រូវបានការពារដើម្បីរក្សាសិទ្ធិវីដេអូ។', 'info');
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onNotify, cssFullscreen]);

  // Lock body scroll during CSS fullscreen on mobile
  useEffect(() => {
    if (!cssFullscreen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [cssFullscreen]);

  useEffect(() => {
    const handleFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  if (!activeFolder) {
    return (
      <div className="bg-[#111318] border border-white/10 rounded-xl p-10 text-center space-y-3">
        <p className="text-lg font-semibold text-[#F4F1EA]">មិនទាន់មានថតរឿងសម្រាប់ទស្សនាទេ</p>
        <p className="text-sm text-[#9A9890]">សូមរង់ចាំអ្នកគ្រប់គ្រងបន្ថែមរឿងភាគថ្មីៗ។</p>
      </div>
    );
  }

  const timer = formatCountdownKm(currentUser.expiresAt, serverNowMs);
  const isAccessAllowed =
    isAdmin || (timer.active && !currentUser.banned && !deviceBlocked && !keyBlockedReason);

  const videoEmbedUrl = currentEpisode?.driveFileId
    ? getDriveFilePreviewUrl(currentEpisode.driveFileId, hasStarted && !isPaused && !isStopped)
    : '';
  const folderEmbedUrl = activeFolder.driveFolderId
    ? getDriveFolderEmbedUrl(activeFolder.driveFolderId, folderGridMode)
    : '';

  const isAnyFullscreen = isFullscreen || cssFullscreen;

  const handleToggleFullscreen = async () => {
    if (isFullscreen) {
      try {
        await document.exitFullscreen();
      } catch {
        setCssFullscreen(false);
      }
      return;
    }
    if (cssFullscreen) {
      setCssFullscreen(false);
      return;
    }
    if (stageRef.current?.requestFullscreen) {
      try {
        await stageRef.current.requestFullscreen();
        return;
      } catch {
        // Fallback to reliable CSS fullscreen for mobile browsers / iframes
      }
    }
    setCssFullscreen(true);
  };

  const handleStartPlayback = () => {
    setIsStopped(false);
    setIsPaused(false);
    setHasStarted(true);
    setAutoNextCountdown(null);
  };

  const handleTogglePause = () => {
    if (!hasStarted || isStopped) {
      handleStartPlayback();
      return;
    }
    setIsPaused((prev) => !prev);
  };

  const handleStop = () => {
    setIsStopped(true);
    setIsPaused(false);
    setHasStarted(false);
    setElapsedSec(0);
    setAutoNextCountdown(null);
  };

  const handleReplay = () => {
    setIsStopped(false);
    setIsPaused(false);
    setHasStarted(true);
    setElapsedSec(0);
    setAutoNextCountdown(null);
    setReloadNonce((n) => n + 1);
    onNotify('កំពុងចាក់វីដេអូឡើងវិញ...', 'info');
  };

  const handleSelectEpisode = (idx: number) => {
    if (idx === episodeIndex && sourceMode === 'episode') {
      pendingAutoStartRef.current = false;
      setAutoNextCountdown(null);
      setIsStopped(false);
      setIsPaused(false);
      setHasStarted(true);
      setElapsedSec(0);
      setReloadNonce((n) => n + 1);
      return;
    }
    pendingAutoStartRef.current = autoPlay;
    setEpisodeIndex(idx);
    setSourceMode('episode');
    setAutoNextCountdown(null);
    setReloadNonce((n) => n + 1);
  };

  const handlePrevEpisode = () => {
    if (hasPrevEpisode) {
      handleSelectEpisode(episodeIndex - 1);
    }
  };

  const handleNextEpisode = () => {
    if (hasNextEpisode) {
      handleSelectEpisode(episodeIndex + 1);
    }
  };

  const handleZoomOut = () => {
    setVideoZoom((current) => {
      const idx = ZOOM_STEPS.findIndex((s) => s >= current - 0.001);
      if (idx <= 0) return ZOOM_STEPS[0];
      return ZOOM_STEPS[idx - 1];
    });
  };

  const handleZoomIn = () => {
    setVideoZoom((current) => {
      const idx = ZOOM_STEPS.findIndex((s) => s > current + 0.001);
      if (idx === -1) return ZOOM_STEPS[ZOOM_STEPS.length - 1];
      return ZOOM_STEPS[idx];
    });
  };

  const handleResetZoom = () => setVideoZoom(1);

  const stageAspectClass = isAnyFullscreen
    ? 'w-full h-full'
    : aspectMode === '16:9'
    ? 'aspect-video w-full'
    : aspectMode === '4:3'
    ? 'aspect-[4/3] sm:aspect-[16/10] w-full'
    : theaterMode
    ? 'h-[72vh] min-h-[420px] w-full'
    : 'h-[58vh] min-h-[360px] sm:h-auto sm:aspect-[16/9] w-full';

  const statusLabel = !hasStarted
    ? 'រង់ចាំចាក់'
    : isStopped
    ? 'បានបញ្ឈប់'
    : isPaused
    ? 'ផ្អាក'
    : 'កំពុងចាក់';

  return (
    <div
      className={`space-y-4 sm:space-y-6 select-none ${theaterMode ? 'max-w-none' : 'max-w-7xl mx-auto'}`}
      onContextMenu={(e) => {
        e.preventDefault();
        onNotify('ការចុចម៉ៅស្តាំត្រូវបានបិទនៅលើផ្ទាំងទស្សនា។', 'info');
      }}
      onDragStart={(e) => e.preventDefault()}
    >
      {/* Clean Header & Non-Clipping Toolbar */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2 text-xs text-[#9A9890]">
            <span>{activeFolder.genre || 'រឿងភាគ'}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{activeFolder.episodes.length} ភាគ</span>
            <span aria-hidden="true">·</span>
            <span className={isAccessAllowed ? 'text-[#D4A24C]' : ''}>
              {isAccessAllowed ? 'បើកដំណើរការ' : 'ជាប់សោ'}
            </span>
          </div>
          <h2 className="text-xl sm:text-2xl md:text-3xl font-bold text-[#F4F1EA] leading-tight">
            {activeFolder.khmerTitle || activeFolder.title}
          </h2>
          {activeFolder.englishTitle && (
            <p className="text-xs sm:text-sm text-[#9A9890]">{activeFolder.englishTitle}</p>
          )}
        </div>

        {/* Always fits symmetrically on mobile & desktop — never clips Fullscreen */}
        <div className="flex items-center justify-between md:justify-end gap-2 w-full md:w-auto shrink-0">
          <div className="inline-flex items-center p-1 rounded-xl bg-[#111318] border border-white/10 shrink-0">
            <button
              type="button"
              onClick={() => setSourceMode('episode')}
              className={`min-h-[34px] px-3 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                sourceMode === 'episode'
                  ? 'bg-[#D4A24C] text-[#090A0D] font-semibold'
                  : 'text-[#9A9890] hover:text-[#F4F1EA]'
              }`}
            >
              <MonitorPlay className="w-3.5 h-3.5 shrink-0" />
              <span>តាមភាគ</span>
            </button>

            {activeFolder.driveFolderId && (
              <button
                type="button"
                onClick={() => setSourceMode('folder')}
                className={`min-h-[34px] px-3 rounded-lg text-xs font-medium flex items-center gap-1.5 whitespace-nowrap transition-colors ${
                  sourceMode === 'folder'
                    ? 'bg-[#D4A24C] text-[#090A0D] font-semibold'
                    : 'text-[#9A9890] hover:text-[#F4F1EA]'
                }`}
              >
                <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                <span>ថត Drive</span>
              </button>
            )}
          </div>

          <div className="inline-flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setTheaterMode((v) => !v)}
              title={theaterMode ? 'បិទ Theater Mode' : 'បើក Theater Mode'}
              className={`hidden sm:inline-flex items-center min-h-[42px] px-3.5 rounded-xl border text-xs font-medium whitespace-nowrap transition-colors ${
                theaterMode
                  ? 'bg-[#D4A24C]/15 border-[#D4A24C]/50 text-[#D4A24C]'
                  : 'bg-[#111318] border-white/10 hover:bg-white/5 text-[#F4F1EA]'
              }`}
            >
              <span>{theaterMode ? 'ធម្មតា' : 'Theater'}</span>
            </button>

            <button
              type="button"
              onClick={handleToggleFullscreen}
              title="ពេញអេក្រង់ (Fullscreen)"
              aria-label="Fullscreen"
              className="min-h-[42px] px-3 rounded-xl bg-[#111318] border border-white/10 hover:bg-white/5 text-xs font-medium text-[#F4F1EA] flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors"
            >
              {isAnyFullscreen ? <Minimize2 className="w-4 h-4 shrink-0" /> : <Maximize2 className="w-4 h-4 shrink-0" />}
              <span>ពេញអេក្រង់</span>
            </button>
          </div>
        </div>
      </div>

      <div className={`grid gap-4 sm:gap-6 ${theaterMode ? 'grid-cols-1' : 'lg:grid-cols-[1fr_320px]'}`}>
        <div className="space-y-3 sm:space-y-4 min-w-0">
          {/* Symmetrical Standard Media Frame — aligned cleanly with toolbar & controls */}
          <div
            ref={stageRef}
            className={
              cssFullscreen
                ? 'fixed inset-0 z-[100] bg-black overflow-hidden flex items-center justify-center'
                : `relative ${stageAspectClass} bg-[#050608] border border-white/10 rounded-2xl overflow-hidden shadow-[0_14px_40px_rgba(0,0,0,0.5)]`
            }
          >
            {cssFullscreen && (
              <div className="absolute top-2.5 left-2.5 z-40 flex items-center gap-1.5 bg-black/70 backdrop-blur-sm border border-white/15 rounded-lg p-1">
                <button
                  type="button"
                  onClick={handleToggleFullscreen}
                  className="min-h-[34px] px-2.5 rounded-md bg-white/10 hover:bg-white/20 text-xs font-medium text-[#F4F1EA] flex items-center gap-1.5"
                >
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>ចាកចេញ</span>
                </button>
                <button
                  type="button"
                  onClick={handleZoomOut}
                  aria-label="Zoom out"
                  className="min-h-[34px] min-w-[32px] rounded-md hover:bg-white/15 text-[#F4F1EA] flex items-center justify-center"
                >
                  <ZoomOut className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleResetZoom}
                  className="min-h-[34px] px-1.5 text-[11px] font-mono tabular-nums text-[#D4A24C]"
                >
                  {Math.round(videoZoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={handleZoomIn}
                  aria-label="Zoom in"
                  className="min-h-[34px] min-w-[32px] rounded-md hover:bg-white/15 text-[#F4F1EA] flex items-center justify-center"
                >
                  <ZoomIn className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {maintenanceLocked ? (
              <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#090A0D]/95 p-6 text-center gap-4">
                <Wrench className="w-10 h-10 text-[#D4A24C]" strokeWidth={1.5} />
                <div className="space-y-1.5 max-w-md">
                  <h3 className="text-xl font-bold text-[#F4F1EA]">ប្រព័ន្ធកំពុងថែទាំ</h3>
                  <p className="text-sm text-[#9A9890] leading-relaxed">
                    {settings.maintenanceMessage}
                  </p>
                </div>
              </div>
            ) : !isAccessAllowed ? (
              <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#090A0D]/92 p-6 text-center">
                <PosterImage
                  src={activeFolder.thumbnailUrl}
                  alt={activeFolder.khmerTitle}
                  title={activeFolder.khmerTitle}
                  className="absolute inset-0 w-full h-full opacity-20"
                />
                <div className="relative z-10 flex flex-col items-center gap-4 max-w-md">
                  <Lock className="w-10 h-10 text-[#D4A24C]" strokeWidth={1.5} />
                  <h3 className="text-xl font-bold text-[#F4F1EA]">
                    {currentUser.banned
                      ? 'គណនីរបស់អ្នកត្រូវបានផ្អាកបណ្ដោះអាសន្ន'
                      : keyBlockedReason
                      ? 'License Key របស់អ្នកត្រូវបានផ្អាក ឬដកហូត'
                      : deviceBlocked
                      ? 'គណនីនេះភ្ជាប់ជាមួយឧបករណ៍ផ្សេង'
                      : 'ម៉ោងទស្សនារបស់អ្នកបានផុតកំណត់'}
                  </h3>
                  <p className="text-sm text-[#9A9890]">
                    {currentUser.banned
                      ? 'សូមទាក់ទងអ្នកគ្រប់គ្រងប្រព័ន្ធដើម្បីបើកគណនីឡើងវិញ។'
                      : keyBlockedReason
                      ? keyBlockedReason
                      : deviceBlocked
                      ? `គណនីត្រូវបានចងភ្ជាប់ជាមួយ ${boundDeviceLabel || 'ឧបករណ៍ផ្សេង'}។ សូមទាក់ទង Admin ដើម្បី Reset Device Binding។`
                      : 'សូមទិញកញ្ចប់សមាជិកភាពពីកាបូបលុយ ឬបញ្ចូល Key ដើម្បីដោះសោទស្សនារឿងភាគភ្លាមៗ។'}
                  </p>
                  {!currentUser.banned && !deviceBlocked && !keyBlockedReason && (
                    <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                      <button
                        type="button"
                        onClick={onGoToPlans}
                        className="min-h-[44px] px-5 rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] text-[#090A0D] text-sm font-semibold transition-colors"
                      >
                        ទិញកញ្ចប់ទស្សនា
                      </button>
                      <button
                        type="button"
                        onClick={onGoToRedeem}
                        className="min-h-[44px] px-5 rounded-lg bg-[#171A21] hover:bg-white/10 border border-white/10 text-[#F4F1EA] text-sm font-medium transition-colors"
                      >
                        បញ្ចូល Key (Paste)
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : sourceMode === 'folder' && folderEmbedUrl ? (
              <>
                <div
                  className="w-full h-full origin-center transition-transform duration-200"
                  style={{ transform: `scale(${videoZoom})` }}
                >
                  <iframe
                    key={`${activeFolder.id}-${folderGridMode}-${reloadNonce}`}
                    src={folderEmbedUrl}
                    title={activeFolder.khmerTitle}
                    className="w-full h-full border-0 bg-[#111318]"
                    allow="autoplay; fullscreen"
                    sandbox="allow-scripts allow-same-origin allow-presentation"
                  />
                </div>
                {/* Small clean borderless logo covering Drive pop-out button */}
                <button
                  type="button"
                  aria-label="Protected by app branding"
                  className="absolute top-2 right-2 w-7 h-7 sm:w-8 sm:h-8 z-30 rounded-lg bg-white/95 p-[2px] flex items-center justify-center overflow-hidden cursor-not-allowed touch-none select-none shadow-sm"
                  onContextMenu={(e) => e.preventDefault()}
                  onTouchStart={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onNotify('តំបន់ទាញយក និងបើកតំណខាងក្រៅត្រូវបានការពារ។', 'info');
                  }}
                >
                  <img
                    src={appLogoUrl}
                    alt={settings.appName}
                    className="w-full h-full object-contain pointer-events-none"
                  />
                </button>
              </>
            ) : videoEmbedUrl ? (
              !hasStarted || isStopped || isPaused ? (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#090A0D] p-6 text-center">
                  <PosterImage
                    src={activeFolder.thumbnailUrl}
                    alt={activeFolder.khmerTitle}
                    title={activeFolder.khmerTitle}
                    className="absolute inset-0 w-full h-full object-cover opacity-45"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#090A0D]/90 via-[#090A0D]/45 to-[#090A0D]/60" />
                  <div className="relative z-10 flex flex-col items-center gap-3">
                    <button
                      type="button"
                      onClick={handleStartPlayback}
                      className="w-16 h-16 rounded-full bg-[#D4A24C] hover:bg-[#E5B869] text-[#090A0D] flex items-center justify-center shadow-[0_10px_30px_rgba(212,162,76,0.4)] transition-transform active:scale-95"
                      aria-label="ចាក់វីដេអូ"
                    >
                      <Play className="w-7 h-7 fill-current ml-0.5" />
                    </button>
                    <p className="text-sm font-semibold text-[#F4F1EA]">
                      {isStopped
                        ? 'បានបញ្ឈប់វីដេអូ'
                        : isPaused
                        ? 'បានផ្អាកវីដេអូ'
                        : 'ចុចដើម្បីចាក់វីដេអូ'}
                    </p>
                    <p className="text-xs text-[#F4F1EA]/80 tabular-nums">
                      {currentEpisode?.title || activeFolder.khmerTitle}
                      {' · '}
                      <span className="font-mono text-[#D4A24C] font-semibold">
                        {formatElapsedTime(elapsedSec)}
                        {currentEpisode?.durationLabel ? ` / ${currentEpisode.durationLabel}` : ''}
                      </span>
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  <div
                    className="w-full h-full origin-center transition-transform duration-200"
                    style={{ transform: `scale(${videoZoom})` }}
                  >
                    <iframe
                      key={`${currentEpisode?.id}-${videoEmbedUrl}-${reloadNonce}`}
                      src={videoEmbedUrl}
                      title={currentEpisode?.title || activeFolder.khmerTitle}
                      className="w-full h-full border-0 bg-black"
                      allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
                      sandbox="allow-scripts allow-same-origin allow-presentation"
                      referrerPolicy="no-referrer"
                      allowFullScreen
                    />
                  </div>
                  {/* Small clean borderless logo covering Drive pop-out button */}
                  <button
                    type="button"
                    aria-label="Protected by app branding"
                    className="absolute top-2 right-2 w-7 h-7 sm:w-8 sm:h-8 z-30 rounded-lg bg-white/95 p-[2px] flex items-center justify-center overflow-hidden cursor-not-allowed touch-none select-none shadow-sm"
                    onContextMenu={(e) => e.preventDefault()}
                    onTouchStart={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onNotify('ការទាញយក និងបើកតំណខាងក្រៅត្រូវបានបិទ។', 'info');
                    }}
                  >
                    <img
                      src={appLogoUrl}
                      alt={settings.appName}
                      className="w-full h-full object-contain pointer-events-none"
                    />
                  </button>
                </>
              )
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#0D0F14] p-6 text-center">
                <PosterImage
                  src={activeFolder.thumbnailUrl}
                  alt={activeFolder.khmerTitle}
                  title={activeFolder.khmerTitle}
                  className="absolute inset-0 w-full h-full opacity-25"
                />
                <div className="relative z-10 flex flex-col items-center gap-2 max-w-md">
                  <Play className="w-10 h-10 text-[#D4A24C]" strokeWidth={1.5} />
                  <p className="text-base font-semibold text-[#F4F1EA]">
                    ភាគនេះមិនទាន់ភ្ជាប់តំណ Google Drive ទេ
                  </p>
                  <p className="text-xs text-[#9A9890]">
                    អ្នកគ្រប់គ្រងអាចបិទភ្ជាប់តំណ Google Drive File ឬ Folder ដោយមិនចាំបាច់មាន Drive API Key ទេ។
                  </p>
                </div>
              </div>
            )}

            {showBrandWatermark && isAccessAllowed && settings.appName && (
              <span
                aria-hidden="true"
                className="pointer-events-none select-none absolute z-20 -translate-x-1/2 text-[11px] sm:text-xs font-medium tracking-wide text-white/40 drop-shadow-[0_1px_2px_rgba(0,0,0,0.65)] whitespace-nowrap transition-all duration-700 ease-in-out"
                style={{
                  left: BRAND_WATERMARK_POSITIONS[brandWatermarkIdx]?.left || '50%',
                  bottom: BRAND_WATERMARK_POSITIONS[brandWatermarkIdx]?.bottom || '12%',
                }}
              >
                {settings.appName}
              </span>
            )}

            {autoNextCountdown !== null && hasNextEpisode && isAccessAllowed && (
              <div className="absolute bottom-3 right-3 z-40 bg-[#111318]/95 border border-[#D4A24C]/45 rounded-xl p-3.5 max-w-[260px] space-y-2.5 shadow-xl">
                <div>
                  <p className="text-[11px] text-[#D4A24C] font-medium tabular-nums">
                    ភាគបន្ទាប់ក្នុង {autoNextCountdown} វិនាទី
                  </p>
                  <p className="text-sm font-semibold text-[#F4F1EA] mt-0.5 truncate">
                    {activeFolder.episodes[episodeIndex + 1]?.title}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handleNextEpisode}
                    className="flex-1 min-h-[36px] px-3 rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] text-[#090A0D] text-xs font-semibold flex items-center justify-center gap-1.5"
                  >
                    <SkipForward className="w-3.5 h-3.5" />
                    <span>ចាក់ឥឡូវ</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAutoNextCountdown(null)}
                    className="min-h-[36px] px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-[#F4F1EA]"
                  >
                    បោះបង់
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Standard Balanced Media Controls Card */}
          {sourceMode === 'episode' && isAccessAllowed && !maintenanceLocked && (
            <div className="bg-[#111318] border border-white/10 rounded-2xl p-3.5 sm:px-5 sm:py-4 space-y-3">
              {/* Row 1: Time & Episode Metadata */}
              <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[#D4A24C] shrink-0">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span>{formatElapsedTime(elapsedSec)}</span>
                  <span className="text-[#9A9890] font-normal">
                    / {currentEpisode?.durationLabel || 'HD'}
                  </span>
                </span>

                <div className="flex items-center gap-1.5 text-[#9A9890] min-w-0">
                  <span className="text-[#F4F1EA] font-medium truncate">
                    {currentEpisode?.title || `ភាគ ${String(episodeIndex + 1).padStart(2, '0')}`}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0">
                    {String(episodeIndex + 1).padStart(2, '0')}/{String(Math.max(1, activeFolder.episodes.length)).padStart(2, '0')}
                  </span>
                  <span aria-hidden="true" className="hidden sm:inline">·</span>
                  <span className="hidden sm:inline shrink-0">{statusLabel}</span>
                </div>
              </div>

              {/* Row 2: Centered Symmetrical Transport Buttons */}
              <div className="grid grid-cols-5 gap-2 sm:flex sm:items-center sm:justify-center sm:gap-2.5">
                <button
                  type="button"
                  onClick={handlePrevEpisode}
                  disabled={!hasPrevEpisode}
                  title="ភាគមុន (Previous)"
                  className="min-h-[44px] sm:px-3.5 rounded-xl bg-[#171A21] hover:bg-white/10 disabled:opacity-35 disabled:hover:bg-[#171A21] border border-white/10 text-xs font-medium text-[#F4F1EA] flex items-center justify-center gap-1.5 transition-colors"
                >
                  <SkipBack className="w-4 h-4 shrink-0" />
                  <span className="hidden md:inline">មុន</span>
                </button>

                <button
                  type="button"
                  onClick={handleReplay}
                  title="ចាក់ឡើងវិញ (Replay)"
                  className="min-h-[44px] sm:px-3.5 rounded-xl bg-[#171A21] hover:bg-white/10 border border-white/10 text-xs font-medium text-[#F4F1EA] flex items-center justify-center gap-1.5 transition-colors"
                >
                  <RotateCcw className="w-4 h-4 shrink-0" />
                  <span className="hidden md:inline">ឡើងវិញ</span>
                </button>

                <button
                  type="button"
                  onClick={handleTogglePause}
                  title={isActuallyPlaying ? 'ផ្អាក (Pause)' : 'ចាក់ (Play)'}
                  className="min-h-[44px] sm:px-6 rounded-xl bg-[#D4A24C] hover:bg-[#E5B869] text-[#090A0D] text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm transition-colors"
                >
                  {isActuallyPlaying ? (
                    <>
                      <Pause className="w-4 h-4 fill-current shrink-0" />
                      <span className="hidden sm:inline">ផ្អាក</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-4 h-4 fill-current shrink-0" />
                      <span className="hidden sm:inline">ចាក់</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleStop}
                  disabled={!hasStarted && isStopped}
                  title="បញ្ឈប់ (Stop)"
                  className="min-h-[44px] sm:px-3.5 rounded-xl bg-[#171A21] hover:bg-red-500/15 hover:border-red-500/35 disabled:opacity-35 border border-white/10 text-xs font-medium text-[#F4F1EA] flex items-center justify-center gap-1.5 transition-colors"
                >
                  <Square className="w-3.5 h-3.5 fill-current shrink-0" />
                  <span className="hidden md:inline">បញ្ឈប់</span>
                </button>

                <button
                  type="button"
                  onClick={handleNextEpisode}
                  disabled={!hasNextEpisode}
                  title="ភាគបន្ទាប់ (Next)"
                  className="min-h-[44px] sm:px-3.5 rounded-xl bg-[#171A21] hover:bg-white/10 disabled:opacity-35 disabled:hover:bg-[#171A21] border border-white/10 text-xs font-medium text-[#F4F1EA] flex items-center justify-center gap-1.5 transition-colors"
                >
                  <span className="hidden md:inline">បន្ទាប់</span>
                  <SkipForward className="w-4 h-4 shrink-0" />
                </button>
              </div>

              {/* Row 3: Clean Utility Row — Aspect Ratio, Zoom, Auto-Play */}
              <div className="pt-3 border-t border-white/10 flex items-center justify-between gap-1.5 sm:gap-2 flex-wrap sm:flex-nowrap">
                {/* Aspect Ratio / Frame size */}
                <div className="inline-flex items-center p-0.5 rounded-lg bg-[#090A0D] border border-white/10 shrink-0">
                  {(['16:9', '4:3', 'full'] as AspectMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setAspectMode(mode)}
                      className={`min-h-[30px] px-2 sm:px-2.5 rounded-md text-[11px] font-medium whitespace-nowrap transition-colors ${
                        aspectMode === mode
                          ? 'bg-white/15 text-[#D4A24C] font-semibold'
                          : 'text-[#9A9890] hover:text-[#F4F1EA]'
                      }`}
                    >
                      {mode === 'full' ? 'ពេញ' : mode}
                    </button>
                  ))}
                </div>

                {/* Zoom In / Out controls */}
                <div className="inline-flex items-center bg-[#090A0D] border border-white/10 rounded-lg p-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleZoomOut}
                    disabled={videoZoom <= ZOOM_STEPS[0]}
                    title="បង្រួមវីដេអូ (Zoom Out)"
                    aria-label="Zoom out"
                    className="min-h-[30px] min-w-[26px] sm:min-w-[28px] rounded-md hover:bg-white/10 disabled:opacity-30 text-[#F4F1EA] flex items-center justify-center transition-colors"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={handleResetZoom}
                    title="កំណត់ទំហំដើម 100%"
                    className="min-h-[30px] px-1 text-[11px] font-mono tabular-nums text-[#F4F1EA] hover:text-[#D4A24C] transition-colors"
                  >
                    {Math.round(videoZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    onClick={handleZoomIn}
                    disabled={videoZoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
                    title="ពង្រីកវីដេអូ (Zoom In)"
                    aria-label="Zoom in"
                    className="min-h-[30px] min-w-[26px] sm:min-w-[28px] rounded-md hover:bg-white/10 disabled:opacity-30 text-[#F4F1EA] flex items-center justify-center transition-colors"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Auto-Play / Auto-Next toggle */}
                <button
                  type="button"
                  onClick={() => {
                    setAutoPlay((prev) => {
                      const next = !prev;
                      onNotify(
                        next
                          ? 'បានបើកការចាក់ភាគបន្ទាប់ដោយស្វ័យប្រវត្ត។'
                          : 'បានបិទការចាក់ដោយស្វ័យប្រវត្ត។',
                        'info'
                      );
                      return next;
                    });
                  }}
                  title="ចាក់វីដេអូ និងភាគបន្ទាប់ដោយស្វ័យប្រវត្ត"
                  className={`min-h-[34px] px-2 sm:px-2.5 rounded-lg border text-[11px] font-medium flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors ${
                    autoPlay
                      ? 'bg-[#D4A24C]/15 border-[#D4A24C]/50 text-[#D4A24C]'
                      : 'bg-[#090A0D] border-white/10 text-[#9A9890] hover:text-[#F4F1EA]'
                  }`}
                >
                  <Repeat className="w-3.5 h-3.5 shrink-0" />
                  <span>ស្វ័យប្រវត្ត</span>
                </button>
              </div>
            </div>
          )}

          {/* Synopsis / Folder Grid Switcher */}
          {(activeFolder.synopsis || (sourceMode === 'folder' && activeFolder.driveFolderId)) && (
            <div className="flex flex-wrap items-center justify-between gap-3 bg-[#111318] border border-white/10 rounded-xl px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#F4F1EA] truncate">
                  {sourceMode === 'folder'
                    ? 'កំពុងបង្ហាញថត Google Drive'
                    : activeFolder.khmerTitle}
                </p>
                {activeFolder.synopsis && (
                  <p className="text-xs text-[#9A9890] mt-0.5 leading-relaxed">{activeFolder.synopsis}</p>
                )}
              </div>
              {sourceMode === 'folder' && activeFolder.driveFolderId && (
                <div className="flex items-center bg-[#090A0D] border border-white/10 rounded-lg p-1 gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setFolderGridMode('grid')}
                    className={`px-2.5 py-1 text-xs rounded-md ${
                      folderGridMode === 'grid'
                        ? 'bg-[#D4A24C] text-[#090A0D] font-semibold'
                        : 'text-[#9A9890] hover:text-[#F4F1EA]'
                    }`}
                  >
                    Grid
                  </button>
                  <button
                    type="button"
                    onClick={() => setFolderGridMode('list')}
                    className={`px-2.5 py-1 text-xs rounded-md ${
                      folderGridMode === 'list'
                        ? 'bg-[#D4A24C] text-[#090A0D] font-semibold'
                        : 'text-[#9A9890] hover:text-[#F4F1EA]'
                    }`}
                  >
                    List
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="bg-[#111318] border border-white/10 rounded-xl p-4 space-y-3 h-fit">
          <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
            <h3 className="text-sm font-semibold text-[#F4F1EA]">បញ្ជីភាគ</h3>
            <span className="text-xs text-[#9A9890] tabular-nums">
              {activeFolder.episodes.length} ភាគ
            </span>
          </div>

          {activeFolder.episodes.length === 0 ? (
            <p className="text-xs text-[#9A9890] py-4">
              មិនមានបញ្ជីភាគដាច់ដោយឡែកទេ។ ប្រើផ្ទាំង &ldquo;ថត Google Drive&rdquo; ដើម្បីបើកវីដេអូទាំងអស់។
            </p>
          ) : (
            <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-1">
              {activeFolder.episodes.map((ep, idx) => {
                const active = sourceMode === 'episode' && idx === episodeIndex;
                return (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() => handleSelectEpisode(idx)}
                    className={`w-full min-h-[48px] px-3 py-2.5 rounded-lg text-left flex items-center justify-between gap-2 transition-colors ${
                      active
                        ? 'bg-[#D4A24C]/15 border border-[#D4A24C]/40 text-[#F4F1EA]'
                        : 'bg-[#171A21]/60 border border-transparent hover:bg-white/5 text-[#9A9890] hover:text-[#F4F1EA]'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className={`text-sm truncate ${active ? 'font-semibold text-[#F4F1EA]' : ''}`}>
                        {ep.title}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums opacity-75 mt-0.5">
                        {ep.durationLabel || 'HD Stream'}
                      </p>
                    </div>
                    <Play
                      className={`w-4 h-4 shrink-0 ${
                        active ? 'text-[#D4A24C] fill-[#D4A24C]' : 'opacity-60'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="space-y-3 pt-2">
        <h3 className="text-base font-semibold text-[#F4F1EA]">ថតរឿងផ្សេងទៀត</h3>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
          {allFolders
            .filter((f) => f.id !== activeFolder.id)
            .slice(0, 5)
            .map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectFolder(item)}
                className="group text-left bg-[#111318] border border-white/10 rounded-xl overflow-hidden hover:border-[#D4A24C]/50 transition-colors"
              >
                <div className="aspect-[3/4] w-full overflow-hidden bg-[#090A0D] flex items-center justify-center">
                  <PosterImage
                    src={item.thumbnailUrl}
                    alt={item.khmerTitle}
                    title={item.khmerTitle}
                    fit="contain"
                    className="w-full h-full group-hover:scale-[1.02] transition-transform duration-200"
                  />
                </div>
                <div className="p-3 flex items-center justify-between gap-2">
                  <p className="text-xs font-medium text-[#F4F1EA] truncate">{item.khmerTitle || item.title}</p>
                  <ChevronRight className="w-3.5 h-3.5 text-[#9A9890] shrink-0" />
                </div>
              </button>
            ))}
        </div>
      </div>
    </div>
  );
}
