import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Maximize2,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type PanInfo,
} from "motion/react";
import type {
  LearningStatus,
  ModelReviewListResponse,
  MonitorInfo,
  Orientation,
  PreferenceSuggestionsResponse,
  Purity,
  ReviewCandidateItem,
} from "../../shared/types";
import { NON_PREFERENCE_FEATURE_TAGS } from "../../shared/tags";
import { preloadAmbient, useAmbient } from "../lib/ambient";
import { decodeImage, getDecodedImage } from "../lib/decoded-image";
import { prewarmLightboxPreview } from "../lib/lightbox-preview";
import { previewUrl, thumbUrl } from "../lib/media";
import { motionTransition, prefersReducedMotion } from "../lib/motion";
import { MonitorTiles } from "./MonitorTiles";

export type ReviewLane = "held" | "recommended";

export interface ReviewPrefetchSnapshot {
  scopeKey: string;
  held: ModelReviewListResponse | null;
  recommended: PreferenceSuggestionsResponse | null;
}

export function reviewScopeKey(purities: readonly Purity[], orientation: Orientation): string {
  return `${[...purities].sort().join(",")}|${orientation}`;
}

export interface ReviewWorkspaceHandle {
  moveSelection: (delta: -1 | 1) => void;
  selectByPath: (itemPath: string) => boolean;
  decideCurrent: (action: "keep" | "ban") => Promise<void>;
  openCurrentInLightbox: () => void;
  getCurrentItem: () => ReviewCandidateItem | null;
  getCurrentLane: () => ReviewLane;
  refresh: () => Promise<void>;
}

interface ReviewWorkspaceProps {
  t: (key: string) => string;
  clearingAutoHeld: boolean;
  onClearAutoHeld: () => void;
  purities: Purity[];
  orientation: Orientation;
  monitors: MonitorInfo[];
  activeMonitorName: string | null;
  onSelectMonitor: (monitorName: string) => void;
  lane: ReviewLane;
  onLaneChange: (lane: ReviewLane) => void;
  refreshToken: number;
  initialSnapshot?: ReviewPrefetchSnapshot | null;
  onSnapshotChange?: (snapshot: ReviewPrefetchSnapshot) => void;
  onCountsChange: (held: number, recommended: number) => void;
  onOpenReviewLightbox: (
    item: ReviewCandidateItem,
    items: ReviewCandidateItem[],
    lane: ReviewLane,
  ) => void;
  onBrowsePool: () => void;
  onOpenWallhaven: (filenameOrPath: string) => void;
  onSelectTag?: (tag: string) => void;
  onSelectUploader?: (uploader: string) => void;
  onNotify: (text: string, tone?: "info" | "success" | "error") => void;
}

function parseEvidenceFeature(
  feature: string,
):
  | { kind: "color"; hex: string }
  | { kind: "uploader"; uploader: string }
  | { kind: "tag"; tag: string }
  | { kind: "other"; prefix: string; value: string } {
  const match = /^([a-z_]+):\s*(.+)$/i.exec(feature);
  if (!match) return { kind: "tag", tag: feature.trim() };
  const [, kindRaw, valueRaw] = match;
  const kind = kindRaw.toLowerCase();
  const value = valueRaw.trim();
  if (kind === "color" && /^#[0-9a-f]{3,8}$/i.test(value)) {
    return { kind: "color", hex: value.toUpperCase() };
  }
  if (kind === "uploader") {
    return { kind: "uploader", uploader: value.replace(/^@/, "") };
  }
  if (kind === "tag") {
    return { kind: "tag", tag: value };
  }
  return { kind: "other", prefix: kindRaw, value };
}

function evidenceLabel(feature: string): React.ReactNode {
  const match = /^([a-z_]+):\s*(.+)$/i.exec(feature);
  if (!match) return feature;
  const [, kind, value] = match;
  if (kind === "color" && /^#[0-9a-f]{3,8}$/i.test(value)) {
    return (
      <>
        <span
          className="h-2.5 w-2.5 rounded-full shadow-[inset_0_0_0_1px_rgb(255_255_255/0.2)]"
          style={{ backgroundColor: value }}
        />
        <span className="tabular-nums">{value.toLowerCase()}</span>
      </>
    );
  }
  if (kind === "uploader") return `@${value}`;
  return (
    <>
      <span className="text-ink-3">{kind}</span>
      <span>{value}</span>
    </>
  );
}

type ExitIntent = "keep" | "ban" | "next" | "prev" | "fade";

const DECISION_COMMIT_DELAY_MS = 340;

// Every deck transition touches only transform and opacity, so the compositor
// can run it without repainting or re-laying out the wallpaper.
const deckVariants = {
  enter: (intent: ExitIntent) =>
    intent === "prev"
      ? { opacity: 0, x: -72, y: 0, scale: 1, zIndex: 2 }
      : { opacity: 0, x: 0, y: 26, scale: 0.9, zIndex: 1 },
  top: { opacity: 1, x: 0, y: 0, scale: 1, zIndex: 2, transition: motionTransition.reveal },
  behind: { opacity: 1, x: 0, y: 18, scale: 0.94, zIndex: 1, transition: motionTransition.reveal },
  // A card that was decided or skipped leaves above the one taking its place.
  exit: (intent: ExitIntent) => {
    if (intent === "keep" || intent === "ban") {
      const fly = Math.max(720, window.innerWidth * 0.8);
      return {
        x: intent === "keep" ? -fly : fly,
        opacity: 0,
        zIndex: 3,
        transition: {
          x: { duration: 0.3, ease: [0.5, 0, 0.9, 0.5] as const },
          opacity: { duration: 0.22, delay: 0.08, ease: "linear" as const },
        },
      };
    }
    if (intent === "next") {
      return {
        x: -72,
        opacity: 0,
        zIndex: 3,
        transition: { duration: 0.16, ease: "easeOut" as const },
      };
    }
    return { opacity: 0, zIndex: 0, transition: { duration: 0.14 } };
  },
};

const shadeVariants = {
  enter: { opacity: 0.58 },
  top: { opacity: 0, transition: { duration: 0.22, ease: "easeOut" as const } },
  behind: { opacity: 0.58, transition: { duration: 0.22, ease: "easeOut" as const } },
  exit: { opacity: 0 },
};

/** Keeps the on-screen order stable and appends candidates that are new. */
function mergeQueue(
  previous: ReviewCandidateItem[],
  next: ReviewCandidateItem[],
): ReviewCandidateItem[] {
  if (previous.length === 0) return next;
  const fresh = new Map(next.map((item) => [item.path, item]));
  const merged: ReviewCandidateItem[] = [];
  for (const item of previous) {
    const updated = fresh.get(item.path);
    if (updated) {
      merged.push(updated);
      fresh.delete(item.path);
    }
  }
  merged.push(...fresh.values());
  return merged;
}

