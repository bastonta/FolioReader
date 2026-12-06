import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import DOMPurify from 'dompurify';
import '../../foliate-js/view.js';
import { Overlayer } from '../../foliate-js/overlayer.js';
import { RefreshCw } from 'lucide-react';
import {
  BookMetadata,
  TOCItem,
  Annotation,
  Bookmark,
  ReaderSettings,
  FootnoteData,
  getAnnotationColor,
  getAnnotationColorKey,
} from '../../types/reader';
import { formatPageLocationText } from '../../services/timeFormat';
import { Sidebar } from './Sidebar';
import { HeaderBar } from './HeaderBar';
import { ProgressScrubber } from './ProgressScrubber';
import { FootnoteModal } from './FootnoteModal';
import { QuickReturnChip } from './QuickReturnChip';
import { AnnotationPopover, SelectionInfo } from './AnnotationPopover';
import { SettingsPopover } from './SettingsPopover';
import { TtsMiniPlayer, TtsPanel, resolveTtsEngine } from './TtsPanel';
import {
  TtsNoVoiceError,
  TtsPlayer,
  TtsUnsupportedLanguageError,
  deviceSynthesize,
  type TtsView,
} from '../../services/ttsPlayer';
import { EdgeTTSClient, EdgeTtsUnavailableError } from '../../services/edgeTtsClient';
import { ServerTtsPlayer, ServerTtsUnavailableError, type ServerTtsView } from '../../services/serverTtsPlayer';
import type { AudioTrack } from '../../types/serverTts';
import type { TtsPlaybackState } from '../../types/tts';
import { BookInfoModal } from './BookInfoModal';
import { ImageViewerModal, ImageViewerData, ViewerImageItem } from './ImageViewerModal';
import { setStatusBarVisible, setStatusBarTheme, setDisableSystemActionMode, dismissOriginalContextMenu, isMobileDevice, setVolumeKeyNavigation, setKeepScreenOn } from '../../services/systemUi';
import { openExternalUrl } from '../../services/appOpener';
import { useBackHandler } from '../../services/backHandler';
import {
  saveLastLocation,
  flushPendingRecentBook,
  storeBookCover,
  blobToThumbnailDataUrl,
  updateRecentBookMetadata,
  saveLocalBookCache,
  formatLanguageMap,
  formatContributor,
} from '../../services/storage';
import {
  loadDbLastLocation,
  saveDbLastLocation,
  loadDbBookmarks,
  saveDbBookmark,
  deleteDbBookmark,
  loadDbAnnotations,
  saveDbAnnotation,
  deleteDbAnnotation,
  syncBookData,
  pullBookProgress,
  getChapterCopy,
  getDbServerBookId,
} from '../../services/readerDb';
import { getServerUrl, isUnauthorizedError } from '../../api/tokenManager';
import { ChaptersBuildNoSessionError, buildChaptersBook } from '../../services/chaptersBuild';
import { BookHasNoChaptersError, VolumesNotSupportedError } from '../../api/libraryApi';
import type { ChapterCopy } from '../../types/browse';
import { fontManager } from '../../services/fontManager';
import { LoadedCustomFont } from '../../types/font';
import { useTranslation } from '../../i18n';
import { DevicePaginator, DevicePageInfo } from '../../services/devicePaginator';
import { useReadingTracker } from '../../services/useReadingTracker';

interface FoliateReaderProps {
  bookId: string;
  bookSource: File | Blob | string;
  settings: ReaderSettings;
  onUpdateSettings: (newSettings: Partial<ReaderSettings>) => void;
  onBackToLibrary: () => void;
  /**
   * Opens the book again from the given file (a book built from chapters after new
   * chapters were added to it), showing `notice` once it is open.
   */
  onReloadBook?: (filePath: string, notice: ReaderNotice) => void;
  /** Message shown right after the book opens */
  initialNotice?: ReaderNotice;
}

export interface ReaderNotice {
  message: string;
  type?: 'info' | 'success' | 'error';
}



export const isFootnoteOrEndnoteLink = (a: Element | null, href: string): boolean => {
  if (!a && !href) return false;
  const typeAttr =
    a?.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') ||
    a?.getAttribute?.('epub:type') ||
    '';
  const roleAttr = a?.getAttribute?.('role') || '';
  const classAttr = a?.getAttribute?.('class') || '';

  const isNoteRefType = /\b(noteref|footnote|endnote|rearnote|note|biblioref|glossref|annotation)\b/i.test(typeAttr);
  const isNoteRefRole = /\b(doc-noteref|doc-footnote|doc-endnote|doc-biblioentry|doc-glossref)\b/i.test(roleAttr);
  const isNoteClass = /\b(footnote|endnote|noteref|footnote-ref|fn-ref|duokan-footnote|sdfootnoteanc|reference)\b/i.test(classAttr);

  if (isNoteRefType || isNoteRefRole || isNoteClass) return true;

  const isSup =
    a?.matches?.('sup, sub') ||
    a?.closest?.('sup, sub') !== null ||
    a?.querySelector?.('sup, sub') !== null;

  const hash = href.includes('#') ? href.split('#')[1] : '';
  if (hash) {
    const isNoteHash = /^(note|fn|footnote|endnote|rearnote|comment|n_|fn_|c_|ref_|annotation|sdfootnote|\d+)/i.test(hash);
    if (isNoteHash) return true;
  }

  const text = a?.textContent?.trim() || '';
  const isShortNoteText = /^(\[?\d+\]?|\(\d+\)|\*+|†|‡|\[[a-zA-Z]\]|\([a-zA-Z]\))$/i.test(text);

  if (isSup && (hash || isShortNoteText)) return true;
  if (isShortNoteText && hash) return true;

  return false;
};

export const extractFootnoteData = async (
  book: any,
  href: string,
  a?: Element | null
): Promise<FootnoteData | null> => {
  if (!book || !href) return null;
  try {
    const target = await Promise.resolve(book.resolveHref(href));
    if (!target) return null;

    const { index, anchor } = target;
    const section = book.sections?.[index];
    if (!section) return null;

    const doc = await section.createDocument();
    if (!doc) return null;

    let targetEl: HTMLElement | null = null;
    if (typeof anchor === 'function') {
      try {
        targetEl = anchor(doc);
      } catch (e) {
        console.warn('anchor(doc) error:', e);
      }
    }

    if (!targetEl && href.includes('#')) {
      const hash = href.split('#')[1];
      if (hash) {
        targetEl =
          doc.getElementById(hash) ||
          doc.querySelector(`[name="${hash}"]`) ||
          doc.querySelector(`[id="${CSS.escape(hash)}"]`) ||
          doc.querySelector(`a[name="${hash}"]`);
      }
    }

    if (!targetEl) return null;

    // If inline element, climb up to enclosing block
    let blockEl: HTMLElement = targetEl;
    const inlineTagNames = new Set(['A', 'SPAN', 'SUP', 'SUB', 'EM', 'STRONG', 'I', 'B', 'SMALL', 'BIG', 'FONT', 'TT']);
    while (
      blockEl.parentElement &&
      blockEl.parentElement !== doc.body &&
      inlineTagNames.has(blockEl.tagName.toUpperCase())
    ) {
      blockEl = blockEl.parentElement;
    }

    // Clone to sanitize/strip backlink anchors
    const clone = blockEl.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(
      'a[role*="doc-backlink"], a[epub\\:type*="backlink"], a[class*="backlink"], a[class*="return"], .footnote-back, .backlink'
    ).forEach((el) => el.remove());

    const rawHtml = clone.innerHTML.trim() || clone.textContent?.trim() || '';
    const contentHtml = DOMPurify.sanitize(rawHtml, { USE_PROFILES: { html: true } });
    if (!contentHtml) return null;

    const linkText = a?.textContent?.trim() || '';
    const title = linkText ? `Note ${linkText}` : 'Note';

    return {
      title,
      contentHtml,
      href,
      target: targetEl,
    };
  } catch (err) {
    console.warn('Error extracting footnote data:', err);
    return null;
  }
};

/** The first language of the book's metadata (`ru`, `en-US`). */
const bookLanguageOf = (metadata: BookMetadata | null | undefined): string | null => {
  const lang = metadata?.language;
  return typeof lang === 'string' ? lang : Array.isArray(lang) && typeof lang[0] === 'string' ? lang[0] : null;
};

const getReaderCSS = (settings: ReaderSettings, customFontsCss: string = '') => {
  const themeColors: Record<string, { bg: string; text: string; link: string }> = {
    light: { bg: '#ffffff', text: '#2e3436', link: '#1a5fb4' },
    sepia: { bg: '#fbf0d9', text: '#5f4b32', link: '#8f6b32' },
    gray: { bg: '#2e3440', text: '#eceff4', link: '#88c0d0' },
    dark: { bg: '#1e1e1e', text: '#e0e0e0', link: '#62a0ea' },
    solarized: { bg: '#fdf6e3', text: '#657b83', link: '#268bd2' },
  };

  const colors = themeColors[settings.theme] || themeColors.light;
  const baseWeight = settings.fontWeight || 400;
  const boldWeight = Math.min(900, Math.max(700, baseWeight + 200));

  return `
    ${customFontsCss}
    @namespace epub "http://www.idpf.org/2007/ops";
    *, *::before, *::after {
      -webkit-tap-highlight-color: transparent !important;
    }
    img, svg image, image {
      cursor: zoom-in;
      -webkit-user-drag: none;
      user-drag: none;
    }
    a {
      -webkit-user-drag: none;
      user-drag: none;
    }
    ::selection {
      background-color: ${colors.link}40 !important;
    }
    ::-moz-selection {
      background-color: ${colors.link}40 !important;
    }
    html {
      color-scheme: ${settings.theme === 'dark' || settings.theme === 'gray' ? 'dark' : 'light'};
      background-color: ${colors.bg} !important;
      -webkit-touch-callout: none !important;
    }
    body {
      font-family: ${settings.fontFamily} !important;
      font-size: ${settings.fontSize}px !important;
      font-weight: ${baseWeight} !important;
      line-height: ${settings.spacing} !important;
      background-color: ${colors.bg} !important;
      color: ${colors.text} !important;
      -webkit-touch-callout: none !important;
      user-select: text !important;
      -webkit-user-select: text !important;
      font-synthesis: weight style;
    }
    p, li, blockquote, dd {
      font-weight: ${baseWeight} !important;
      line-height: ${settings.spacing} !important;
      text-align: ${settings.justify ? 'justify' : 'start'} !important;
      -webkit-hyphens: ${settings.hyphenate ? 'auto' : 'manual'} !important;
      hyphens: ${settings.hyphenate ? 'auto' : 'manual'} !important;
      -webkit-hyphenate-limit-before: 3;
      -webkit-hyphenate-limit-after: 2;
      -webkit-hyphenate-limit-lines: 2;
      hanging-punctuation: allow-end last;
      widows: 2;
    }
    b, strong, th {
      font-weight: ${boldWeight} !important;
    }
    h1, h2, h3, h4, h5, h6 {
      font-weight: ${boldWeight} !important;
    }
    /* Prevent overriding explicit alignment */
    [align="left"] { text-align: left !important; }
    [align="right"] { text-align: right !important; }
    [align="center"] { text-align: center !important; }
    [align="justify"] { text-align: justify !important; }

    /* Code blocks formatting, wrap protection & disable justification */
    pre, code, kbd, samp, tt, var {
      text-align: start !important;
      -webkit-hyphens: none !important;
      hyphens: none !important;
      tab-size: 2;
    }
    pre {
      white-space: pre-wrap !important;
      word-break: break-word !important;
      overflow-wrap: break-word !important;
      box-sizing: border-box !important;
      max-width: 100% !important;
    }
    code {
      white-space: pre-wrap !important;
      word-break: break-word !important;
      overflow-wrap: break-word !important;
    }
    pre * {
      text-align: start !important;
      -webkit-hyphens: none !important;
      hyphens: none !important;
      white-space: pre-wrap !important;
      word-break: break-word !important;
      overflow-wrap: break-word !important;
    }
    a:link {
      color: ${colors.link};
    }
    sup, a[epub|type~="noteref"], a[role~="doc-noteref"] {
      color: #e02424;
      text-decoration: underline;
      text-underline-offset: 2px;
      cursor: pointer;
    }
    aside[epub|type~="endnote"],
    aside[epub|type~="footnote"],
    aside[epub|type~="note"],
    aside[epub|type~="rearnote"] {
      display: none;
    }
  `;
};