function guessAspect(item: ReviewCandidateItem): number {
  return item.orientation === "portrait" ? 9 / 16 : 16 / 9;
}

function resolveItemAspect(
  item: ReviewCandidateItem,
  measuredAspects: Record<string, number>,
): number {
  const measured = measuredAspects[item.path];
  if (typeof measured === "number" && measured > 0) return measured;
  if (
    typeof item.width === "number" &&
    typeof item.height === "number" &&
    item.width > 0 &&
    item.height > 0
  ) {
    return item.width / item.height;
  }
  const cached = getDecodedImage(previewUrl(item.path));
  if (cached && cached.width > 0 && cached.height > 0) {
    return cached.width / cached.height;
  }
  return guessAspect(item);
}

interface DeckCardProps {
  item: ReviewCandidateItem;
  isTop: boolean;
  intent: ExitIntent;
  aspect: number;
  stageWidth: number;
  stageHeight: number;
  keepLabel: string;
  dropLabel: string;
  inspectLabel: string;
  onDecide: (action: "keep" | "ban") => void;
  onOpen: () => void;
  onNaturalSize: (itemPath: string, width: number, height: number) => void;
}

const DeckCard: React.FC<DeckCardProps> = ({
  item,
  isTop,
  intent,
  aspect,
  stageWidth,
  stageHeight,
  keepLabel,
  dropLabel,
  inspectLabel,
  onDecide,
  onOpen,
  onNaturalSize,
}) => {
  const reducedMotion = useReducedMotion();
  const previewSrc = previewUrl(item.path);
  const [previewReady, setPreviewReady] = useState(() => Boolean(getDecodedImage(previewSrc)));
  useEffect(() => {
    setPreviewReady(Boolean(getDecodedImage(previewSrc)));
  }, [previewSrc]);

  const x = useMotionValue(0);
  const rotate = useTransform(x, [-420, 420], reducedMotion ? [0, 0] : [-7, 7]);
  // Keep sits on the left and dislike on the right, like the A and D keys.
  const keepOpacity = useTransform(x, [-130, -28], [1, 0]);
  const dropOpacity = useTransform(x, [28, 130], [0, 1]);
  const keepScale = useTransform(x, [-130, -28], [1, 0.82]);
  const dropScale = useTransform(x, [28, 130], [0.82, 1]);
  const draggedRef = useRef(false);

  const width = Math.max(0, Math.round(Math.min(stageWidth, stageHeight * aspect)));
  const height = aspect > 0 ? Math.round(width / aspect) : 0;

  const handleDragEnd = (_: unknown, info: PanInfo) => {
    const decided =
      info.offset.x < -120 || info.velocity.x < -650
        ? "keep"
        : info.offset.x > 120 || info.velocity.x > 650
          ? "ban"
          : null;
    if (decided) {
      onDecide(decided);
    } else {
      animate(x, 0, reducedMotion ? { duration: 0 } : motionTransition.select);
    }
  };

  return (
    <motion.div
      data-path={item.path}
      custom={intent}
      variants={deckVariants}
      initial="enter"
      animate={isTop ? "top" : "behind"}
      exit="exit"
      drag={isTop ? "x" : false}
      dragMomentum={false}
      onTapStart={() => {
        draggedRef.current = false;
      }}
      onDragStart={() => {
        draggedRef.current = true;
      }}
      onDragEnd={handleDragEnd}
      onTap={() => {
        if (isTop && !draggedRef.current) onOpen();
      }}
      whileDrag={{ cursor: "grabbing" }}
      style={{
        x,
        rotate,
        width,
        height,
        gridArea: "1 / 1",
        backgroundImage: previewReady ? undefined : `url("${thumbUrl(item.path)}")`,
      }}
      className={`group/deckcard relative overflow-hidden rounded-[18px] bg-well bg-cover bg-center shadow-[0_28px_60px_-22px_rgb(0_0_0/0.9),0_0_0_1px_rgb(255_255_255/0.11)] will-change-transform ${
        isTop ? "cursor-grab" : "pointer-events-none"
      }`}
    >
      <img
        src={previewSrc}
        alt={item.name}
        decoding="async"
        fetchPriority={isTop ? "high" : "low"}
        draggable={false}
        onLoad={(event) => {
          setPreviewReady(true);
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            onNaturalSize(item.path, img.naturalWidth, img.naturalHeight);
          }
        }}
        className="pointer-events-none h-full w-full object-cover select-none"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_1px_0_rgb(255_255_255/0.18)]"
      />
      <motion.div
        variants={shadeVariants}
        className="pointer-events-none absolute inset-0 bg-black"
      />
      {isTop && (
        <>
          <motion.span
            style={{ opacity: keepOpacity, scale: keepScale }}
            className="pointer-events-none absolute top-5 right-5 inline-flex h-11 origin-top-right items-center gap-2 rounded-full bg-keep pr-5 pl-4 text-[15px] font-semibold text-black shadow-[0_10px_28px_rgb(0_0_0/0.4)] will-change-[opacity,transform]"
          >
            <Check className="h-5 w-5" strokeWidth={2.5} />
            {keepLabel}
          </motion.span>
          <motion.span
            style={{ opacity: dropOpacity, scale: dropScale }}
            className="pointer-events-none absolute top-5 left-5 inline-flex h-11 origin-top-left items-center gap-2 rounded-full bg-drop pr-5 pl-4 text-[15px] font-semibold text-black shadow-[0_10px_28px_rgb(0_0_0/0.4)] will-change-[opacity,transform]"
          >
            <X className="h-5 w-5" strokeWidth={2.5} />
            {dropLabel}
          </motion.span>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-3.5 bottom-3.5 inline-flex h-7 items-center gap-1.5 rounded-full bg-black/58 px-2.5 text-[11.5px] text-white/85 opacity-0 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)] backdrop-blur-md transition-opacity duration-150 group-hover/deckcard:opacity-100"
          >
            <Maximize2 className="h-3 w-3" strokeWidth={2} />
            <span>{inspectLabel}</span>
          </span>
        </>
      )}
    </motion.div>
  );
};

const ScoreRing: React.FC<{ value: number; threshold?: number }> = ({ value, threshold }) => {
  const radius = 9;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.min(1, Math.max(0, value));
  const over = typeof threshold === "number" && value >= threshold;
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" className="-rotate-90" aria-hidden="true">
      <circle cx="12" cy="12" r={radius} fill="none" stroke="rgb(255 255 255 / 0.14)" strokeWidth="2.5" />
      <motion.circle
        cx="12"
        cy="12"
        r={radius}
        fill="none"
        stroke={over ? "var(--color-drop)" : "var(--color-ink)"}
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={circumference}
        initial={false}
        animate={{ strokeDashoffset: circumference * (1 - clamped) }}
        transition={{ type: "spring", stiffness: 160, damping: 26 }}
      />
    </svg>
  );
};

export const ReviewWorkspace = forwardRef<ReviewWorkspaceHandle, ReviewWorkspaceProps>(
  (
    {
      t,
      clearingAutoHeld,
      onClearAutoHeld,
      purities,
      orientation,
      monitors,
      activeMonitorName,
      onSelectMonitor,
      lane,
      onLaneChange,
      refreshToken,
      initialSnapshot,
      onSnapshotChange,
      onCountsChange,
      onOpenReviewLightbox,
      onBrowsePool,
      onOpenWallhaven,
      onSelectTag,
      onSelectUploader,
      onNotify,
    },
    ref,
  ) => {
    const scopeKey = useMemo(() => reviewScopeKey(purities, orientation), [purities, orientation]);
    const initialMatching = initialSnapshot?.scopeKey === scopeKey ? initialSnapshot : null;
    const initialHeldItems = useMemo(
      () =>
        (initialMatching?.held?.items ?? []).map((item) => ({ ...item, auto_filtered: true })),
      [initialMatching],
    );
    const initialRecItems = useMemo(
      () =>
        (initialMatching?.recommended?.items ?? []).map((item) => ({
          ...item,
          auto_filtered: false,
        })),
      [initialMatching],
    );

    const [heldData, setHeldData] = useState<ModelReviewListResponse | null>(
      () => initialMatching?.held ?? null,
    );
    const [recData, setRecData] = useState<PreferenceSuggestionsResponse | null>(
      () => initialMatching?.recommended ?? null,
    );
    const [heldItems, setHeldItems] = useState<ReviewCandidateItem[]>(() => initialHeldItems);
    const [recItems, setRecItems] = useState<ReviewCandidateItem[]>(() => initialRecItems);
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [exitIntent, setExitIntent] = useState<ExitIntent>("fade");
    const [heldLoading, setHeldLoading] = useState<boolean>(() => !initialMatching?.held);
    const [recLoading, setRecLoading] = useState<boolean>(() => !initialMatching?.recommended);
    const [autoLaneDone, setAutoLaneDone] = useState<boolean>(() =>
      Boolean(
        initialHeldItems.length > 0 || (initialMatching?.held && initialMatching?.recommended),
      ),
    );
    const [errorState, setErrorState] = useState<string | null>(null);
    const [retraining, setRetraining] = useState(false);
    const [whyPinned, setWhyPinned] = useState(false);
    const whyRef = useRef<HTMLDivElement | null>(null);

    const inFlightPathsRef = useRef<Set<string>>(new Set());
    const autoLaneInitializedRef = useRef(false);
    const seqRef = useRef(0);
    const loadedRef = useRef(Boolean(initialMatching?.held || initialMatching?.recommended));
    const latestHeldRef = useRef<ModelReviewListResponse | null>(initialMatching?.held ?? null);
    const latestRecRef = useRef<PreferenceSuggestionsResponse | null>(
      initialMatching?.recommended ?? null,
    );
    const snapshotRef = useRef(initialSnapshot ?? null);
    snapshotRef.current = initialSnapshot ?? null;
    const onSnapshotChangeRef = useRef(onSnapshotChange);
    onSnapshotChangeRef.current = onSnapshotChange;

    const scopeRef = useRef({ purities, orientation, scopeKey });
    scopeRef.current = { purities, orientation, scopeKey };

    /**
     * Fetches both lanes independently so fast local Auto-held cards appear right
     * away without waiting on worker-scored Recommended candidates.
     */
    const fetchBothLanes = useCallback(async () => {
      const seq = ++seqRef.current;
      const silent = loadedRef.current;
      if (!silent) {
        setHeldLoading(latestHeldRef.current === null);
        setRecLoading(latestRecRef.current === null);
        setErrorState(null);
      }
      const scope = scopeRef.current;
      let resolvedHeldCount: number | null =
        latestHeldRef.current !== null ? (latestHeldRef.current.items?.length ?? 0) : null;
      let failures = 0;
      let lastError: unknown = null;

      const heldTask = window.wayper
        .getModelReview({
          purities: scope.purities,
          orient: scope.orientation,
          limit: 80,
        })
        .then((heldRes) => {
          if (seq !== seqRef.current) return;
          const busy = inFlightPathsRef.current;
          const nextHeld = (heldRes.items ?? [])
            .filter((item) => !busy.has(item.path))
            .map((item) => ({ ...item, auto_filtered: true }));
          resolvedHeldCount = nextHeld.length;
          loadedRef.current = true;
          latestHeldRef.current = heldRes;
          setErrorState(null);
          setHeldData(heldRes);
          setHeldItems((prev) => mergeQueue(prev, nextHeld));
          setHeldLoading(false);
          onSnapshotChangeRef.current?.({
            scopeKey: scope.scopeKey,
            held: heldRes,
            recommended: latestRecRef.current,
          });
          if (!autoLaneInitializedRef.current && nextHeld.length > 0) {
            autoLaneInitializedRef.current = true;
            setAutoLaneDone(true);
            onLaneChange("held");
          }
        })
        .catch((err) => {
          if (seq !== seqRef.current) return;
          failures += 1;
          lastError = err;
          setHeldLoading(false);
        });

      const recTask = window.wayper
        .getPreferenceSuggestions({
          purities: scope.purities,
          orient: scope.orientation,
          limit: 60,
        })
        .then((recRes) => {
          if (seq !== seqRef.current) return;
          const busy = inFlightPathsRef.current;
          const nextRec = (recRes.items ?? [])
            .filter((item) => !busy.has(item.path))
            .map((item) => ({ ...item, auto_filtered: false }));
          loadedRef.current = true;
          latestRecRef.current = recRes;
          setErrorState(null);
          setRecData(recRes);
          setRecItems((prev) => mergeQueue(prev, nextRec));
          setRecLoading(false);
          onSnapshotChangeRef.current?.({
            scopeKey: scope.scopeKey,
            held: latestHeldRef.current,
            recommended: recRes,
          });
          if (!autoLaneInitializedRef.current && resolvedHeldCount !== null) {
            autoLaneInitializedRef.current = true;
            setAutoLaneDone(true);
            if (resolvedHeldCount === 0 && nextRec.length > 0) {
              onLaneChange("recommended");
            } else if (resolvedHeldCount > 0) {
              onLaneChange("held");
            }
          }
        })
        .catch((err) => {
          if (seq !== seqRef.current) return;
          failures += 1;
          lastError = err;
          setRecLoading(false);
        });

      await Promise.all([heldTask, recTask]);
      if (seq !== seqRef.current) return;

      if (!autoLaneInitializedRef.current) {
        autoLaneInitializedRef.current = true;
        setAutoLaneDone(true);
        const finalHeld = latestHeldRef.current?.items?.length ?? 0;
        const finalRec = latestRecRef.current?.items?.length ?? 0;
        if (finalHeld === 0 && finalRec > 0) {
          onLaneChange("recommended");
        } else if (finalHeld > 0) {
          onLaneChange("held");
        }
      }

      if (failures === 2) {
        console.error("Failed loading review workspace:", lastError);
        if (!silent) {
          setErrorState(
            lastError instanceof Error ? lastError.message : "Failed to load review queue",
          );
        }
      }
    }, [onLaneChange]);

    useEffect(() => {
      const snap = snapshotRef.current?.scopeKey === scopeKey ? snapshotRef.current : null;
      const seededHeld = (snap?.held?.items ?? []).map((item) => ({
        ...item,
        auto_filtered: true,
      }));
      const seededRec = (snap?.recommended?.items ?? []).map((item) => ({
        ...item,
        auto_filtered: false,
      }));
      latestHeldRef.current = snap?.held ?? null;
      latestRecRef.current = snap?.recommended ?? null;
      loadedRef.current = Boolean(snap?.held || snap?.recommended);
      setHeldData(snap?.held ?? null);
      setRecData(snap?.recommended ?? null);
      setHeldItems(seededHeld);
      setRecItems(seededRec);
      setHeldLoading(!snap?.held);
      setRecLoading(!snap?.recommended);
      setErrorState(null);

      if (seededHeld.length > 0) {
        autoLaneInitializedRef.current = true;
        setAutoLaneDone(true);
        onLaneChange("held");
      } else if (snap?.held && snap?.recommended) {
        autoLaneInitializedRef.current = true;
        setAutoLaneDone(true);
        if (seededRec.length > 0) {
          onLaneChange("recommended");
        }
      } else {
        autoLaneInitializedRef.current = false;
        setAutoLaneDone(false);
      }

      void fetchBothLanes();
    }, [scopeKey, fetchBothLanes, onLaneChange]);

    const seenRefreshTokenRef = useRef(refreshToken);
    useEffect(() => {
      if (seenRefreshTokenRef.current === refreshToken) return;
      seenRefreshTokenRef.current = refreshToken;
      const timer = window.setTimeout(() => void fetchBothLanes(), 250);
      return () => window.clearTimeout(timer);
    }, [refreshToken, fetchBothLanes]);

    useEffect(() => {
      onCountsChange(heldItems.length, recItems.length);
    }, [heldItems.length, recItems.length, onCountsChange]);

    const activeItems = lane === "held" ? heldItems : recItems;

    const selectedPathRef = useRef<string | null>(null);
    useEffect(() => {
      setSelectedIndex((prev) => {
        if (activeItems.length === 0) return 0;
        const selectedPath = selectedPathRef.current;
        const kept = selectedPath
          ? activeItems.findIndex((item) => item.path === selectedPath)
          : -1;
        return kept >= 0 ? kept : Math.min(prev, activeItems.length - 1);
      });
    }, [activeItems, lane]);

    const currentItem = activeItems[selectedIndex] ?? null;
    useEffect(() => {
      selectedPathRef.current = currentItem?.path ?? null;
    }, [currentItem]);

    useEffect(() => {
      setWhyPinned(false);
    }, [currentItem?.path, lane]);

    const moveSelection = useCallback(
      (delta: -1 | 1) => {
        if (activeItems.length <= 1) return;
        setExitIntent(delta > 0 ? "next" : "prev");
        setSelectedIndex((prev) => {
          const next = prev + delta;
          if (next < 0) return activeItems.length - 1;
          if (next >= activeItems.length) return 0;
          return next;
        });
      },
      [activeItems.length],
    );

    const decideItem = useCallback(
      async (item: ReviewCandidateItem, action: "keep" | "ban") => {
        if (!item?.path || inFlightPathsRef.current.has(item.path)) return;
        inFlightPathsRef.current.add(item.path);
        const isHeld = Boolean(item.auto_filtered) || lane === "held";

        // Optimistic deck removal for instant keyboard/button flow
        setExitIntent(action);
        if (isHeld) {
          setHeldItems((prev) => prev.filter((x) => x.path !== item.path));
        } else {
          setRecItems((prev) => prev.filter((x) => x.path !== item.path));
        }

        try {
          // Let the card finish leaving before the main process starts moving files.
          await new Promise((resolve) => window.setTimeout(
            resolve, prefersReducedMotion() ? 0 : DECISION_COMMIT_DELAY_MS,
          ));
          if (isHeld) {
            await window.wayper.resolveModelReview(item.path, action);
          } else if (action === "keep") {
            await window.wayper.sendPreferenceFeedback(item.path, "keep");
          } else {
            await window.wayper.banImage(item.path, {
              monitor: activeMonitorName ?? undefined,
              preference_context: "model_review",
            });
          }
        } catch (err) {
          console.error(`Failed review ${action}:`, err);
          // Rollback on failure
          if (isHeld) {
            setHeldItems((prev) => [item, ...prev]);
          } else {
            setRecItems((prev) => [item, ...prev]);
          }
          onNotify(
            err instanceof Error ? err.message : `Could not ${action} ${item.name}`,
            "error",
          );
        } finally {
          inFlightPathsRef.current.delete(item.path);
        }
      },
      [lane, activeMonitorName, onNotify],
    );

    const handleRetrain = async () => {
      if (retraining) return;
      setRetraining(true);
      try {
        await window.wayper.retrainModelNow();
        await fetchBothLanes();
        onNotify(t("Model Ready"), "success");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Retrain failed", "error");
      } finally {
        setRetraining(false);
      }
    };

    useImperativeHandle(
      ref,
      () => ({
        moveSelection,
        selectByPath: (itemPath) => {
          const idx = activeItems.findIndex((item) => item.path === itemPath);
          if (idx < 0) return false;
          selectedPathRef.current = itemPath;
          setExitIntent("fade");
          setSelectedIndex(idx);
          return true;
        },
        decideCurrent: async (action) => {
          if (currentItem) {
            await decideItem(currentItem, action);
          }
        },
        openCurrentInLightbox: () => {
          if (currentItem) {
            onOpenReviewLightbox(currentItem, activeItems, lane);
          }
        },
        getCurrentItem: () => currentItem,
        getCurrentLane: () => lane,
        refresh: fetchBothLanes,
      }),
      [moveSelection, currentItem, decideItem, onOpenReviewLightbox, activeItems, lane, fetchBothLanes],
    );

    const learning: LearningStatus | null = recData?.learning ?? heldData?.learning ?? null;
    const recStatus = recData?.status ?? "untrained";
    const isReady = recStatus === "ready" || heldData?.status === "ready";

    const modelBadge = isReady
      ? { label: t("Model Ready"), dot: "bg-keep" }
      : recStatus === "learning" || recStatus === "upgrade_pending" || (learning?.pending_feedback ?? 0) > 0
        ? { label: t("Calibrating"), dot: "bg-warn" }
        : { label: t("Untrained"), dot: "bg-ink-3" };

    useEffect(() => {
      if (!whyPinned) return;
      const onPointerDown = (event: MouseEvent) => {
        if (whyRef.current && !whyRef.current.contains(event.target as Node)) {
          setWhyPinned(false);
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") setWhyPinned(false);
      };
      document.addEventListener("mousedown", onPointerDown);
      document.addEventListener("keydown", onKeyDown);
      return () => {
        document.removeEventListener("mousedown", onPointerDown);
        document.removeEventListener("keydown", onKeyDown);
      };
    }, [whyPinned]);

    const topDislikeEvidence = useMemo(() => {
      if (!currentItem) return [];
      const source =
        currentItem.dislike_evidence?.length > 0
          ? currentItem.dislike_evidence
          : (currentItem.contributions ?? []).filter((c) => c.direction === "dislike");
      return source
        .filter((c) => !NON_PREFERENCE_FEATURE_TAGS.has(c.feature.toLowerCase()))
        .slice(0, 5);
    }, [currentItem]);
    const topKeepEvidence = useMemo(() => {
      if (!currentItem) return [];
      const source =
        currentItem.keep_evidence?.length > 0
          ? currentItem.keep_evidence
          : (currentItem.contributions ?? []).filter((c) => c.direction === "keep");
      return source
        .filter((c) => !NON_PREFERENCE_FEATURE_TAGS.has(c.feature.toLowerCase()))
        .slice(0, 3);
    }, [currentItem]);

    const nearestDislike = currentItem?.neighbor_nearest_dislike ?? null;
    const nearestKeep = currentItem?.neighbor_nearest_keep ?? null;
    const neighborTagMatches = useMemo(() => {
      return (nearestDislike?.tag_matches ?? []).slice(0, 4);
    }, [nearestDislike]);

    const handleEvidenceActivate = useCallback(
      (feature: string) => {
        const parsed = parseEvidenceFeature(feature);
        if (parsed.kind === "color") {
          window.wayper.copyToClipboard(parsed.hex);
          onNotify(`${t("Copied")} ${parsed.hex}`, "info");
          return;
        }
        if (parsed.kind === "uploader" && onSelectUploader) {
          onSelectUploader(parsed.uploader);
          return;
        }
        if (parsed.kind === "tag" && onSelectTag) {
          onSelectTag(parsed.tag);
        }
      },
      [onNotify, onSelectTag, onSelectUploader, t],
    );

    const otherLane: ReviewLane = lane === "held" ? "recommended" : "held";
    const otherLaneCount = otherLane === "held" ? heldItems.length : recItems.length;

    const [measuredAspects, setMeasuredAspects] = useState<Record<string, number>>({});
    const recordNaturalSize = useCallback((itemPath: string, width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      const ratio = width / height;
      setMeasuredAspects((prev) => (prev[itemPath] === ratio ? prev : { ...prev, [itemPath]: ratio }));
    }, []);

    // Decode the visible card first so nothing competes with it; only then
    // decode upcoming cards one by one and prewarm the high-DPI lightbox image.
    useEffect(() => {
      if (!currentItem) return;
      let cancelled = false;
      let lightboxTimer: number | null = null;

      const run = async () => {
        const topDecoded = await decodeImage(previewUrl(currentItem.path));
        if (cancelled) return;
        if (topDecoded && (!currentItem.width || !currentItem.height)) {
          recordNaturalSize(currentItem.path, topDecoded.width, topDecoded.height);
        }

        const neighbors: ReviewCandidateItem[] = [];
        for (let offset = 1; offset <= 3; offset += 1) {
          const candidate = activeItems[selectedIndex + offset];
          if (candidate) neighbors.push(candidate);
        }
        if (selectedIndex > 0 && activeItems[selectedIndex - 1]) {
          neighbors.push(activeItems[selectedIndex - 1]);
        }

        for (let index = 0; index < neighbors.length; index += 1) {
          if (cancelled) return;
          const neighbor = neighbors[index];
          if (index === 0) {
            void preloadAmbient(thumbUrl(neighbor.path));
          }
          const decoded = await decodeImage(previewUrl(neighbor.path));
          if (cancelled) return;
          if (decoded && (!neighbor.width || !neighbor.height)) {
            recordNaturalSize(neighbor.path, decoded.width, decoded.height);
          }
          if (index === 0) {
            lightboxTimer = window.setTimeout(() => {
              if (!cancelled) {
                prewarmLightboxPreview(currentItem, "review", false);
              }
            }, 150);
          }
        }

        if (neighbors.length === 0) {
          lightboxTimer = window.setTimeout(() => {
            if (!cancelled) {
              prewarmLightboxPreview(currentItem, "review", false);
            }
          }, 150);
        }
      };

      void run();
      return () => {
        cancelled = true;
        if (lightboxTimer !== null) {
          window.clearTimeout(lightboxTimer);
        }
      };
    }, [currentItem, activeItems, selectedIndex, recordNaturalSize]);

    const laneLoading =
      lane === "held"
        ? heldLoading || (heldItems.length === 0 && !autoLaneDone && recLoading)
        : recLoading;
    const loading = activeItems.length === 0 && laneLoading;

    const stageRef = useRef<HTMLDivElement | null>(null);
    const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
    const hasDeck = Boolean(currentItem) && !loading && !errorState;
    useLayoutEffect(() => {
      const node = stageRef.current;
      if (!node) return;
      const measure = () => setStageSize({ width: node.clientWidth, height: node.clientHeight });
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }, [hasDeck]);

    const changeLane = (value: ReviewLane) => {
      if (value === lane) return;
      autoLaneInitializedRef.current = true;
      setAutoLaneDone(true);
      setExitIntent("fade");
      onLaneChange(value);
    };

    const upNext = activeItems[selectedIndex + 1];
    const deck = currentItem ? (upNext ? [currentItem, upNext] : [currentItem]) : [];
    const ambientLight = useAmbient(hasDeck && currentItem ? thumbUrl(currentItem.path) : null);
    const score = currentItem ? (currentItem.decision_score ?? currentItem.score ?? 0) : 0;
    const threshold = currentItem?.threshold ?? recData?.decision_threshold;
    const overThreshold = typeof threshold === "number" && score >= threshold;

    const laneButton = (value: ReviewLane, label: string, count: number) => (
      <button
        type="button"
        role="tab"
        aria-selected={lane === value}
        onClick={() => changeLane(value)}
        className={`relative inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium whitespace-nowrap transition-colors ${
          lane === value ? "text-ink" : "text-ink-2 hover:text-ink"
        }`}
      >
        {lane === value && (
          <motion.span
            layoutId="review-lane-pill"
            className="absolute inset-0 rounded-full bg-white/[0.14]"
            transition={motionTransition.select}
          />
        )}
        <span className="relative">{label}</span>
        <span className={`relative tabular-nums ${lane === value ? "text-ink-2" : "text-ink-3"}`}>
          {count}
        </span>
      </button>
    );

    const ghostButton =
      "inline-flex h-9 items-center justify-center rounded-full px-4 text-[13px] font-medium text-ink transition-colors bg-white/[0.08] hover:bg-white/[0.14]";
    const primaryButton =
      "inline-flex h-9 items-center justify-center rounded-full bg-accent px-4 text-[13px] font-medium text-on-accent transition-colors hover:bg-accent-hi";
    const quietIcon =
      "flex h-7 w-7 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-white/[0.1] hover:text-ink disabled:opacity-50";

    const emptyState = (
      title: string,
      text: React.ReactNode,
      actions: React.ReactNode,
      done = false,
    ) => (
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
        className="flex max-w-sm flex-col items-center gap-2 px-6 text-center"
      >
        {done && (
          <svg width="56" height="56" viewBox="0 0 56 56" fill="none" className="mb-3" aria-hidden="true">
            <motion.circle
              cx="28"
              cy="28"
              r="25"
              stroke="rgb(255 255 255 / 0.22)"
              strokeWidth="1.5"
              initial={{ pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.6, ease: "easeOut" }}
            />
            <motion.path
              d="M18.5 28.5l6.5 6.5 12.5-13.5"
              stroke="var(--color-ink)"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={{ pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.35, delay: 0.4, ease: "easeOut" }}
            />
          </svg>
        )}
        <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em] text-ink">{title}</h2>
        <div className="text-[13.5px] leading-relaxed text-ink-2">{text}</div>
        <div className="mt-4 flex items-center gap-2">{actions}</div>
      </motion.div>
    );

    const decisionItem = !loading && !errorState ? currentItem : null;
    const showDock = Boolean(decisionItem) || monitors.length > 1;

    return (
      <div className="relative flex h-full w-full flex-col overflow-hidden">
        {/* Ambient light: a pre-blurred miniature of the candidate fills the window. */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
          <AnimatePresence initial={false}>
            {hasDeck && ambientLight && (
              <motion.img
                key={`ambient-${ambientLight.source}`}
                src={ambientLight.url}
                alt=""
                initial={{ opacity: 0 }}
                animate={{ opacity: 0.72 }}
                exit={{ opacity: 0 }}
                transition={motionTransition.ambient}
                className="absolute inset-0 h-full w-full object-cover"
              />
            )}
          </AnimatePresence>
          <div className="absolute inset-0 bg-gradient-to-b from-frame/50 via-frame/20 to-frame/85" />
        </div>

        <div className="relative flex shrink-0 items-center justify-between gap-3 px-6 pt-[64px]">
          <div className="flex items-center gap-3">
            <div
              role="tablist"
              className="flex items-center gap-0.5 rounded-full bg-white/[0.08] p-0.5"
            >
              {laneButton("held", t("Auto-held"), heldItems.length)}
              {laneButton("recommended", t("Recommended"), recItems.length)}
            </div>
            {hasDeck && (
              <span className="text-[12.5px] tabular-nums text-ink-3">
                {selectedIndex + 1} / {activeItems.length}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1">
            <span
              className="mr-1.5 inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap text-ink-2 max-[820px]:hidden"
              title={modelBadge.label}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${modelBadge.dot}`} />
              <span>{modelBadge.label}</span>
              {learning && learning.minimum_feedback > 0 && !isReady && (
                <span className="tabular-nums text-ink-3">
                  {learning.pending_feedback}/{learning.minimum_feedback}
                </span>
              )}
            </span>
            <button
              type="button"
              disabled={retraining}
              onClick={() => void handleRetrain()}
              title={t("Retrain model")}
              aria-label={t("Retrain model")}
              className={quietIcon}
            >
              <RefreshCw
                className={`h-[15px] w-[15px] ${retraining ? "animate-spin" : ""}`}
                strokeWidth={1.75}
              />
            </button>
            {lane === "held" && heldItems.length > 0 && (
              <button
                type="button"
                disabled={clearingAutoHeld}
                onClick={onClearAutoHeld}
                title={`${t("Clear auto-held")} (${heldItems.length})`}
                aria-label={t("Clear auto-held")}
                className={`${quietIcon} hover:bg-drop/15! hover:text-drop!`}
              >
                <Trash2 className="h-[15px] w-[15px]" strokeWidth={1.75} />
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="relative flex flex-1 items-center justify-center">
            <RefreshCw className="h-5 w-5 animate-spin text-ink-3" strokeWidth={1.75} />
          </div>
        ) : errorState ? (
          <div
            className={`relative flex flex-1 items-center justify-center ${showDock ? "" : "pb-16"}`}
          >
            {emptyState(
              t("Review is temporarily unavailable"),
              errorState,
              <>
                <button type="button" onClick={() => void fetchBothLanes()} className={primaryButton}>
                  {t("Try again")}
                </button>
                <button type="button" onClick={onBrowsePool} className={ghostButton}>
                  {t("Back to Pool")}
                </button>
              </>,
            )}
          </div>
        ) : !currentItem ? (
          <div
            className={`relative flex flex-1 items-center justify-center ${showDock ? "" : "pb-16"}`}
          >
            {!isReady && heldItems.length === 0 && recItems.length === 0
              ? emptyState(
                  t("The model is still learning"),
                  <>
                    <p className="m-0">
                      {t(
                        "Dislike wallpapers with [D] and favorite or keep ones you like so the two-stage model can calibrate to 80% precision.",
                      )}
                    </p>
                    {learning && learning.minimum_feedback > 0 && (
                      <div className="mx-auto mt-5 flex w-48 items-center gap-2.5">
                        <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/[0.1]">
                          <motion.div
                            className="h-full rounded-full bg-ink"
                            initial={{ width: 0 }}
                            animate={{
                              width: `${Math.min(
                                100,
                                Math.round(
                                  (learning.pending_feedback / learning.minimum_feedback) * 100,
                                ),
                              )}%`,
                            }}
                            transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
                          />
                        </div>
                        <span className="text-[12px] tabular-nums text-ink-3">
                          {learning.pending_feedback} / {learning.minimum_feedback}
                        </span>
                      </div>
                    )}
                  </>,
                  <>
                    <button type="button" onClick={onBrowsePool} className={primaryButton}>
                      {t("Browse Pool")}
                    </button>
                    {learning?.training_ready && (
                      <button
                        type="button"
                        onClick={() => void handleRetrain()}
                        className={ghostButton}
                      >
                        {t("Retrain model")}
                      </button>
                    )}
                  </>,
                )
              : emptyState(
                  t("You're all caught up"),
                  t("No auto-held or recommended candidates need your review right now."),
                  <>
                    {otherLaneCount > 0 && (
                      <button
                        type="button"
                        onClick={() => changeLane(otherLane)}
                        className={primaryButton}
                      >
                        {otherLane === "held" ? t("Auto-held") : t("Recommended")} ({otherLaneCount})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onBrowsePool}
                      className={otherLaneCount > 0 ? ghostButton : primaryButton}
                    >
                      {t("Browse Pool")}
                    </button>
                  </>,
                  true,
                )}
          </div>
        ) : (
          <div className="relative z-10 flex min-h-0 flex-1 flex-col">
            {/* The deck */}
            <div className="relative min-h-0 flex-1 px-[72px] pt-3 pb-7">
              <div ref={stageRef} className="grid h-full w-full place-items-center">
                <AnimatePresence custom={exitIntent} initial={false}>
                  {deck.map((item) => (
                    <DeckCard
                      key={item.path}
                      item={item}
                      isTop={item.path === currentItem.path}
                      intent={exitIntent}
                      aspect={resolveItemAspect(item, measuredAspects)}
                      stageWidth={stageSize.width}
                      stageHeight={stageSize.height}
                      keepLabel={t("Keep")}
                      dropLabel={t("Dislike")}
                      inspectLabel={t("Click or Space to inspect")}
                      onDecide={(action) => void decideItem(item, action)}
                      onOpen={() => onOpenReviewLightbox(item, activeItems, lane)}
                      onNaturalSize={recordNaturalSize}
                    />
                  ))}
                </AnimatePresence>
              </div>

              {activeItems.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={() => moveSelection(-1)}
                    aria-label={t("Previous candidate")}
                    className="group absolute inset-y-0 left-0 flex w-[72px] items-center justify-center outline-none"
                  >
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/[0.08] text-white/60 transition-[transform,background-color,color] duration-150 group-hover:scale-110 group-hover:bg-white/[0.16] group-hover:text-white group-focus-visible:ring-2 group-focus-visible:ring-white/70">
                      <ChevronLeft className="h-5 w-5" strokeWidth={1.75} />
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => moveSelection(1)}
                    aria-label={t("Next candidate")}
                    className="group absolute inset-y-0 right-0 flex w-[72px] items-center justify-center outline-none"
                  >
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/[0.08] text-white/60 transition-[transform,background-color,color] duration-150 group-hover:scale-110 group-hover:bg-white/[0.16] group-hover:text-white group-focus-visible:ring-2 group-focus-visible:ring-white/70">
                      <ChevronRight className="h-5 w-5" strokeWidth={1.75} />
                    </span>
                  </button>
                </>
              )}
            </div>

          </div>
        )}

        {/*
          One dock, where every other view keeps its dock: the displays first,
          then the model's reason on demand and the decision.  Neither answer
          is pre-selected.
        */}
        {showDock && (
          <div className="relative z-20 flex shrink-0 items-center justify-center px-6 pt-3 pb-5">
            <motion.div
              initial={{ opacity: 0, y: 28, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={motionTransition.reveal}
              className="relative flex items-center gap-1 rounded-[20px] p-1.5"
            >
              <span
                aria-hidden="true"
                className="dock-surface pointer-events-none absolute inset-0 rounded-[20px]"
              />
              {monitors.length > 1 && (
                <MonitorTiles
                  t={t}
                  monitors={monitors}
                  activeMonitorName={activeMonitorName}
                  onSelectMonitor={onSelectMonitor}
                  className="relative pr-1 pl-0.5"
                />
              )}
              {decisionItem && (
                <>
                  {monitors.length > 1 && (
                    <span className="relative mx-1 h-5 w-px bg-white/[0.1]" />
                  )}
                    <div ref={whyRef} className="group/why relative">
                      <button
                        type="button"
                        onClick={() => setWhyPinned((v) => !v)}
                        aria-expanded={whyPinned}
                        aria-label={`${t("Dislike score")} ${score.toFixed(2)}`}
                        aria-describedby="review-why"
                        className={`flex h-10 items-center gap-2 rounded-xl pr-3 pl-2.5 text-[13.5px] transition-colors hover:bg-white/[0.08] focus-visible:bg-white/[0.08] ${
                          whyPinned ? "bg-white/[0.1]" : ""
                        }`}
                      >
                        <ScoreRing value={score} threshold={threshold} />
                        <span className="font-medium tabular-nums text-ink">{score.toFixed(2)}</span>
                      </button>
                      <div
                        className={`absolute bottom-full left-0 z-20 pb-3.5 transition-[opacity,transform] duration-150 ease-out ${
                          whyPinned
                            ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
                            : "pointer-events-none origin-bottom-left translate-y-1.5 scale-[0.98] opacity-0 group-focus-within/why:pointer-events-auto group-focus-within/why:translate-y-0 group-focus-within/why:scale-100 group-focus-within/why:opacity-100 group-hover/why:pointer-events-auto group-hover/why:translate-y-0 group-hover/why:scale-100 group-hover/why:opacity-100"
                        }`}
                      >
                        <div
                          id="review-why"
                          role="tooltip"
                          className="glass w-[320px] rounded-2xl p-4"
                        >
                        <div className="flex items-baseline justify-between gap-3">
                          <span className="text-[13px] font-medium text-ink">{t("Dislike score")}</span>
                          <span className="text-[13px] tabular-nums text-ink">{score.toFixed(2)}</span>
                        </div>
                        <div className="relative mt-2.5 h-1 rounded-full bg-white/[0.1]">
                          <div
                            className={`h-full rounded-full ${overThreshold ? "bg-drop" : "bg-ink"}`}
                            style={{ width: `${Math.round(Math.min(1, Math.max(0, score)) * 100)}%` }}
                          />
                          {typeof threshold === "number" && (
                            <span
                              className="absolute top-1/2 h-2.5 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/70"
                              style={{ left: `${Math.round(Math.min(1, Math.max(0, threshold)) * 100)}%` }}
                            />
                          )}
                        </div>
                        {typeof threshold === "number" && (
                          <div className="mt-2 flex items-baseline justify-between gap-3 text-[12px] text-ink-3">
                            <span>{t("Threshold")}</span>
                            <span className="tabular-nums">{threshold.toFixed(2)}</span>
                          </div>
                        )}
                        {(nearestDislike || nearestKeep) && (
                          <div className="mt-3 space-y-1.5 border-t border-white/[0.08] pt-3 text-[12.5px]">
                            {nearestDislike && (
                              <div className="flex items-baseline justify-between gap-3">
                                <span className="text-ink-2">
                                  {t("Similar to a disliked wallpaper")}
                                </span>
                                <span className="font-medium tabular-nums text-drop">
                                  {Math.round((nearestDislike.similarity ?? 0) * 100)}%
                                </span>
                              </div>
                            )}
                            {nearestKeep && (
                              <div className="flex items-baseline justify-between gap-3">
                                <span className="text-ink-2">
                                  {t("Similar to a kept wallpaper")}
                                </span>
                                <span className="font-medium tabular-nums text-keep">
                                  {Math.round((nearestKeep.similarity ?? 0) * 100)}%
                                </span>
                              </div>
                            )}
                          </div>
                        )}
                        {(topDislikeEvidence.length > 0 || neighborTagMatches.length > 0) && (
                          <div className="mt-3 space-y-1.5">
                            <div className="text-[11.5px] font-medium text-ink-3">
                              {t("Dislike signals")}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {topDislikeEvidence.map((ev) => {
                                const parsed = parseEvidenceFeature(ev.feature);
                                const clickable =
                                  parsed.kind === "color" ||
                                  (parsed.kind === "uploader" && Boolean(onSelectUploader)) ||
                                  (parsed.kind === "tag" && Boolean(onSelectTag));
                                return clickable ? (
                                  <button
                                    key={`ev-${ev.type}-${ev.feature}`}
                                    type="button"
                                    onClick={() => handleEvidenceActivate(ev.feature)}
                                    className="inline-flex h-6 items-center gap-1.5 rounded-full bg-drop/12 px-2.5 text-[12px] text-ink-2 shadow-[inset_0_0_0_1px_rgb(242_100_111/0.2)] transition-colors hover:bg-drop/22 hover:text-ink"
                                  >
                                    {evidenceLabel(ev.feature)}
                                  </button>
                                ) : (
                                  <span
                                    key={`ev-${ev.type}-${ev.feature}`}
                                    className="inline-flex h-6 items-center gap-1.5 rounded-full bg-white/[0.08] px-2.5 text-[12px] text-ink-2"
                                  >
                                    {evidenceLabel(ev.feature)}
                                  </span>
                                );
                              })}
                              {neighborTagMatches.map((tm, i) => (
                                <button
                                  key={`tm-${tm.query}-${tm.prototype}-${i}`}
                                  type="button"
                                  onClick={() => onSelectTag?.(tm.query)}
                                  disabled={!onSelectTag}
                                  className="inline-flex h-6 items-center rounded-full px-2.5 text-[12px] text-ink-3 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)] transition-colors enabled:hover:bg-white/[0.1] enabled:hover:text-ink"
                                >
                                  {tm.query === tm.prototype ? tm.query : `${tm.query} ≈ ${tm.prototype}`}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        {topKeepEvidence.length > 0 && (
                          <div className="mt-3 space-y-1.5">
                            <div className="text-[11.5px] font-medium text-ink-3">
                              {t("Keep signals")}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {topKeepEvidence.map((ev) => (
                                <button
                                  key={`keep-ev-${ev.type}-${ev.feature}`}
                                  type="button"
                                  onClick={() => handleEvidenceActivate(ev.feature)}
                                  className="inline-flex h-6 items-center gap-1.5 rounded-full bg-keep/12 px-2.5 text-[12px] text-ink-2 shadow-[inset_0_0_0_1px_rgb(98_210_150/0.2)] transition-colors hover:bg-keep/22 hover:text-ink"
                                >
                                  {evidenceLabel(ev.feature)}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        </div>
                      </div>
                    </div>
                    <span className="relative mx-1 h-5 w-px bg-white/[0.1]" />
                    <motion.button
                      type="button"
                      whileTap={{ scale: 0.95 }}
                      onClick={() => void decideItem(decisionItem, "keep")}
                      className="relative inline-flex h-10 items-center gap-2 rounded-xl pr-3 pl-3.5 text-[13.5px] font-medium text-ink transition-colors hover:bg-keep/15 hover:text-keep"
                    >
                      <Check className="h-4 w-4" strokeWidth={2} />
                      <span>{t("Keep")}</span>
                      <kbd className="keycap">A</kbd>
                    </motion.button>
                    <motion.button
                      type="button"
                      whileTap={{ scale: 0.95 }}
                      onClick={() => void decideItem(decisionItem, "ban")}
                      className="relative inline-flex h-10 items-center gap-2 rounded-xl pr-3 pl-3.5 text-[13.5px] font-medium text-ink transition-colors hover:bg-drop/15 hover:text-drop"
                    >
                      <X className="h-4 w-4" strokeWidth={2} />
                      <span>{t("Dislike")}</span>
                      <kbd className="keycap">D</kbd>
                    </motion.button>
                    <span className="relative mx-1 h-5 w-px bg-white/[0.1]" />
                    <button
                      type="button"
                      onClick={() => onOpenWallhaven(decisionItem.name)}
                      title={`${t("Open on Wallhaven")} [O]`}
                      aria-label={t("Open on Wallhaven")}
                      className="relative flex h-10 w-10 items-center justify-center rounded-xl text-ink-2 transition-colors hover:bg-white/[0.08] hover:text-ink"
                    >
                      <ExternalLink className="h-4 w-4" strokeWidth={1.75} />
                    </button>
                </>
              )}
            </motion.div>
          </div>
        )}
      </div>
    );
  },
);

ReviewWorkspace.displayName = "ReviewWorkspace";