export const FoliateReader: React.FC<FoliateReaderProps> = ({
  bookId,
  bookSource,
  settings,
  onUpdateSettings,
  onBackToLibrary,
  onReloadBook,
  initialNotice,
}) => {
  const { t } = useTranslation();
  const viewerContainerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<any>(null);
  const settingsRef = useRef(settings);

  // Hide system status bar (clock & battery) and suppress system ActionMode while reading
  useEffect(() => {
    setStatusBarVisible(false);
    setDisableSystemActionMode(true);
    // If sidebar is not pinned (on mobile or unpinned on desktop), ensure it starts closed on open
    const isMobileDeviceCheck = isMobileDevice();
    const isPinnedInitial = !isMobileDeviceCheck && settingsRef.current.sidebarPinned;
    if (!isPinnedInitial && settingsRef.current.sidebarOpen) {
      onUpdateSettings({ sidebarOpen: false });
    }
    return () => {
      setStatusBarVisible(true);
      setStatusBarTheme(settingsRef.current.theme);
      setDisableSystemActionMode(false);
      const isMobileDeviceCheck = isMobileDevice();
      const isPinnedExit = !isMobileDeviceCheck && settingsRef.current.sidebarPinned;
      if (!isPinnedExit) {
        onUpdateSettings({ sidebarOpen: false });
      }
    };
  }, []);

  useEffect(() => {
    const isMobileDeviceCheck = isMobileDevice();
    const isPinnedCurrent = !isMobileDeviceCheck && settingsRef.current.sidebarPinned;
    if (!isPinnedCurrent && settingsRef.current.sidebarOpen) {
      onUpdateSettings({ sidebarOpen: false });
    }
  }, [bookId]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const [showControls, setShowControls] = useState<boolean>(true);
  const isMobile = isMobileDevice();
  const isPinned = !isMobile && settings.sidebarPinned;
  const [metadata, setMetadata] = useState<BookMetadata | null>(null);
  const metadataRef = useRef<BookMetadata | null>(null);
  metadataRef.current = metadata;
  const [toc, setTOC] = useState<TOCItem[]>([]);
  const [currentHref, setCurrentHref] = useState<string | null>(null);
  const [chapterTitle, setChapterTitle] = useState<string>('');
  const [locationLabel, setLocationLabel] = useState<string>('');
  const [pageInfo, setPageInfo] = useState<DevicePageInfo | null>(null);
  const pageInfoRef = useRef<DevicePageInfo | null>(null);
  pageInfoRef.current = pageInfo;

  const [canGoBack, setCanGoBack] = useState<boolean>(false);
  const [canGoForward, setCanGoForward] = useState<boolean>(false);
  const [quickReturn, setQuickReturn] = useState<{
    visible: boolean;
    direction: 'back' | 'forward';
    label: string;
  } | null>(null);
  const quickReturnRef = useRef(quickReturn);
  quickReturnRef.current = quickReturn;

  const [progressFraction, setProgressFraction] = useState<number>(0);
  const [sectionFractions, setSectionFractions] = useState<number[]>([]);
  const [currentCFI, setCurrentCFI] = useState<string>('');
  const paginatorRef = useRef<DevicePaginator | null>(null);

  const { stats: readingStats, recordPageTurn, recordActivity, refreshStats, flushSession } = useReadingTracker({
    bookId,
    currentFraction: progressFraction,
  });
  const readingStatsRef = useRef(readingStats);
  readingStatsRef.current = readingStats;
  const recordActivityRef = useRef(recordActivity);
  recordActivityRef.current = recordActivity;

  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const annotationsRef = useRef<Annotation[]>(annotations);
  const updateAnnotations = useCallback((anns: Annotation[]) => {
    annotationsRef.current = anns;
    setAnnotations(anns);
  }, []);

  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const bookmarksRef = useRef<Bookmark[]>(bookmarks);
  const updateBookmarks = useCallback((bms: Bookmark[]) => {
    bookmarksRef.current = bms;
    setBookmarks(bms);
  }, []);

  const [footnote, setFootnote] = useState<FootnoteData | null>(null);
  const [activeImage, setActiveImage] = useState<ImageViewerData | null>(null);
  const activeImageRef = useRef<ImageViewerData | null>(null);
  useEffect(() => {
    activeImageRef.current = activeImage;
  }, [activeImage]);
  const [selection, setSelection] = useState<SelectionInfo | null>(null);
  const selectionRef = useRef<SelectionInfo | null>(null);
  selectionRef.current = selection;

  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [isTtsOpen, setIsTtsOpen] = useState<boolean>(false);
  const isTtsOpenRef = useRef(isTtsOpen);
  isTtsOpenRef.current = isTtsOpen;
  const [ttsState, setTtsState] = useState<TtsPlaybackState>('idle');
  const ttsPlayerRef = useRef<TtsPlayer | null>(null);
  const serverTtsPlayerRef = useRef<ServerTtsPlayer | null>(null);
  const ttsBtnRef = useRef<HTMLButtonElement>(null);
  const [isBookInfoOpen, setIsBookInfoOpen] = useState<boolean>(false);
  const [bookOpenError, setBookOpenError] = useState<string | null>(null);
  const [customFonts, setCustomFonts] = useState<LoadedCustomFont[]>(() => fontManager.getCachedFonts());
  const isInitialLoadRef = useRef<boolean>(true);
  const isSyncNavigatingRef = useRef<boolean>(false);
  const isClosingRef = useRef<boolean>(false);
  const hasUnsyncedProgressRef = useRef<boolean>(false);
  const isScrubberSeekingRef = useRef<boolean>(false);
  const saveProgressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingProgressRef = useRef<{ cfi: string; fraction: number } | null>(null);
  // Listeners attached to the documents of the book, one controller per iframe
  // (a fixed-layout spread shows two iframes at once)
  const sectionControllersRef = useRef<Map<Element | Document, AbortController>>(new Map());
  // Position the local database is known to hold (as displayed), so that the
  // same position is never written — and re-marked as changed — twice
  const lastPersistedCfiRef = useRef<string | null>(null);
  // Bumped every time the reader itself moves to another position
  const positionChangeSeqRef = useRef<number>(0);
  // Settles when every position write issued so far has reached the database
  const locationWritesRef = useRef<Promise<void>>(Promise.resolve());

  // Writes the position that is waiting to be saved, if there is one. A
  // position is written exactly once: writing it again would stamp it with a
  // new change time and let it overwrite a newer position from another device.
  const persistPendingLocation = useCallback((): boolean => {
    const pending = pendingProgressRef.current;
    pendingProgressRef.current = null;
    if (!pending || !bookId) return false;
    const write = saveDbLastLocation(bookId, pending.cfi, pending.fraction);
    locationWritesRef.current = Promise.all([locationWritesRef.current, write]).then(
      () => undefined,
      () => undefined
    );
    lastPersistedCfiRef.current = pending.cfi;
    hasUnsyncedProgressRef.current = true;
    return true;
  }, [bookId]);

  const cancelPendingLocationSave = useCallback(() => {
    if (saveProgressTimerRef.current) {
      clearTimeout(saveProgressTimerRef.current);
      saveProgressTimerRef.current = null;
    }
    pendingProgressRef.current = null;
  }, []);

  // Writes the pending position now. The returned promise settles once the
  // database holds it (and every position written before it): a sync that
  // starts earlier would compare the server with an outdated local position.
  const flushPendingLocationSave = useCallback((): Promise<void> => {
    if (saveProgressTimerRef.current) {
      clearTimeout(saveProgressTimerRef.current);
      saveProgressTimerRef.current = null;
    }
    persistPendingLocation();
    if (bookId) {
      flushPendingRecentBook(bookId);
    }
    return locationWritesRef.current;
  }, [bookId, persistPendingLocation]);

  const scheduleSaveDbProgress = useCallback((cfi: string, fraction: number) => {
    if (cfi === lastPersistedCfiRef.current) {
      // Back at the position that is already stored: nothing to write
      cancelPendingLocationSave();
      return;
    }
    pendingProgressRef.current = { cfi, fraction };
    if (saveProgressTimerRef.current) {
      clearTimeout(saveProgressTimerRef.current);
    }
    saveProgressTimerRef.current = setTimeout(() => {
      saveProgressTimerRef.current = null;
      persistPendingLocation();
    }, 800);
  }, [cancelPendingLocationSave, persistPendingLocation]);

  // Shows a position that the sync has just stored in the local database
  // (the server's, or the local one it kept). It is not a change made by the
  // reader, so it is neither saved again nor marked as pending.
  const jumpToSyncedLocation = useCallback(async (location: string) => {
    const view = viewRef.current;
    if (!view) return;
    isSyncNavigatingRef.current = true;
    cancelPendingLocationSave();
    try {
      await view.goTo(location);
      lastPersistedCfiRef.current = view.lastLocation?.cfi ?? location;
    } finally {
      setTimeout(() => {
        isSyncNavigatingRef.current = false;
      }, 100);
    }
  }, [cancelPendingLocationSave]);

  // The reader moved while a progress request was in flight: its position is
  // newer than anything that request could return. Make sure the database
  // holds it (the sync may have stored the server position meanwhile).
  const keepLocalPositionAfterSync = useCallback((syncedLocation: string) => {
    const current = viewRef.current?.lastLocation;
    if (!current?.cfi || current.cfi === syncedLocation) return;
    pendingProgressRef.current = { cfi: current.cfi, fraction: current.fraction ?? 0 };
    void flushPendingLocationSave();
  }, [flushPendingLocationSave]);

  // Flush pending location save on unmount
  useEffect(() => {
    return () => {
      void flushPendingLocationSave();
    };
  }, [flushPendingLocationSave]);

  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncToast, setSyncToast] = useState<{ message: string; type?: 'info' | 'success' | 'error' } | null>(null);

  const settingsBtnRef = useRef<HTMLButtonElement>(null);

  // Close reader immediately for responsive UI, flushing session and background sync asynchronously
  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    const positionSaved = flushPendingLocationSave();
    onBackToLibrary();
    Promise.all([positionSaved, flushSession()])
      .then(() => syncBookData(bookId))
      .catch((e) => console.warn('Failed to flush or sync book data on close:', e));
  }, [flushPendingLocationSave, flushSession, bookId, onBackToLibrary]);

  // Subscribe to custom fonts updates
  useEffect(() => {
    fontManager.loadAllFonts().then(setCustomFonts);
    const unsubscribe = fontManager.subscribe(setCustomFonts);
    return () => unsubscribe();
  }, []);

  const triggerJump = useCallback(
    async (navigateAction?: () => Promise<void> | void) => {
      const fromPage = pageInfoRef.current?.bookPage;
      const fromLabel = fromPage
        ? t('reader.returnToPage', { page: fromPage })
        : t('reader.returnBack');
      if (navigateAction) {
        await navigateAction();
      }
      setQuickReturn({
        visible: true,
        direction: 'back',
        label: fromLabel,
      });
    },
    [t]
  );
  const triggerJumpRef = useRef(triggerJump);
  triggerJumpRef.current = triggerJump;

  const handleHistoryBack = useCallback(() => {
    if (!viewRef.current?.history?.canGoBack) return;
    const fromPage = pageInfoRef.current?.bookPage;
    const fromLabel = fromPage
      ? t('reader.forwardToPage', { page: fromPage })
      : t('reader.forwardToNext');
    viewRef.current.history.back();
    setQuickReturn({
      visible: true,
      direction: 'forward',
      label: fromLabel,
    });
  }, [t]);

  const handleHistoryForward = useCallback(() => {
    if (!viewRef.current?.history?.canGoForward) return;
    const fromPage = pageInfoRef.current?.bookPage;
    const fromLabel = fromPage
      ? t('reader.returnToPage', { page: fromPage })
      : t('reader.returnBack');
    viewRef.current.history.forward();
    setQuickReturn({
      visible: true,
      direction: 'back',
      label: fromLabel,
    });
  }, [t]);

  const flatTOC = useMemo(() => {
    const flatten = (items: TOCItem[]): TOCItem[] => {
      const out: TOCItem[] = [];
      for (const it of items) {
        if (it.href) out.push(it);
        if (it.subitems?.length) out.push(...flatten(it.subitems));
      }
      return out;
    };
    return flatten(toc);
  }, [toc]);

  const currentChapterIdx = useMemo(() => {
    if (!flatTOC.length || !currentHref) return -1;
    const exact = flatTOC.findIndex((it: TOCItem) => it.href === currentHref);
    if (exact !== -1) return exact;
    return flatTOC.findIndex((it: TOCItem) => {
      const cleanTOC = it.href.split('#')[0];
      const cleanCurr = currentHref.split('#')[0];
      return cleanTOC === cleanCurr;
    });
  }, [flatTOC, currentHref]);

  const currentSectionIdx = pageInfo?.sectionIndex ?? 0;
  const totalSections = sectionFractions.length || viewRef.current?.book?.sections?.length || 0;

  const hasPrevChapter = flatTOC.length > 0
    ? currentChapterIdx > 0
    : currentSectionIdx > 0;

  const hasNextChapter = flatTOC.length > 0
    ? currentChapterIdx !== -1 && currentChapterIdx < flatTOC.length - 1
    : currentSectionIdx < totalSections - 1;

  const handlePrevChapter = useCallback(() => {
    if (flatTOC.length > 0 && currentChapterIdx > 0) {
      const prev = flatTOC[currentChapterIdx - 1];
      triggerJump(() => viewRef.current?.goTo(prev.href));
    } else if (currentSectionIdx > 0) {
      triggerJump(() => viewRef.current?.goTo(currentSectionIdx - 1));
    }
  }, [flatTOC, currentChapterIdx, currentSectionIdx, triggerJump]);

  const handleNextChapter = useCallback(() => {
    if (flatTOC.length > 0 && currentChapterIdx !== -1 && currentChapterIdx < flatTOC.length - 1) {
      const next = flatTOC[currentChapterIdx + 1];
      triggerJump(() => viewRef.current?.goTo(next.href));
    } else if (currentSectionIdx < totalSections - 1) {
      triggerJump(() => viewRef.current?.goTo(currentSectionIdx + 1));
    }
  }, [flatTOC, currentChapterIdx, currentSectionIdx, totalSections, triggerJump]);

  // Back button handling within the reader (highest to lowest priority)
  useBackHandler(() => { setActiveImage(null); return true; }, Boolean(activeImage), 130);
  useBackHandler(() => { setFootnote(null); return true; }, Boolean(footnote), 120);
  useBackHandler(() => { setIsBookInfoOpen(false); return true; }, isBookInfoOpen, 110);
  useBackHandler(() => { setSelection(null); return true; }, Boolean(selection), 100);
  useBackHandler(() => { setIsSettingsOpen(false); return true; }, isSettingsOpen, 90);
  useBackHandler(() => { setIsTtsOpen(false); return true; }, isTtsOpen, 89);
  useBackHandler(() => { onUpdateSettings({ sidebarOpen: false }); return true; }, Boolean(settings.sidebarOpen), 80);
  useBackHandler(
    () => {
      if (quickReturnRef.current?.visible) {
        setQuickReturn(null);
      }
      handleHistoryBack();
      return true;
    },
    canGoBack,
    40
  );
  useBackHandler(() => { handleClose(); return true; }, true, 30);

  const showSyncToast = useCallback(
    (message: string, type: 'info' | 'success' | 'error' = 'info') => {
      setSyncToast({ message, type });
      setSyncMessage(message);
      setTimeout(() => {
        setSyncToast((prev) => (prev?.message === message ? null : prev));
      }, 3500);
    },
    []
  );

  // ─── Read aloud ───────────────────────────────────────────────────────────
  // The player outlives renders: it reports errors through this ref, so that the
  // message is translated into the language chosen at the time.
  const handleTtsErrorRef = useRef<(err: unknown) => void>(() => {});
  handleTtsErrorRef.current = (err: unknown) => {
    if (err instanceof TtsNoVoiceError) {
      setIsTtsOpen(true);
      showSyncToast(t('tts.noVoice'), 'info');
    } else if (err instanceof TtsUnsupportedLanguageError) {
      setIsTtsOpen(true);
      showSyncToast(t('tts.englishUnsupported'), 'info');
    } else if (err instanceof ServerTtsUnavailableError) {
      showSyncToast(t('tts.serverUnavailableError'), 'error');
    } else if (err instanceof EdgeTtsUnavailableError) {
      console.error('Edge voices failed:', err.reason);
      showSyncToast(t('tts.edgeUnavailableError'), 'error');
    } else {
      console.error('Read aloud failed:', err);
      showSyncToast(t('tts.failed', { error: String(err) }), 'error');
    }
  };
  const getTtsPlayer = useCallback((): TtsPlayer => {
    if (!ttsPlayerRef.current) {
      // One player for both engines that read sentence by sentence: Silero and Edge voices
      const device = deviceSynthesize(() => settingsRef.current.ttsVoiceRu);
      const edge = new EdgeTTSClient({
        getVoices: () => ({
          ru: settingsRef.current.ttsEdgeVoiceRu,
          en: settingsRef.current.ttsEdgeVoiceEn,
        }),
      });
      ttsPlayerRef.current = new TtsPlayer({
        getView: () => (viewRef.current as TtsView | null) ?? null,
        synthesize: (utterance, speed) =>
          resolveTtsEngine(settingsRef.current, Boolean(getServerUrl())) === 'edge'
            ? edge.synthesize(utterance, speed)
            : device(utterance, speed),
        getSpeed: () => settingsRef.current.ttsSpeed ?? 1,
        onStateChange: setTtsState,
        onError: (err) => handleTtsErrorRef.current(err),
      });
    }
    return ttsPlayerRef.current;
  }, []);

  // Voices of the Folio server: the server book the open file is (for its audiobook)
  const serverConfigured = Boolean(getServerUrl());
  const ttsEngine = resolveTtsEngine(settings, serverConfigured);
  const [serverBookId, setServerBookId] = useState<string | null>(null);
  const serverBookIdRef = useRef<string | null>(null);
  serverBookIdRef.current = serverBookId;
  const chapterCopyRef = useRef<ChapterCopy | null>(null);

  const getServerTtsPlayer = useCallback((): ServerTtsPlayer => {
    if (!serverTtsPlayerRef.current) {
      serverTtsPlayerRef.current = new ServerTtsPlayer({
        getView: () => (viewRef.current as ServerTtsView | null) ?? null,
        getServerBookId: () => serverBookIdRef.current,
        isChaptersCopy: () => chapterCopyRef.current !== null,
        getVoice: () => settingsRef.current.ttsServerVoice ?? null,
        getSpeed: () => settingsRef.current.ttsSpeed ?? 1,
        getLanguage: () => bookLanguageOf(metadataRef.current),
        onStateChange: setTtsState,
        onError: (err) => handleTtsErrorRef.current(err),
      });
    }
    return serverTtsPlayerRef.current;
  }, []);

  const handleTtsPlay = useCallback(() => {
    if (ttsEngine === 'server') {
      ttsPlayerRef.current?.stop();
      void getServerTtsPlayer().start();
    } else {
      serverTtsPlayerRef.current?.stop();
      void getTtsPlayer().start();
    }
  }, [getTtsPlayer, getServerTtsPlayer, ttsEngine]);
  const handleTtsPause = useCallback(() => {
    ttsPlayerRef.current?.pause();
    serverTtsPlayerRef.current?.pause();
  }, []);
  const handleTtsResume = useCallback(() => {
    ttsPlayerRef.current?.resume();
    serverTtsPlayerRef.current?.resume();
  }, []);
  const handleTtsStop = useCallback(() => {
    ttsPlayerRef.current?.stop();
    serverTtsPlayerRef.current?.stop();
  }, []);

  // A new speed or voice applies from the next sentence on
  useEffect(() => {
    ttsPlayerRef.current?.refresh();
  }, [settings.ttsSpeed, settings.ttsVoiceRu, settings.ttsEdgeVoiceRu, settings.ttsEdgeVoiceEn]);
  useEffect(() => {
    serverTtsPlayerRef.current?.refresh();
  }, [settings.ttsSpeed, settings.ttsServerVoice]);

  useEffect(() => () => {
    ttsPlayerRef.current?.dispose();
    ttsPlayerRef.current = null;
    serverTtsPlayerRef.current?.dispose();
    serverTtsPlayerRef.current = null;
  }, []);

  // Message handed over by the previous opening of the book (e.g. after new chapters)
  useEffect(() => {
    if (initialNotice) showSyncToast(initialNotice.message, initialNotice.type);
    // Only once per opening
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A book built on this device from the chapters of a `Chapters` book can fetch the
  // chapters added on the server since. A ready EPUB has no such copy: no button.
  const [chapterCopy, setChapterCopy] = useState<ChapterCopy | null>(null);
  const [isUpdatingChapters, setIsUpdatingChapters] = useState(false);
  const isUpdatingChaptersRef = useRef(false);
  chapterCopyRef.current = chapterCopy;
  useEffect(() => {
    let cancelled = false;
    setChapterCopy(null);
    getChapterCopy(bookId).then((copy) => {
      if (!cancelled) setChapterCopy(copy);
    });
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  // Looked up again when the read-aloud panel opens: the first sync of a local file records
  // which server book it is.
  useEffect(() => {
    let cancelled = false;
    const resolve = async () => {
      if (chapterCopy) return chapterCopy.serverBookId;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookId)) return bookId;
      return getDbServerBookId(bookId);
    };
    void resolve().then((id) => {
      if (cancelled) return;
      if (id !== serverBookIdRef.current) serverTtsPlayerRef.current?.invalidateTracks();
      setServerBookId(id);
    });
    return () => {
      cancelled = true;
    };
  }, [bookId, chapterCopy, isTtsOpen]);

  /** Whether a server track is read from this file: a volume holds only some chapters. */
  const trackBelongs = useCallback(
    (track: AudioTrack): boolean => {
      if (!chapterCopy) return typeof track.spineIndex === 'number';
      if (!track.chapterId) return false;
      const sections = (viewRef.current as ServerTtsView | null)?.book?.sections ?? [];
      return sections.some((section) => String(section.id ?? '').endsWith(`ch-${track.chapterId}.xhtml`));
    },
    // The sections change with the file, which `isTtsOpen` re-reads when the panel opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chapterCopy, isTtsOpen],
  );
  const handleAudioChanged = useCallback(() => serverTtsPlayerRef.current?.invalidateTracks(), []);

  const handleUpdateChapters = useCallback(async () => {
    if (!chapterCopy || isUpdatingChaptersRef.current) return;
    const serverUrl = getServerUrl();
    if (!serverUrl || !settings.downloadPath) {
      showSyncToast(
        t('reader.chaptersUpdateFailed', { error: t('browse.serverNotConfiguredAlert') }),
        'error'
      );
      return;
    }
    isUpdatingChaptersRef.current = true;
    setIsUpdatingChapters(true);
    setSyncToast({ message: t('reader.updatingChapters'), type: 'info' });
    try {
      // The core moves the stored positions of chapters that change their place in
      // the file: the current one has to be in the database before it does.
      await flushPendingLocationSave();
      const title = metadata?.title || chapterCopy.title || 'book';
      const result = await buildChaptersBook(
        {
          serverUrl,
          bookId: chapterCopy.serverBookId,
          // Only used if the copy is no longer where it was recorded
          fileName: `${title}.epub`,
          title,
          author: metadata?.author,
          baseDir: settings.downloadPath,
          volume: chapterCopy.volume ?? undefined,
        },
        (event) => {
          const message =
            event.phase === 'building'
              ? t('browse.buildingBook')
              : t(event.phase === 'images' ? 'browse.imagesProgress' : 'browse.chaptersProgress', {
                  done: event.done,
                  total: event.total,
                });
          setSyncToast({ message, type: 'info' });
        }
      );
      const isVolume = chapterCopy.volume !== null && chapterCopy.volume !== undefined;
      const isUpToDate = result.chaptersFetched === 0 && result.imagesFetched === 0;
      if (isUpToDate) {
        showSyncToast(
          t(isVolume ? 'browse.volumeChaptersUpToDate' : 'browse.chaptersUpToDate', {
            total: result.chaptersTotal,
          }),
          'info'
        );
        return;
      }
      const message = t(isVolume ? 'browse.volumeChaptersUpdated' : 'browse.chaptersUpdated', {
        count: result.chaptersFetched,
        total: result.chaptersTotal,
      });
      if (onReloadBook) {
        // Positions are already rewritten for the new layout: one still waiting from
        // the old file must not overwrite them.
        cancelPendingLocationSave();
        onReloadBook(result.filePath, { message, type: 'success' });
      } else {
        showSyncToast(message, 'success');
      }
    } catch (err: any) {
      console.error('Failed to get new chapters:', err);
      const error =
        err instanceof BookHasNoChaptersError
          ? t('browse.downloadNoChaptersError')
          : err instanceof VolumesNotSupportedError
            ? t('browse.downloadVolumesNotSupported')
            : err instanceof ChaptersBuildNoSessionError || isUnauthorizedError(err)
              ? t('browse.downloadNoSession')
              : err?.message || String(err);
      showSyncToast(t('reader.chaptersUpdateFailed', { error }), 'error');
    } finally {
      isUpdatingChaptersRef.current = false;
      setIsUpdatingChapters(false);
    }
  }, [chapterCopy, settings.downloadPath, metadata, showSyncToast, t, flushPendingLocationSave, cancelPendingLocationSave, onReloadBook]);

  const handleSyncProgress = useCallback(async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    try {
      // 1. Pull progress first to position reader without race conditions.
      // The position that is still waiting for its debounced save goes to the
      // database first, so the comparison with the server sees it.
      await flushPendingLocationSave();
      const movesBeforePull = positionChangeSeqRef.current;
      const progressResult = await pullBookProgress(bookId);

      if (progressResult?.success && progressResult.location) {
        const pct = Math.round(progressResult.progressPercent || 0);
        if (positionChangeSeqRef.current !== movesBeforePull) {
          // Pages were turned while the request was in flight: stay there
          keepLocalPositionAfterSync(progressResult.location);
        } else {
          await jumpToSyncedLocation(progressResult.location);
        }
        showSyncToast(t('reader.syncSuccess', { percent: pct }), 'success');
      } else if (progressResult && !progressResult.success && isUnauthorizedError(progressResult.message)) {
        showSyncToast(t('reader.syncFailed', { error: t('reader.syncNoSession') }), 'error');
      } else if (progressResult?.message) {
        showSyncToast(progressResult.message, progressResult.success ? 'success' : 'info');
      } else {
        showSyncToast(t('reader.syncUpToDate'), 'info');
      }

      // 2. Synchronize rest of book entities (bookmarks, annotations, sessions)
      const syncResult = await syncBookData(bookId);

      // Refresh annotations & bookmarks if synced
      if (syncResult && (syncResult.bookmarksSynced > 0 || syncResult.annotationsSynced > 0)) {
        const [syncedAnns, syncedBms] = await Promise.all([
          loadDbAnnotations(bookId),
          loadDbBookmarks(bookId),
        ]);
        if (viewRef.current) {
          const currentAnns = annotationsRef.current;
          const removedAnns = currentAnns.filter(
            (old) => !syncedAnns.some((curr) => curr.value === old.value || curr.id === old.id)
          );
          for (const ann of removedAnns) {
            viewRef.current.deleteAnnotation({ value: ann.value });
          }
          for (const ann of syncedAnns) {
            viewRef.current.addAnnotation(ann);
          }
        }
        updateAnnotations(syncedAnns);
        updateBookmarks(syncedBms);
      }
    } catch (err: any) {
      console.error('Failed to sync progress:', err);
      showSyncToast(t('reader.syncFailed', { error: err?.message || err }), 'error');
    } finally {
      setIsSyncing(false);
    }
  }, [bookId, isSyncing, showSyncToast, t, updateAnnotations, updateBookmarks, flushPendingLocationSave, jumpToSyncedLocation, keepLocalPositionAfterSync]);

  // Automatically sync book when reconnecting online
  useEffect(() => {
    const handleOnline = () => {
      syncBookData(bookId).catch(console.warn);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('folio:connection-restored', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('folio:connection-restored', handleOnline);
    };
  }, [bookId]);

  // Sync progress when app goes to background (Android minimize / screen off)
  useEffect(() => {
    const handleBackgroundSync = () => {
      if (document.visibilityState === 'hidden') {
        const positionSaved = flushPendingLocationSave();
        // The app may be killed in the background: the reading session
        // collected so far is written now, then everything is pushed.
        Promise.all([flushSession(), positionSaved])
          .then(([sessionSaved]) => {
            if (hasUnsyncedProgressRef.current || sessionSaved) {
              hasUnsyncedProgressRef.current = false;
              return syncBookData(bookId);
            }
          })
          .catch(console.warn);
      }
    };
    document.addEventListener('visibilitychange', handleBackgroundSync);
    return () => document.removeEventListener('visibilitychange', handleBackgroundSync);
  }, [bookId, flushPendingLocationSave, flushSession]);

  // Periodically sync progress every 60 seconds if there were page turns
  useEffect(() => {
    const intervalId = window.setInterval(() => {
      if (hasUnsyncedProgressRef.current) {
        const positionSaved = flushPendingLocationSave();
        hasUnsyncedProgressRef.current = false;
        positionSaved.then(() => syncBookData(bookId)).catch(console.warn);
      }
    }, 60_000);
    return () => window.clearInterval(intervalId);
  }, [bookId, flushPendingLocationSave]);

  // Refs for tracking active modal/hover state inside timer callbacks
  const isSettingsOpenRef = useRef(isSettingsOpen);
  useEffect(() => {
    isSettingsOpenRef.current = isSettingsOpen;
  }, [isSettingsOpen]);

  const isBookInfoOpenRef = useRef(isBookInfoOpen);
  useEffect(() => {
    isBookInfoOpenRef.current = isBookInfoOpen;
  }, [isBookInfoOpen]);

  const footnoteRef = useRef(footnote);
  useEffect(() => {
    footnoteRef.current = footnote;
  }, [footnote]);

  const isHoveringControlsRef = useRef(false);
  const autoHideTimerRef = useRef<number | null>(null);

  const showControlsRef = useRef(showControls);
  useEffect(() => {
    showControlsRef.current = showControls;
  }, [showControls]);

  const cancelAutoHide = useCallback(() => {
    if (autoHideTimerRef.current) {
      clearTimeout(autoHideTimerRef.current);
      autoHideTimerRef.current = null;
    }
  }, []);

  const scheduleAutoHide = useCallback(() => {
    cancelAutoHide();
    autoHideTimerRef.current = window.setTimeout(() => {
      if (
        !isHoveringControlsRef.current &&
        !isSettingsOpenRef.current &&
        !isTtsOpenRef.current &&
        !isBookInfoOpenRef.current &&
        !footnoteRef.current &&
        !selectionRef.current &&
        (!settingsRef.current.sidebarOpen || (!isMobile && settingsRef.current.sidebarPinned))
      ) {
        setShowControls(false);
      }
    }, 3500);
  }, [cancelAutoHide]);

  const scheduleAutoHideRef = useRef(scheduleAutoHide);
  useEffect(() => {
    scheduleAutoHideRef.current = scheduleAutoHide;
  }, [scheduleAutoHide]);

  const cancelAutoHideRef = useRef(cancelAutoHide);
  useEffect(() => {
    cancelAutoHideRef.current = cancelAutoHide;
  }, [cancelAutoHide]);

  // Manage auto-hide timer when showControls changes
  useEffect(() => {
    if (showControls) {
      scheduleAutoHide();
    } else {
      cancelAutoHide();
    }
    return () => cancelAutoHide();
  }, [showControls, scheduleAutoHide, cancelAutoHide]);

  // Window mouse movement for top/bottom edge triggers & activity reset
  useEffect(() => {
    const handleWindowMouseMove = (e: MouseEvent) => {
      if (!showControls) {
        // User moves mouse near top or bottom edge -> reveal controls
        if (e.clientY <= 36 || e.clientY >= window.innerHeight - 36) {
          setShowControls(true);
          scheduleAutoHide();
        }
      } else {
        if (!isHoveringControlsRef.current) {
          scheduleAutoHide();
        }
      }
    };

    window.addEventListener('mousemove', handleWindowMouseMove);
    return () => window.removeEventListener('mousemove', handleWindowMouseMove);
  }, [showControls, scheduleAutoHide]);

  // Screen Timeout Management (Keep Screen On / Inactivity Screen Sleep)
  const screenTimeoutTimerRef = useRef<number | null>(null);
  const isScreenAwakeRef = useRef<boolean>(false);

  const resetScreenTimeout = useCallback(() => {
    const timeoutSetting = settings.screenTimeout || '5';

    if (screenTimeoutTimerRef.current) {
      window.clearTimeout(screenTimeoutTimerRef.current);
      screenTimeoutTimerRef.current = null;
    }

    if (timeoutSetting === 'system') {
      if (isScreenAwakeRef.current) {
        setKeepScreenOn(false);
        isScreenAwakeRef.current = false;
      }
      return;
    }

    if (timeoutSetting === 'never') {
      if (!isScreenAwakeRef.current) {
        setKeepScreenOn(true);
        isScreenAwakeRef.current = true;
      }
      return;
    }

    const minutes = parseInt(timeoutSetting, 10);
    if (isNaN(minutes) || minutes <= 0) {
      if (isScreenAwakeRef.current) {
        setKeepScreenOn(false);
        isScreenAwakeRef.current = false;
      }
      return;
    }

    if (!isScreenAwakeRef.current) {
      setKeepScreenOn(true);
      isScreenAwakeRef.current = true;
    }

    screenTimeoutTimerRef.current = window.setTimeout(() => {
      setKeepScreenOn(false);
      isScreenAwakeRef.current = false;
    }, minutes * 60 * 1000);
  }, [settings.screenTimeout]);

  const resetScreenTimeoutRef = useRef(resetScreenTimeout);
  useEffect(() => {
    resetScreenTimeoutRef.current = resetScreenTimeout;
  }, [resetScreenTimeout]);

  // Synchronize screen timeout on setting change & app visibility
  useEffect(() => {
    resetScreenTimeout();

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (screenTimeoutTimerRef.current) {
          window.clearTimeout(screenTimeoutTimerRef.current);
          screenTimeoutTimerRef.current = null;
        }
        setKeepScreenOn(false);
        isScreenAwakeRef.current = false;
      } else {
        resetScreenTimeout();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (screenTimeoutTimerRef.current) {
        window.clearTimeout(screenTimeoutTimerRef.current);
        screenTimeoutTimerRef.current = null;
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      setKeepScreenOn(false);
      isScreenAwakeRef.current = false;
    };
  }, [resetScreenTimeout]);

  // Window activity listeners for screen timeout reset
  useEffect(() => {
    const handleActivity = () => {
      resetScreenTimeoutRef.current();
    };

    window.addEventListener('pointerdown', handleActivity, { passive: true });
    window.addEventListener('touchstart', handleActivity, { passive: true });
    window.addEventListener('keydown', handleActivity, { passive: true });
    window.addEventListener('wheel', handleActivity, { passive: true });

    return () => {
      window.removeEventListener('pointerdown', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
      window.removeEventListener('keydown', handleActivity);
      window.removeEventListener('wheel', handleActivity);
    };
  }, []);

  // Hardware Volume Keys Navigation for Android
  useEffect(() => {
    const isVolumeEnabled = settings.volumeKeysPageTurn !== false;
    setVolumeKeyNavigation(isVolumeEnabled);

    const handleVolumeKey = (direction: 'up' | 'down') => {
      resetScreenTimeoutRef.current();

      const isInverted = settings.volumeKeysInverted === true;
      const goForward = isInverted ? direction === 'up' : direction === 'down';

      if (goForward) {
        viewRef.current?.goRight();
      } else {
        viewRef.current?.goLeft();
      }

      if (showControlsRef.current) {
        scheduleAutoHideRef.current();
      }
    };

    (window as any).handleAndroidVolumeKey = handleVolumeKey;

    return () => {
      setVolumeKeyNavigation(false);
      if ((window as any).handleAndroidVolumeKey === handleVolumeKey) {
        delete (window as any).handleAndroidVolumeKey;
      }
    };
  }, [settings.volumeKeysPageTurn, settings.volumeKeysInverted]);

  // Update running feet marginals inside foliate-view
  const updateRunningFooter = useCallback((info: DevicePageInfo) => {
    try {
      const feet = viewRef.current?.renderer?.feet;
      if (Array.isArray(feet) && feet.length > 0) {
        const mode = settingsRef.current.footerDisplayMode || 'pages';
        const secondsPerPage = readingStatsRef.current?.averageSecondsPerPage && readingStatsRef.current.averageSecondsPerPage > 0
          ? readingStatsRef.current.averageSecondsPerPage
          : 60;
        const text = formatPageLocationText(info, mode, secondsPerPage, t);
        for (const foot of feet) {
          if (foot) {
            foot.textContent = text;
            foot.onclick = null;
            foot.style.cursor = '';
          }
        }
      }
    } catch (e) {
      console.warn('Error updating running feet:', e);
    }
  }, [t]);

  // Re-render running feet and location label whenever footerDisplayMode or reading stats change
  useEffect(() => {
    if (pageInfo) {
      updateRunningFooter(pageInfo);
      const secondsPerPage = readingStats?.averageSecondsPerPage && readingStats.averageSecondsPerPage > 0
        ? readingStats.averageSecondsPerPage
        : 60;
      const fullLocText = formatPageLocationText(pageInfo, settings.footerDisplayMode || 'pages', secondsPerPage, t);
      setLocationLabel(fullLocText);
    }
  }, [settings.footerDisplayMode, pageInfo, updateRunningFooter, readingStats?.averageSecondsPerPage, t]);

  // Initialize or re-initialize screen-dependent device pagination
  const initDevicePaginator = useCallback(() => {
    if (!viewRef.current?.book) return;

    const customFontsCss = fontManager.generateFontsCss(customFonts);
    const readerCSS = getReaderCSS(settings, customFontsCss);
    const viewerRect = viewerContainerRef.current?.getBoundingClientRect();
    const width = viewerRect?.width || window.innerWidth;
    const height = viewerRect?.height || window.innerHeight;

    paginatorRef.current?.destroy();

    const paginator = new DevicePaginator(
      bookId,
      viewRef.current.book,
      {
        width,
        height,
        flow: settings.flow,
        columns: settings.columns,
        fontSize: settings.fontSize,
        fontFamily: settings.fontFamily,
        spacing: settings.spacing,
        margin: settings.margin,
        readerCSS,
      },
      (p) => {
        const lastLoc = (viewRef.current as any)?.lastLocation;
        if (lastLoc) {
          const secIdx = lastLoc.index ?? lastLoc.section?.current ?? 0;
          const page = lastLoc.page ?? 1;
          const pages = lastLoc.pages ?? 3;
          const frac = lastLoc.fraction ?? 0;
          const info = p.getPageInfo(secIdx, page, pages, frac);
          setPageInfo(info);
          updateRunningFooter(info);
        }
      }
    );

    paginatorRef.current = paginator;
    paginator.startBackgroundMeasurement();

    const lastLoc = (viewRef.current as any)?.lastLocation;
    if (lastLoc) {
      const secIdx = lastLoc.index ?? lastLoc.section?.current ?? 0;
      const page = lastLoc.page ?? 1;
      const pages = lastLoc.pages ?? 3;
      const frac = lastLoc.fraction ?? 0;
      paginator.updateLiveSection(secIdx, page, pages);
      const info = paginator.getPageInfo(secIdx, page, pages, frac);
      setPageInfo(info);
      updateRunningFooter(info);
    }
  }, [bookId, customFonts, settings, updateRunningFooter]);

  // Update styling in foliate-view
  const applyStyles = useCallback(() => {
    if (viewRef.current?.renderer) {
      const customFontsCss = fontManager.generateFontsCss(customFonts);
      viewRef.current.renderer.setStyles?.(getReaderCSS(settings, customFontsCss));
      viewRef.current.renderer.setAttribute?.('flow', settings.flow);
      
      const isMobile = isMobileDevice();
      const method = settings.pageTurnMethod || 'both';
      const allowSwipe = isMobile && (method === 'swipe' || method === 'both');
      viewRef.current.renderer.setAttribute?.('touch-swipe', allowSwipe ? 'true' : 'false');
      if ('touchSwipeEnabled' in viewRef.current.renderer) {
        viewRef.current.renderer.touchSwipeEnabled = allowSwipe;
      }

      const colCount =
        settings.columns === 'auto'
          ? window.innerWidth > 1000
            ? '2'
            : '1'
          : String(settings.columns);
      viewRef.current.renderer.setAttribute?.('max-column-count', colCount);
      viewRef.current.renderer.setAttribute?.('margin', `${settings.margin}px`);
      viewRef.current.renderer.setAttribute?.('gap', '6%');

      initDevicePaginator();
    }
  }, [settings, customFonts, initDevicePaginator]);

  // The book is opened by a long-running effect whose closure predates fonts
  // that finish loading meanwhile: it must apply the latest styles, not its own
  const applyStylesRef = useRef(applyStyles);
  applyStylesRef.current = applyStyles;

  useEffect(() => {
    applyStyles();
  }, [applyStyles]);

  // Observe container resizing for accurate pagination recalibration
  useEffect(() => {
    if (!viewerContainerRef.current) return;
    let resizeTimer: any;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        initDevicePaginator();
      }, 250);
    });
    observer.observe(viewerContainerRef.current);
    return () => {
      clearTimeout(resizeTimer);
      observer.disconnect();
    };
  }, [initDevicePaginator]);

  // Helper to determine viewport offset for iframe contents
  const getViewportOffset = useCallback((targetDoc?: Document) => {
    const viewRect = viewerContainerRef.current?.getBoundingClientRect() || { top: 0, left: 0 };
    const iframe = (targetDoc?.defaultView?.frameElement as HTMLElement) || null;
    const frameRect = iframe?.getBoundingClientRect();
    return {
      left: frameRect ? frameRect.left : viewRect.left,
      top: frameRect ? frameRect.top : viewRect.top,
    };
  }, []);

  // Helper to clear text selections across all reader documents
  const clearAllSelections = useCallback(() => {
    try {
      dismissOriginalContextMenu();
      const contents = viewRef.current?.renderer?.getContents() || [];
      for (const item of contents) {
        item.doc?.defaultView?.getSelection()?.removeAllRanges();
      }
      window.getSelection()?.removeAllRanges();
    } catch (e) {
      console.warn('Error clearing selection:', e);
    }
  }, []);

  // Initialize and load book
  useEffect(() => {
    let isCancelled = false;
    let objectUrlToRevoke: string | null = null;

    async function initBook() {
      if (!viewerContainerRef.current) return;

      isInitialLoadRef.current = true;
      lastPersistedCfiRef.current = null;
      cancelPendingLocationSave();

      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke);
        objectUrlToRevoke = null;
      }

      // Clean up previous view
      ttsPlayerRef.current?.stop();
      serverTtsPlayerRef.current?.stop();
      if (viewRef.current) {
        viewRef.current.close?.();
        viewRef.current.remove();
        viewRef.current = null;
      }

      viewerContainerRef.current.replaceChildren();

      // Create new foliate-view web component
      const view = document.createElement('foliate-view') as any;
      view.classList.add('foliate-host-element');
      viewerContainerRef.current.appendChild(view);
      viewRef.current = view;

      // A location change made by the reader: schedule saving it and count it
      // for the reading statistics.
      let lastSectionIndex: number | null = null;
      const handlePositionChange = (reason: string | undefined) => {
        const location = view.lastLocation;
        if (!location?.cfi) return;
        const previousSectionIndex = lastSectionIndex;
        lastSectionIndex = typeof location.index === 'number' ? location.index : null;
        // Restoring the stored position and jumping to a synced one are not
        // the reader's own moves
        if (isInitialLoadRef.current || isSyncNavigatingRef.current) return;
        // 'anchor': the engine re-anchored the same place after a layout
        // change (resize, images or fonts finishing loading, new styles).
        // The reader did not move, so there is nothing new to save or sync.
        if (reason === 'anchor') return;

        positionChangeSeqRef.current += 1;
        scheduleSaveDbProgress(location.cfi, location.fraction ?? 0);
        if (reason === 'page' || reason === 'scroll') {
          setQuickReturn(null);
        }
        const isScrubberSeek = isScrubberSeekingRef.current;
        isScrubberSeekingRef.current = false;
        // Turning the page over the end of a section is reported by the engine
        // as a navigation into the neighbouring section
        const isSectionTurn =
          reason === 'navigation' &&
          previousSectionIndex !== null &&
          lastSectionIndex !== null &&
          Math.abs(lastSectionIndex - previousSectionIndex) === 1;
        const isPageTurn =
          (reason === 'page' || reason === 'scroll' || reason === 'snap' || isSectionTurn) &&
          !isScrubberSeek;
        if (isPageTurn) {
          recordPageTurn();
        } else {
          // Jumps (contents, links, scrubber) are activity but not pages read
          recordActivityRef.current();
        }
      };

      // Register event listeners before opening/navigating to ensure initial page events are captured
      // Listen for relocate events
      view.addEventListener('relocate', (e: any) => {
        const detail = e.detail || {};
        const fraction = detail.fraction ?? 0;
        setProgressFraction(fraction);

        if (detail.cfi) {
          setCurrentCFI(detail.cfi);
          saveLastLocation(bookId, detail.cfi, fraction);
          // Saving the position for sync happens in `handlePositionChange`
          // below: this event does not say why the location changed.
        }

        if (detail.tocItem) {
          setCurrentHref(detail.tocItem.href);
          setChapterTitle(detail.tocItem.label || '');
        }

        const sectionIndex = detail.index ?? detail.section?.current ?? 0;
        const page = detail.page ?? 1;
        const pages = detail.pages ?? 3;

        paginatorRef.current?.updateLiveSection(sectionIndex, page, pages);

        const info = paginatorRef.current?.getPageInfo(sectionIndex, page, pages, fraction) || {
          bookPage: Math.max(1, Math.round(fraction * 100)),
          totalBookPages: 100,
          chapterPage: Math.max(1, page),
          totalChapterPages: paginatorRef.current?.calculateSectionPages(pages) || (settingsRef.current.flow === 'scrolled' ? Math.max(1, pages) : Math.max(1, pages > 2 ? pages - 2 : pages)),
          percent: Math.round(fraction * 100),
          isEstimated: false,
          sectionIndex,
        };

        setPageInfo(info);
        updateRunningFooter(info);

        const secondsPerPage = readingStatsRef.current?.averageSecondsPerPage && readingStatsRef.current.averageSecondsPerPage > 0
          ? readingStatsRef.current.averageSecondsPerPage
          : 60;
        const fullLocText = formatPageLocationText(info, settingsRef.current.footerDisplayMode || 'pages', secondsPerPage, t);
        setLocationLabel(fullLocText);
      });

      // Listen for history index changes
      view.history?.addEventListener('index-change', () => {
        setCanGoBack(Boolean(view.history?.canGoBack));
        setCanGoForward(Boolean(view.history?.canGoForward));
      });

      // The engine would open links that leave the book with `window.open`.
      // They are opened in the system browser by the click handler below
      // (web and mail links only), never by the WebView itself.
      view.addEventListener('external-link', (e: any) => {
        e.preventDefault();
      });

      // Footnote / Endnote interception & external link handling on link events
      view.addEventListener('link', async (e: any) => {
        const { a, href } = e.detail || {};
        if (href && (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:'))) {
          e.preventDefault();
          openExternalUrl(href);
          return;
        }
        if (isFootnoteOrEndnoteLink(a, href)) {
          e.preventDefault();
          const noteData = await extractFootnoteData(view.book, href, a);
          if (noteData) {
            setFootnote(noteData);
          } else {
            triggerJumpRef.current(() => view.goTo(href));
          }
        } else {
          // Internal document link: record jump position before foliate-js navigates
          triggerJumpRef.current();
        }
      });

      // Listen for section load to attach selection, contextmenu, and keyboard handlers
      view.addEventListener('load', (e: any) => {
        const { doc, index } = e.detail;

        // Listeners are owned by the iframe the document lives in. A new
        // document in the same iframe replaces them; listeners of iframes
        // that are gone are dropped. Other iframes that are still on screen
        // (the second page of a fixed-layout spread) keep theirs.
        const frameKey: Element | Document = doc.defaultView?.frameElement || doc;
        const controllers = sectionControllersRef.current;
        for (const [key, controller] of Array.from(controllers)) {
          const isGone = key instanceof Element ? !key.isConnected : !key.defaultView;
          if (key === frameKey || isGone) {
            controller.abort();
            controllers.delete(key);
          }
        }
        const sectionController = new AbortController();
        controllers.set(frameKey, sectionController);
        const { signal } = sectionController;

        // Input inside the book's iframe never reaches the top window: report
        // it to the reading-time tracker so reading a long page is not idle
        const handleFrameActivity = () => recordActivityRef.current();
        for (const type of ['pointerdown', 'pointermove', 'touchstart', 'keydown', 'wheel'] as const) {
          doc.addEventListener(type, handleFrameActivity, { passive: true, signal });
        }

        let selectionDismissedOnPointerDown = false;
        let pointerStartX = 0;
        let pointerStartY = 0;
        let pointerMoved = false;

        const extractAndOpenImage = (targetImg: Element, _isExplicitDoubleClick: boolean = false): boolean => {
          let src = '';
          let alt = '';
          let caption = '';
          let naturalW = 0;
          let naturalH = 0;

          if (targetImg.tagName.toLowerCase() === 'img') {
            const htmlImg = targetImg as HTMLImageElement;
            src = htmlImg.currentSrc || htmlImg.src || htmlImg.getAttribute('src') || '';
            alt = htmlImg.getAttribute('alt') || htmlImg.getAttribute('title') || '';
            caption = htmlImg.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || alt || '';
            naturalW = htmlImg.naturalWidth || 0;
            naturalH = htmlImg.naturalHeight || 0;
          } else if (targetImg.tagName.toLowerCase() === 'image') {
            src = targetImg.getAttribute('href') || targetImg.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || targetImg.getAttribute('xlink:href') || '';
            alt = targetImg.getAttribute('alt') || targetImg.getAttribute('title') || '';
            caption = targetImg.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || alt || '';
          } else if (targetImg.tagName.toLowerCase() === 'svg') {
            const imageSub = targetImg.querySelector('image');
            if (imageSub) {
              src = imageSub.getAttribute('href') || imageSub.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || imageSub.getAttribute('xlink:href') || '';
              alt = imageSub.getAttribute('alt') || imageSub.getAttribute('title') || '';
              caption = targetImg.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || alt || '';
            } else {
              try {
                const serialized = new XMLSerializer().serializeToString(targetImg);
                src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(serialized);
              } catch (err) {
                console.warn('Failed to serialize SVG:', err);
              }
            }
          }

          if (!src) return false;

          // Collect all images in current section doc
          const allImgNodes = Array.from(doc.querySelectorAll('img, svg image, svg')) as Element[];
          const collected: ViewerImageItem[] = [];
          let currentFoundIdx = 0;

          for (const el of allImgNodes) {
            let itemSrc = '';
            let itemAlt = '';
            let itemCap = '';
            let itemW = 0;
            let itemH = 0;

            if (el.tagName.toLowerCase() === 'img') {
              const hi = el as HTMLImageElement;
              itemSrc = hi.currentSrc || hi.src || hi.getAttribute('src') || '';
              itemW = hi.naturalWidth || 0;
              itemH = hi.naturalHeight || 0;
              const r = hi.getBoundingClientRect();
              if ((itemW > 0 && itemW <= 32 && itemH > 0 && itemH <= 32) || (r.width > 0 && r.width <= 24 && r.height > 0 && r.height <= 24)) {
                continue;
              }
              itemAlt = hi.getAttribute('alt') || hi.getAttribute('title') || '';
              itemCap = hi.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || itemAlt || '';
            } else if (el.tagName.toLowerCase() === 'image') {
              itemSrc = el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || el.getAttribute('xlink:href') || '';
              if (!itemSrc) continue;
              itemAlt = el.getAttribute('alt') || el.getAttribute('title') || '';
              itemCap = el.closest('figure')?.querySelector('figcaption')?.textContent?.trim() || itemAlt || '';
            } else if (el.tagName.toLowerCase() === 'svg') {
              if (el.querySelector('image')) continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 32 && r.height <= 32) continue;
              try {
                itemSrc = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(el));
              } catch {
                continue;
              }
            }

            if (itemSrc) {
              if (el === targetImg || (el.tagName.toLowerCase() === 'img' && itemSrc === src)) {
                currentFoundIdx = collected.length;
              }
              collected.push({
                src: itemSrc,
                alt: itemAlt,
                caption: itemCap,
                naturalWidth: itemW,
                naturalHeight: itemH,
              });
            }
          }

          setActiveImage({
            src,
            alt,
            caption,
            naturalWidth: naturalW,
            naturalHeight: naturalH,
            allImages: collected.length > 0 ? collected : undefined,
            currentIndex: currentFoundIdx,
          });
          return true;
        };

        // Double click inside iframe to quickly open/zoom image
        doc.addEventListener('dblclick', (ev: MouseEvent) => {
          const targetEl = ev.target as Element | null;
          const imgEl = (targetEl?.closest('img, image') ||
            (targetEl?.tagName?.toLowerCase() === 'svg' ? targetEl : targetEl?.closest('svg')?.querySelector('image') || null)) as Element | null;
          if (imgEl) {
            ev.preventDefault();
            ev.stopPropagation();
            extractAndOpenImage(imgEl, true);
          }
        }, { signal });

        // Pointerdown / mousedown on free space inside doc dismisses popover & selection
        doc.addEventListener('pointerdown', (ev: PointerEvent) => {
          resetScreenTimeoutRef.current();
          pointerStartX = ev.clientX;
          pointerStartY = ev.clientY;
          pointerMoved = false;
          dismissOriginalContextMenu();
          if (selectionRef.current) {
            const contents = view.renderer?.getContents() || [];
            const currentContent = contents.find((c: any) => c.index === index && c.overlayer);
            const [val] = currentContent?.overlayer?.hitTest({ x: ev.clientX, y: ev.clientY }) || [];
            if (!val) {
              selectionDismissedOnPointerDown = true;
              setSelection(null);
              doc.defaultView?.getSelection()?.removeAllRanges();
            }
          }
        }, { signal });

        doc.addEventListener('pointermove', (ev: PointerEvent) => {
          if (Math.hypot(ev.clientX - pointerStartX, ev.clientY - pointerStartY) > 12) {
            pointerMoved = true;
          }
        }, { signal });

        doc.addEventListener('pointerup', (ev: PointerEvent) => {
          if (pointerMoved) {
            const iframe = (doc.defaultView?.frameElement as HTMLElement) || null;
            const frameTop = iframe ? iframe.getBoundingClientRect().top : 0;
            const startScreenY = frameTop + pointerStartY;
            const endScreenY = frameTop + ev.clientY;
            const winHeight = window.innerHeight;
            const sat = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sat') || '0', 10) || 0;
            const sab = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sab') || '0', 10) || 0;
            const topDeadzone = Math.max(84, 62 + sat);
            const bottomDeadzone = Math.max(84, 62 + sab);

            // If swipe started or ended in top or bottom deadzone, reveal controls
            if (startScreenY <= topDeadzone || startScreenY >= (winHeight - bottomDeadzone) ||
                endScreenY <= topDeadzone || endScreenY >= (winHeight - bottomDeadzone)) {
              if (!showControlsRef.current) {
                setShowControls(true);
                scheduleAutoHideRef.current();
              }
            }
          }
        }, { signal });

        // Mouse move inside iframe for edge reveal & activity reset
        doc.addEventListener('mousemove', (ev: MouseEvent) => {
          if (!showControlsRef.current) {
            const clientY = ev.clientY;
            const docHeight = doc.defaultView?.innerHeight || window.innerHeight;
            if (clientY <= 36 || clientY >= docHeight - 36) {
              setShowControls(true);
              scheduleAutoHideRef.current();
            }
          } else {
            if (!isHoveringControlsRef.current) {
              scheduleAutoHideRef.current();
            }
          }
        }, { signal });

        // Keyboard navigation inside iframe
        doc.addEventListener('keydown', (ev: KeyboardEvent) => {
          resetScreenTimeoutRef.current();
          if (activeImageRef.current) {
            // The image viewer is open on top of the book: keys belong to it
            // (it listens on the top window), not to the page underneath
            ev.preventDefault();
            window.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: ev.key,
                code: ev.code,
                ctrlKey: ev.ctrlKey,
                shiftKey: ev.shiftKey,
                altKey: ev.altKey,
                metaKey: ev.metaKey,
              })
            );
            return;
          }
          if (ev.key === 'ArrowLeft' || ev.key === 'h') {
            view.goLeft();
            if (showControlsRef.current) scheduleAutoHideRef.current();
          } else if (ev.key === 'ArrowRight' || ev.key === 'l' || ev.key === ' ') {
            view.goRight();
            if (showControlsRef.current) scheduleAutoHideRef.current();
          } else if (ev.key === 'Escape') {
            if (activeImageRef.current) {
              setActiveImage(null);
              return;
            }
            if (selectionRef.current) {
              setSelection(null);
              clearAllSelections();
              return;
            }
            if (footnoteRef.current) {
              setFootnote(null);
              return;
            }
            if ((isMobile || !settingsRef.current.sidebarPinned) && settingsRef.current.sidebarOpen) {
              onUpdateSettings({ sidebarOpen: false });
              return;
            }
            setShowControls((prev) => {
              const next = !prev;
              if (next) scheduleAutoHideRef.current();
              else cancelAutoHideRef.current();
              return next;
            });
          } else if (ev.key === 'm' || ev.key === 'M') {
            setShowControls((prev) => {
              const next = !prev;
              if (next) scheduleAutoHideRef.current();
              else cancelAutoHideRef.current();
              return next;
            });
          }
        }, { signal });

        // Context menu replacement & integration (Desktop right-click / Touch long press)
        doc.addEventListener('contextmenu', (ev: MouseEvent) => {
          ev.preventDefault();
          ev.stopPropagation();

          // 1. Check if right-clicking on an existing annotation
          const contents = view.renderer?.getContents() || [];
          const currentContent = contents.find((c: any) => c.index === index && c.overlayer);
          const overlayer = currentContent?.overlayer;
          let hitAnnotationCfi: string | null = null;
          let hitRange: Range | null = null;

          if (overlayer) {
            const [val, rng] = overlayer.hitTest({ x: ev.clientX, y: ev.clientY });
            if (val) {
              hitAnnotationCfi = val;
              hitRange = rng;
            }
          }

          if (hitAnnotationCfi) {
            const ann = annotationsRef.current.find((a) => a.value === hitAnnotationCfi);
            if (ann) {
              const offset = getViewportOffset(doc);
              const rangeRect = hitRange?.getBoundingClientRect() || {
                left: ev.clientX,
                top: ev.clientY,
                width: 0,
                height: 20,
              };
              setSelection({
                text: ann.text,
                cfi: ann.value,
                sectionIndex: index,
                rect: {
                  x: offset.left + rangeRect.left,
                  y: offset.top + rangeRect.top,
                  width: rangeRect.width,
                  height: rangeRect.height,
                },
                existingAnnotation: ann,
              });
              return;
            }
          }

          // 2. Check if there is an active text selection in doc
          const sel = doc.defaultView?.getSelection();
          if (sel && !sel.isCollapsed && sel.toString().trim()) {
            const text = sel.toString().trim();
            if (text.length > 0) {
              const range = sel.getRangeAt(0);
              const cfi = view.getCFI(index, range);
              const existing = annotationsRef.current.find((a) => a.value === cfi);
              const rangeRect = range.getBoundingClientRect();
              const offset = getViewportOffset(doc);
              setSelection({
                text,
                cfi,
                sectionIndex: index,
                rect: {
                  x: offset.left + rangeRect.left,
                  y: offset.top + rangeRect.top,
                  width: rangeRect.width,
                  height: rangeRect.height,
                },
                existingAnnotation: existing,
              });
              return;
            }
          }

          // 3. Right-click on unselected text -> expand to word
          let targetRange: Range | null = null;
          if ((doc as any).caretRangeFromPoint) {
            targetRange = (doc as any).caretRangeFromPoint(ev.clientX, ev.clientY);
          } else if ((doc as any).caretPositionFromPoint) {
            const pos = (doc as any).caretPositionFromPoint(ev.clientX, ev.clientY);
            if (pos?.offsetNode) {
              const r = doc.createRange();
              r.setStart(pos.offsetNode, pos.offset);
              r.collapse(true);
              targetRange = r;
            }
          }

          if (targetRange && targetRange.startContainer.nodeType === Node.TEXT_NODE) {
            const textNode = targetRange.startContainer as Text;
            const textContent = textNode.textContent || '';
            const offset = targetRange.startOffset;

            let start = offset;
            while (start > 0 && !/\s|[.,/#!$%^&*;:{}=\-_`~()«»""'']/.test(textContent[start - 1])) {
              start--;
            }
            let end = offset;
            while (end < textContent.length && !/\s|[.,/#!$%^&*;:{}=\-_`~()«»""'']/.test(textContent[end])) {
              end++;
            }

            if (end > start) {
              const wordRange = doc.createRange();
              wordRange.setStart(textNode, start);
              wordRange.setEnd(textNode, end);
              const wordText = wordRange.toString().trim();
              if (wordText) {
                const selObj = doc.defaultView?.getSelection();
                selObj?.removeAllRanges();
                selObj?.addRange(wordRange);

                const cfi = view.getCFI(index, wordRange);
                const existing = annotationsRef.current.find((a) => a.value === cfi);
                const rangeRect = wordRange.getBoundingClientRect();
                const offsetPos = getViewportOffset(doc);

                setSelection({
                  text: wordText,
                  cfi,
                  sectionIndex: index,
                  rect: {
                    x: offsetPos.left + rangeRect.left,
                    y: offsetPos.top + rangeRect.top,
                    width: rangeRect.width,
                    height: rangeRect.height,
                  },
                  existingAnnotation: existing,
                });
                return;
              }
            }
          }

          // 4. Right-click on empty space -> dismiss popover
          setSelection(null);
          clearAllSelections();
        }, { signal });

        // Text selection for highlights & annotations (mouse drag / touch selection)
        doc.addEventListener('pointerup', () => {
          setTimeout(() => {
            const sel = doc.defaultView?.getSelection();
            if (sel && !sel.isCollapsed && sel.toString().trim()) {
              const text = sel.toString().trim();
              if (text.length > 0) {
                const range = sel.getRangeAt(0);
                const cfi = view.getCFI(index, range);
                const rangeRect = range.getBoundingClientRect();
                const offset = getViewportOffset(doc);
                const existing = annotationsRef.current.find((a) => a.value === cfi);

                setSelection({
                  text,
                  cfi,
                  sectionIndex: index,
                  rect: {
                    x: offset.left + rangeRect.left,
                    y: offset.top + rangeRect.top,
                    width: rangeRect.width,
                    height: rangeRect.height,
                  },
                  existingAnnotation: existing,
                });
              }
            }
          }, 20);
        }, { signal });

        // Click handler inside iframe: footnote opening, unpinned sidebar dismissal, controls toggle & mobile tap navigation
        doc.addEventListener('click', async (ev: MouseEvent) => {
          // If the user was dragging/swiping or selecting text, do not treat as a tap
          if (pointerMoved) {
            pointerMoved = false;
            return;
          }

          // 1. If selection was dismissed on pointerdown, do not toggle controls or turn pages
          if (selectionDismissedOnPointerDown) {
            selectionDismissedOnPointerDown = false;
            return;
          }

          // 2. Unpinned sidebar dismissal
          if ((isMobile || !settingsRef.current.sidebarPinned) && settingsRef.current.sidebarOpen) {
            onUpdateSettings({ sidebarOpen: false });
            return;
          }

          const targetEl = ev.target as Element | null;
          const imgEl = (targetEl?.closest('img, image') ||
            (targetEl?.tagName?.toLowerCase() === 'svg' ? targetEl : targetEl?.closest('svg')?.querySelector('image') || null)) as Element | null;

          // 3. Footnote / endnote / external link click
          const a = targetEl?.closest('a[href]');
          if (a) {
            const href = a.getAttribute('href') || '';
            if (href && (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:'))) {
              ev.preventDefault();
              ev.stopPropagation();
              openExternalUrl(href);
              return;
            }
            if (isFootnoteOrEndnoteLink(a, href)) {
              ev.preventDefault();
              ev.stopPropagation();
              const noteData = await extractFootnoteData(view.book, href, a);
              if (noteData) {
                setFootnote(noteData);
              } else {
                triggerJumpRef.current(() => view.goTo(href));
              }
              return;
            }
            if (!imgEl) {
              triggerJumpRef.current();
              return;
            }
          }

          // 3.5 Image viewer click
          if (imgEl) {
            const isPrePaginated = view.book?.rendition?.layout === 'pre-paginated';
            const method = settingsRef.current.pageTurnMethod || 'both';
            const allowTapTurn = isMobile && (method === 'tap' || method === 'both');

            if (isPrePaginated && allowTapTurn && !showControlsRef.current) {
              const viewerRect = viewerContainerRef.current?.getBoundingClientRect() || {
                left: 0,
                top: 0,
                width: window.innerWidth,
                height: window.innerHeight,
              };
              const iframe = (doc.defaultView?.frameElement as HTMLElement) || null;
              const frameRect = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
              const tapScreenX = frameRect.left + ev.clientX - viewerRect.left;
              const screenWidth = viewerRect.width || window.innerWidth;
              const xRatio = tapScreenX / screenWidth;

              if (xRatio <= 0.30 || xRatio >= 0.70) {
                // Let edge taps turn pages on comic books
              } else {
                ev.preventDefault();
                ev.stopPropagation();
                if (extractAndOpenImage(imgEl)) return;
              }
            } else {
              const rect = imgEl.getBoundingClientRect();
              const nw = (imgEl as HTMLImageElement).naturalWidth || 0;
              const nh = (imgEl as HTMLImageElement).naturalHeight || 0;
              const isTiny = (nw > 0 && nw <= 32 && nh > 0 && nh <= 32) || (rect.width > 0 && rect.width <= 24 && rect.height > 0 && rect.height <= 24);

              if (!isTiny) {
                ev.preventDefault();
                ev.stopPropagation();
                if (extractAndOpenImage(imgEl)) return;
              }
            }
          }

          // 4. If an annotation was clicked (overlayer hit test), view.js emits show-annotation
          const contents = view.renderer?.getContents() || [];
          const currentContent = contents.find((c: any) => c.index === index && c.overlayer);
          const [val] = currentContent?.overlayer?.hitTest({ x: ev.clientX, y: ev.clientY }) || [];
          if (val) {
            return;
          }

          // 5. If settings popover is open, dismiss it on tap
          if (isSettingsOpenRef.current) {
            setIsSettingsOpen(false);
            return;
          }
          if (isTtsOpenRef.current) {
            setIsTtsOpen(false);
            return;
          }

          // 6. Clean click without text selection
          const sel = doc.defaultView?.getSelection();
          if (!sel || sel.isCollapsed || !sel.toString().trim()) {
            const isMobile = isMobileDevice();
            const method = settingsRef.current.pageTurnMethod || 'both';
            const allowTapTurn = isMobile && (method === 'tap' || method === 'both');

            if (allowTapTurn) {
              if (showControlsRef.current) {
                // If controls are visible, tapping hides controls
                setShowControls(false);
                cancelAutoHideRef.current();
              } else {
                // If controls are hidden, use 30% back / 70% forward with center/top reveal
                const viewerRect = viewerContainerRef.current?.getBoundingClientRect() || {
                  left: 0,
                  top: 0,
                  width: window.innerWidth,
                  height: window.innerHeight,
                };
                const iframe = (doc.defaultView?.frameElement as HTMLElement) || null;
                const frameRect = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };

                const tapScreenX = frameRect.left + ev.clientX - viewerRect.left;
                const tapScreenY = frameRect.top + ev.clientY - viewerRect.top;

                const screenWidth = viewerRect.width || window.innerWidth;
                const screenHeight = viewerRect.height || window.innerHeight;

                const xRatio = tapScreenX / screenWidth;
                const yRatio = tapScreenY / screenHeight;

                const sat = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sat') || '0', 10) || 0;
                const sab = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sab') || '0', 10) || 0;
                const topDeadzone = Math.max(84, 62 + sat);
                const bottomDeadzone = Math.max(84, 62 + sab);

                const isCenterTap = xRatio >= 0.35 && xRatio <= 0.65 && yRatio >= 0.35 && yRatio <= 0.65;
                const isTopBarTap = tapScreenY <= topDeadzone;
                const isBottomBarTap = tapScreenY >= (screenHeight - bottomDeadzone);

                if (isCenterTap || isTopBarTap || isBottomBarTap) {
                  setShowControls(true);
                  scheduleAutoHideRef.current();
                } else if (xRatio <= 0.30) {
                  // Left 30% goes back
                  view.goLeft();
                } else {
                  // Remaining 70% goes forward
                  view.goRight();
                }
              }
            } else {
              // Desktop or Mobile with swipe-only -> toggle controls
              setShowControls((prev) => {
                const next = !prev;
                if (next) scheduleAutoHideRef.current();
                else cancelAutoHideRef.current();
                return next;
              });
            }
          }
        }, { signal });
      });

      // Overlay & Annotation rendering
      view.addEventListener('create-overlay', () => {
        const currentAnns = annotationsRef.current;
        for (const ann of currentAnns) {
          view.addAnnotation(ann);
        }
      });

      view.addEventListener('draw-annotation', (e: any) => {
        const { draw, annotation } = e.detail;
        const { color, style } = annotation;
        const drawFunc = (style && (Overlayer as any)[style]) || Overlayer.highlight;
        const hexColor = getAnnotationColor(color).hex;
        draw(drawFunc, { color: hexColor });
      });

      view.addEventListener('show-annotation', (e: any) => {
        const cfi = e.detail.value;
        const ann = annotationsRef.current.find((a) => a.value === cfi);
        if (ann) {
          const contents = view.renderer?.getContents() || [];
          const contentItem = contents.find((c: any) => c.index === e.detail.index);
          const targetDoc = contentItem?.doc;
          const offset = getViewportOffset(targetDoc);
          const rangeRect = e.detail.range?.getBoundingClientRect() || {
            left: 100,
            top: 100,
            width: 100,
            height: 20,
          };

          setSelection({
            text: ann.text,
            cfi: ann.value,
            sectionIndex: e.detail.index ?? 0,
            rect: {
              x: offset.left + rangeRect.left,
              y: offset.top + rangeRect.top,
              width: rangeRect.width,
              height: rangeRect.height,
            },
            existingAnnotation: ann,
          });
        }
      });

      try {
        await view.open(bookSource);
        if (isCancelled) return;

        const { book } = view;

        // Scripts shipped inside a book are never loaded. The CSP is what
        // really blocks them; this only stops the engine from preparing them.
        book.transformTarget?.addEventListener?.('load', (e: any) => {
          if (e.detail?.isScript) e.detail.allow = false;
        });

        // The renderer reports why the location changed; the view has already
        // updated `lastLocation` when this listener runs.
        view.renderer?.addEventListener?.('relocate', (e: any) => {
          handlePositionChange(e.detail?.reason);
        });

        // Extract metadata
        const title = formatLanguageMap(book.metadata?.title) || 'Untitled Book';
        const author = formatContributor(book.metadata?.author || book.metadata?.creator);
        const publisher = formatContributor(book.metadata?.publisher);
        const language = formatLanguageMap(book.metadata?.language);
        const description = formatLanguageMap(book.metadata?.description);
        const identifier = formatLanguageMap(book.metadata?.identifier);
        const published = formatLanguageMap(book.metadata?.published || book.metadata?.date);
        const subject = book.metadata?.subject;

        let coverUrl: string | undefined;
        let coverBlob: Blob | null = null;
        try {
          coverBlob = await Promise.resolve(book.getCover?.());
          if (coverBlob) {
            coverUrl = URL.createObjectURL(coverBlob);
            objectUrlToRevoke = coverUrl;
          }
        } catch (e) {
          console.warn('Cover extraction failed:', e);
        }

        if (isCancelled) {
          if (objectUrlToRevoke) {
            URL.revokeObjectURL(objectUrlToRevoke);
            objectUrlToRevoke = null;
          }
          return;
        }

        // Persist extracted metadata & cover thumbnail to recent books and local cache
        if (coverBlob) {
          storeBookCover(bookId, coverBlob).catch(console.error);
          blobToThumbnailDataUrl(coverBlob)
            .then((thumbUrl) => {
              saveLocalBookCache(bookId, {
                title: title !== 'Untitled Book' ? title : undefined,
                author: author !== 'Unknown Author' ? author : undefined,
                coverUrl: thumbUrl,
                extracted: true,
              });
              updateRecentBookMetadata(bookId, {
                title: title !== 'Untitled Book' ? title : undefined,
                author: author !== 'Unknown Author' ? author : undefined,
                coverUrl: thumbUrl,
              });
            })
            .catch(() => {
              saveLocalBookCache(bookId, {
                title: title !== 'Untitled Book' ? title : undefined,
                author: author !== 'Unknown Author' ? author : undefined,
                extracted: true,
              });
              updateRecentBookMetadata(bookId, {
                title: title !== 'Untitled Book' ? title : undefined,
                author: author !== 'Unknown Author' ? author : undefined,
              });
            });
        } else {
          saveLocalBookCache(bookId, {
            title: title !== 'Untitled Book' ? title : undefined,
            author: author !== 'Unknown Author' ? author : undefined,
            extracted: true,
          });
          updateRecentBookMetadata(bookId, {
            title: title !== 'Untitled Book' ? title : undefined,
            author: author !== 'Unknown Author' ? author : undefined,
          });
        }

        const metaObj: BookMetadata = {
          title,
          author,
          publisher,
          language,
          description,
          identifier,
          published,
          subject,
          coverUrl,
        };
        setMetadata(metaObj);
        document.title = `${title} — Folio`;

        // Extract TOC
        if (book.toc) {
          setTOC(book.toc);
        }

        // Apply visual styles
        applyStylesRef.current();

        // Load annotations & bookmarks from SQLite
        const [loadedAnns, loadedBms] = await Promise.all([
          loadDbAnnotations(bookId),
          loadDbBookmarks(bookId),
        ]);
        updateAnnotations(loadedAnns);
        updateBookmarks(loadedBms);

        // Restore saved location or text start
        const savedLoc = await loadDbLastLocation(bookId);
        if (isCancelled) return;

        // `goTo` reports nothing when the target cannot be shown (a position
        // from another edition of the file, a location this book does not
        // understand): `lastLocation` stays empty then. Never leave the
        // reader on a blank page: fall back to the stored percentage, then
        // to the start of the text.
        const isShown = () => Boolean(view.lastLocation);
        if (savedLoc?.cfi) {
          await view.goTo(savedLoc.cfi);
        }
        if (!isShown() && savedLoc?.fraction != null && savedLoc.fraction > 0) {
          try {
            await view.goToFraction(Math.min(1, savedLoc.fraction));
          } catch (e) {
            console.warn('Could not restore position by fraction:', e);
          }
        }
        if (!isShown()) {
          await view.init({ showTextStart: true });
        }
        if (isCancelled) return;

        // What is on screen now is what the database holds (or, for a book
        // that was never read, nothing worth storing): it is not saved again.
        lastPersistedCfiRef.current = view.lastLocation?.cfi ?? savedLoc?.cfi ?? null;

        if (viewRef.current) {
          for (const ann of loadedAnns) {
            viewRef.current.addAnnotation(ann);
          }
        }

        // The stored position is on screen: from here on page turns are the
        // reader's own and are saved, even while the server is still being
        // asked for its position (up to 30 s when it cannot be reached).
        isInitialLoadRef.current = false;
        const movesBeforePull = positionChangeSeqRef.current;

        // 1. Pull latest progress from server and navigate to it if the sync kept it
        try {
          const remoteProgress = await pullBookProgress(bookId);
          if (!isCancelled && remoteProgress?.success && remoteProgress.location) {
            const remoteLoc = remoteProgress.location;
            const remotePct = Math.round(remoteProgress.progressPercent || 0);

            if (positionChangeSeqRef.current !== movesBeforePull) {
              // Pages were turned while the answer was on its way: a late
              // answer must not throw the reader back
              keepLocalPositionAfterSync(remoteLoc);
            } else if (remoteLoc !== savedLoc?.cfi && viewRef.current) {
              await jumpToSyncedLocation(remoteLoc);
              showSyncToast(t('reader.syncSuccess', { percent: remotePct }), 'success');
            }
          }
        } catch (err) {
          console.warn('Auto progress fetch on book open failed:', err);
        }

        if (!isCancelled) {
          // 2. Only after progress is settled, trigger background sync for bookmarks, annotations, and sessions
          syncBookData(bookId)
            .then(async (res) => {
              if (isCancelled) return;
              if (
                res &&
                (res.bookmarksSynced > 0 || res.annotationsSynced > 0 || res.progressSynced)
              ) {
                const [syncedAnns, syncedBms] = await Promise.all([
                  loadDbAnnotations(bookId),
                  loadDbBookmarks(bookId),
                ]);
                if (isCancelled) return;
                if (viewRef.current) {
                  const currentAnns = annotationsRef.current;
                  const removedAnns = currentAnns.filter(
                    (old) => !syncedAnns.some((curr) => curr.value === old.value || curr.id === old.id)
                  );
                  for (const ann of removedAnns) {
                    viewRef.current.deleteAnnotation({ value: ann.value });
                  }
                  for (const ann of syncedAnns) {
                    viewRef.current.addAnnotation(ann);
                  }
                }
                updateAnnotations(syncedAnns);
                updateBookmarks(syncedBms);
              }
            })
            .catch(console.warn);

          setSectionFractions(view.getSectionFractions() || []);
        }
      } catch (err: any) {
        console.error('Failed to open book with foliate-js:', err);
        setBookOpenError(String(err?.stack || err?.message || err));
      }
    }

    initBook();

    return () => {
      isCancelled = true;
      for (const controller of sectionControllersRef.current.values()) {
        controller.abort();
      }
      sectionControllersRef.current.clear();
      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke);
        objectUrlToRevoke = null;
      }
      paginatorRef.current?.destroy();
      paginatorRef.current = null;
      ttsPlayerRef.current?.stop();
      serverTtsPlayerRef.current?.stop();
      if (viewRef.current) {
        try {
          viewRef.current.close?.();
          viewRef.current.remove?.();
        } catch (e) {
          console.warn('Error closing foliate view:', e);
        }
        viewRef.current = null;
      }
      if (!isClosingRef.current) {
        // Fallback for unmounts not triggered via handleClose: flush then sync sequentially
        flushSession()
          .then(() => syncBookData(bookId))
          .catch(console.warn);
      }
    };
  }, [bookId, bookSource, flushSession, showSyncToast, t, updateAnnotations, updateBookmarks, cancelPendingLocationSave, scheduleSaveDbProgress, jumpToSyncedLocation, keepLocalPositionAfterSync, recordPageTurn]);

  // Window resize handler for column adjustments
  useEffect(() => {
    const handleResize = () => {
      applyStyles();
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [applyStyles]);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      // Don't capture when typing in inputs/textareas
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }

      // While the image viewer is open the keys are its own (it has its own
      // window listener): arrows must not turn the page underneath
      if (activeImage) {
        return;
      }

      if ((e.altKey && e.key === 'ArrowLeft') || e.key === 'BrowserBack') {
        e.preventDefault();
        handleHistoryBack();
        return;
      }
      if ((e.altKey && e.key === 'ArrowRight') || e.key === 'BrowserForward') {
        e.preventDefault();
        handleHistoryForward();
        return;
      }
      if ((e.ctrlKey && e.key === 'ArrowLeft') || e.key === '[') {
        e.preventDefault();
        handlePrevChapter();
        return;
      }
      if ((e.ctrlKey && e.key === 'ArrowRight') || e.key === ']') {
        e.preventDefault();
        handleNextChapter();
        return;
      }

      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        viewRef.current?.goLeft();
        if (showControls) scheduleAutoHide();
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        viewRef.current?.goRight();
        if (showControls) scheduleAutoHide();
      } else if (e.key === 'Escape') {
        if (selection) {
          setSelection(null);
          clearAllSelections();
          return;
        }
        if (isSettingsOpen) {
          setIsSettingsOpen(false);
          return;
        }
        if (isBookInfoOpen) {
          setIsBookInfoOpen(false);
          return;
        }
        if (footnote) {
          setFootnote(null);
          return;
        }
        if ((isMobile || !settings.sidebarPinned) && settings.sidebarOpen) {
          onUpdateSettings({ sidebarOpen: false });
          return;
        }
        setShowControls((prev) => {
          const next = !prev;
          if (next) scheduleAutoHide();
          else cancelAutoHide();
          return next;
        });
      } else if (e.key === 'm' || e.key === 'M') {
        setShowControls((prev) => {
          const next = !prev;
          if (next) scheduleAutoHide();
          else cancelAutoHide();
          return next;
        });
      }
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        handleHistoryBack();
      } else if (e.button === 4) {
        e.preventDefault();
        handleHistoryForward();
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [activeImage, selection, isSettingsOpen, isBookInfoOpen, footnote, settings, onUpdateSettings, showControls, scheduleAutoHide, cancelAutoHide, clearAllSelections, isMobile, handleHistoryBack, handleHistoryForward, handlePrevChapter, handleNextChapter]);

  // TOC Navigation
  const handleSelectTOC = (href: string) => {
    if (selectionRef.current) {
      setSelection(null);
      clearAllSelections();
    }
    triggerJump(() => viewRef.current?.goTo(href));
    if (isMobile || !settings.sidebarPinned) {
      onUpdateSettings({ sidebarOpen: false });
    }
  };

  // Annotations management
  const handleSaveAnnotation = async (data: {
    id?: string;
    value: string;
    text: string;
    color: string;
    style?: 'highlight' | 'underline' | 'squiggly' | 'strikethrough';
    note?: string;
    sectionIndex: number;
  }) => {
    const colorKey = getAnnotationColorKey(data.color);
    const existing =
      selection?.existingAnnotation ||
      annotationsRef.current.find((a) => (data.id && a.id === data.id) || a.value === data.value);

    const newAnn: Annotation = {
      id:
        data.id ||
        existing?.id ||
        `ann-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      bookId,
      value: data.value,
      color: colorKey,
      style: data.style || existing?.style || 'highlight',
      text: data.text,
      note: data.note,
      createdAt: existing?.createdAt || new Date().toISOString(),
      chapterTitle: existing?.chapterTitle || chapterTitle,
      sectionIndex: data.sectionIndex ?? existing?.sectionIndex,
    };

    await saveDbAnnotation(newAnn);
    const updated = await loadDbAnnotations(bookId);
    updateAnnotations(updated);
    viewRef.current?.addAnnotation(newAnn);
    clearAllSelections();
    setSelection(null);
    syncBookData(bookId).catch(console.warn);
  };

  const handleDeleteAnnotation = async (idOrValue: string) => {
    const target = annotationsRef.current.find(
      (a) => a.id === idOrValue || a.value === idOrValue
    );
    const value = target ? target.value : idOrValue;

    await deleteDbAnnotation(bookId, idOrValue);
    const updated = await loadDbAnnotations(bookId);
    updateAnnotations(updated);
    viewRef.current?.deleteAnnotation({ value });
    clearAllSelections();
    setSelection(null);
    syncBookData(bookId).catch(console.warn);
  };

  const handleSelectAnnotation = (ann: Annotation) => {
    triggerJump(() => viewRef.current?.showAnnotation(ann));
    if (isMobile || !settings.sidebarPinned) {
      onUpdateSettings({ sidebarOpen: false });
    }
  };

  // Bookmarks management
  const handleAddCurrentBookmark = async () => {
    if (!currentCFI) return;
    const newBm: Bookmark = {
      id: `bm-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      bookId,
      cfi: currentCFI,
      fraction: progressFraction,
      locationLabel,
      chapterTitle,
      createdAt: new Date().toISOString(),
    };
    await saveDbBookmark(newBm);
    const updated = await loadDbBookmarks(bookId);
    updateBookmarks(updated);
    syncBookData(bookId).catch(console.warn);
  };

  const handleDeleteBookmark = async (id: string) => {
    await deleteDbBookmark(bookId, id);
    const updated = await loadDbBookmarks(bookId);
    updateBookmarks(updated);
    syncBookData(bookId).catch(console.warn);
  };

  const handleSelectBookmark = (bm: Bookmark) => {
    if (selectionRef.current) {
      setSelection(null);
      clearAllSelections();
    }
    triggerJump(() => viewRef.current?.goTo(bm.cfi));
    if (isMobile || !settings.sidebarPinned) {
      onUpdateSettings({ sidebarOpen: false });
    }
  };

  return (
    <div
      className={`foliate-reader-root theme-${settings.theme} ${
        showControls ? 'controls-visible' : 'controls-hidden'
      }`}
    >
      {bookOpenError && (
        <div style={{ position: 'fixed', inset: 0, backgroundColor: '#ffffff', color: '#b91c1c', zIndex: 999999, padding: '32px', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 'bold' }}>Error Opening Book</h2>
          <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'monospace', fontSize: '13px', backgroundColor: '#fef2f2', padding: '16px', borderRadius: '8px', border: '1px solid #fecaca' }}>
            {bookOpenError}
          </pre>
          <button onClick={handleClose} style={{ alignSelf: 'flex-start', padding: '8px 16px', borderRadius: '6px', backgroundColor: '#3584e4', color: '#fff', border: 'none', cursor: 'pointer', fontWeight: 600 }}>
            Back to Library
          </button>
        </div>
      )}
      {/* Top Header Bar matching Screenshots 1 & 3 */}
      <HeaderBar
        onBackToLibrary={handleClose}
        onToggleSidebar={() =>
          onUpdateSettings({
            sidebarOpen: !settings.sidebarOpen,
          })
        }
        isSidebarOpen={settings.sidebarOpen}
        onHistoryBack={handleHistoryBack}
        onHistoryForward={handleHistoryForward}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onToggleSettings={() => {
          setIsSettingsOpen((prev) => !prev);
          setIsTtsOpen(false);
          if (showControls) cancelAutoHide();
        }}
        isSettingsOpen={isSettingsOpen}
        settingsBtnRef={settingsBtnRef}
        onToggleTts={() => {
          setIsTtsOpen((prev) => !prev);
          setIsSettingsOpen(false);
          if (showControls) cancelAutoHide();
        }}
        isTtsActive={isTtsOpen || ttsState !== 'idle'}
        ttsBtnRef={ttsBtnRef}
        chapterTitle={chapterTitle}
        onUpdateChapters={chapterCopy ? handleUpdateChapters : undefined}
        isUpdatingChapters={isUpdatingChapters}
        onMouseEnter={() => {
          isHoveringControlsRef.current = true;
          cancelAutoHide();
        }}
        onMouseLeave={() => {
          isHoveringControlsRef.current = false;
          if (showControls) scheduleAutoHide();
        }}
      />

      {/* Main Workspace: Sidebar + Reader */}
      <div className="reader-workspace">
        {/* Floating backdrop for unpinned sidebar (always on mobile or when unpinned on desktop) */}
        {(isMobile || !settings.sidebarPinned) && settings.sidebarOpen && (
          <div
            className="sidebar-floating-backdrop"
            onClick={() => onUpdateSettings({ sidebarOpen: false })}
            title="Click to close sidebar"
          />
        )}

        {/* Foliate Sidebar */}
        <Sidebar
          isOpen={settings.sidebarOpen}
          isPinned={isPinned}
          onTogglePin={
            isMobile
              ? undefined
              : () =>
                  onUpdateSettings({
                    sidebarPinned: !settings.sidebarPinned,
                    sidebarOpen: true,
                  })
          }
          activeTab={settings.activeTab}
          onTabChange={(tab) => onUpdateSettings({ activeTab: tab })}
          metadata={metadata}
          toc={toc}
          currentHref={currentHref}
          onSelectTOC={handleSelectTOC}
          annotations={annotations}
          onSelectAnnotation={handleSelectAnnotation}
          onDeleteAnnotation={handleDeleteAnnotation}
          bookmarks={bookmarks}
          onSelectBookmark={handleSelectBookmark}
          onDeleteBookmark={handleDeleteBookmark}
          onAddCurrentBookmark={handleAddCurrentBookmark}
          onOpenBookInfo={() => setIsBookInfoOpen(true)}
          onSyncProgress={handleSyncProgress}
          isSyncing={isSyncing}
        />

        {/* Reader Canvas Area */}
        <main
          className="reader-canvas-area"
          onClick={(e) => {
            dismissOriginalContextMenu();
            if (isSettingsOpen) {
              setIsSettingsOpen(false);
              return;
            }
            if ((isMobile || !settings.sidebarPinned) && settings.sidebarOpen) {
              onUpdateSettings({ sidebarOpen: false });
              return;
            }
            // If tapped directly on outer canvas / margin area on mobile
            const targetEl = e.target as HTMLElement;
            const isCanvasOrHost =
              e.target === e.currentTarget ||
              targetEl.classList?.contains('foliate-viewport-wrap') ||
              targetEl.tagName?.toLowerCase() === 'foliate-view' ||
              targetEl.closest?.('foliate-view') !== null;

            if (isCanvasOrHost) {
              const isMobile = isMobileDevice();
              const method = settings.pageTurnMethod || 'both';
              const allowTapTurn = isMobile && (method === 'tap' || method === 'both');
              if (allowTapTurn) {
                if (showControls) {
                  setShowControls(false);
                  cancelAutoHide();
                } else {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const tapScreenY = e.clientY - rect.top;
                  const xRatio = (e.clientX - rect.left) / rect.width;
                  const yRatio = (e.clientY - rect.top) / rect.height;

                  const sat = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sat') || '0', 10) || 0;
                  const sab = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sab') || '0', 10) || 0;
                  const topDeadzone = Math.max(84, 62 + sat);
                  const bottomDeadzone = Math.max(84, 62 + sab);

                  const isCenterTap = xRatio >= 0.35 && xRatio <= 0.65 && yRatio >= 0.35 && yRatio <= 0.65;
                  const isTopBarTap = tapScreenY <= topDeadzone;
                  const isBottomBarTap = tapScreenY >= (rect.height - bottomDeadzone);

                  if (isCenterTap || isTopBarTap || isBottomBarTap) {
                    setShowControls(true);
                    scheduleAutoHide();
                  } else if (xRatio <= 0.30) {
                    viewRef.current?.goLeft();
                  } else {
                    viewRef.current?.goRight();
                  }
                }
              }
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            dismissOriginalContextMenu();
            if (isSettingsOpen) {
              setIsSettingsOpen(false);
            }
            if (selectionRef.current) {
              setSelection(null);
              clearAllSelections();
            }
          }}
          onPointerDown={() => {
            dismissOriginalContextMenu();
            if (isSettingsOpen) {
              setIsSettingsOpen(false);
            }
            if (selectionRef.current) {
              setSelection(null);
              clearAllSelections();
            }
          }}
        >
          {/* Foliate-view container */}
          <div className="foliate-viewport-wrap" ref={viewerContainerRef} />

          {/* Floating Quick Return Chip */}
          <QuickReturnChip
            visible={Boolean(quickReturn?.visible)}
            direction={quickReturn?.direction || 'back'}
            label={quickReturn?.label || ''}
            onClick={quickReturn?.direction === 'forward' ? handleHistoryForward : handleHistoryBack}
            onDismiss={() => setQuickReturn(null)}
          />

          {/* Read-aloud controls while the panel is closed */}
          {!isTtsOpen && (
            <TtsMiniPlayer
              playbackState={ttsState}
              onPause={handleTtsPause}
              onResume={handleTtsResume}
              onStop={handleTtsStop}
              onOpenPanel={() => setIsTtsOpen(true)}
            />
          )}

          {/* Bottom Progress Scrubber */}
          <ProgressScrubber
            fraction={progressFraction}
            pageInfo={pageInfo}
            locationLabel={locationLabel}
            averageSecondsPerPage={readingStats?.averageSecondsPerPage ?? undefined}
            displayMode={settings.footerDisplayMode || 'pages'}
            onDisplayModeChange={(mode) => onUpdateSettings({ footerDisplayMode: mode })}
            onSeek={(frac) => {
              if (selectionRef.current) {
                setSelection(null);
                clearAllSelections();
              }
              isScrubberSeekingRef.current = true;
              viewRef.current?.goToFraction(frac);
            }}
            onPrev={() => viewRef.current?.goLeft()}
            onNext={() => viewRef.current?.goRight()}
            onPrevChapter={handlePrevChapter}
            onNextChapter={handleNextChapter}
            hasPrevChapter={hasPrevChapter}
            hasNextChapter={hasNextChapter}
            sectionFractions={sectionFractions}
            onMouseEnter={() => {
              isHoveringControlsRef.current = true;
              cancelAutoHide();
            }}
            onMouseLeave={() => {
              isHoveringControlsRef.current = false;
              if (showControls) scheduleAutoHide();
            }}
          />
        </main>
      </div>

      {/* Settings Popover / Bottom Sheet */}
      <SettingsPopover
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={onUpdateSettings}
        triggerRef={settingsBtnRef}
      />

      {/* Read-aloud Panel */}
      <TtsPanel
        isOpen={isTtsOpen}
        onClose={() => setIsTtsOpen(false)}
        triggerRef={ttsBtnRef}
        playbackState={ttsState}
        onPlay={handleTtsPlay}
        onPause={handleTtsPause}
        onResume={handleTtsResume}
        onStop={handleTtsStop}
        settings={settings}
        onUpdateSettings={onUpdateSettings}
        engine={ttsEngine}
        serverConfigured={serverConfigured}
        serverBookId={serverBookId}
        trackBelongs={trackBelongs}
        onAudioChanged={handleAudioChanged}
        bookLanguage={bookLanguageOf(metadata)}
      />

      {/* Selection / Annotation Popover */}
      <AnnotationPopover
        selection={selection}
        onClose={() => {
          setSelection(null);
          clearAllSelections();
        }}
        onShowOriginalMenu={() => {
          setSelection(null);
        }}
        onSave={handleSaveAnnotation}
        onDelete={handleDeleteAnnotation}
      />

      {/* Image Viewer Modal */}
      {activeImage && (
        <ImageViewerModal
          imageData={activeImage}
          bookTitle={metadata?.title}
          onClose={() => setActiveImage(null)}
        />
      )}

      {/* Footnote / Endnote Modal */}
      <FootnoteModal
        footnote={footnote}
        onClose={() => setFootnote(null)}
        onNavigate={(href) => triggerJump(() => viewRef.current?.goTo(href))}
      />

      {/* Book Metadata Info Modal */}
      <BookInfoModal
        isOpen={isBookInfoOpen}
        onClose={() => setIsBookInfoOpen(false)}
        metadata={metadata}
        bookId={bookId}
        progressPercent={progressFraction * 100}
        currentChapter={chapterTitle}
        pageInfo={pageInfo}
        readingStats={readingStats}
        onSyncProgress={handleSyncProgress}
        isSyncing={isSyncing}
        syncMessage={syncMessage}
        onResetStats={refreshStats}
      />

      {/* Sync Toast Notification */}
      {syncToast && (
        <div className={`reader-toast-notification toast-${syncToast.type || 'info'}`}>
          <RefreshCw size={15} className={isSyncing || isUpdatingChapters ? 'spinner' : ''} />
          <span>{syncToast.message}</span>
        </div>
      )}
    </div>
  );
};
